param(
  [Parameter(Mandatory = $true)]
  [string]$InstallRoot
)

$ErrorActionPreference = 'Stop'
$InstallRoot = [System.IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$runtimeRoot = [System.IO.Path]::GetFullPath((Join-Path $InstallRoot 'runtime')).TrimEnd('\')
$applicationServiceAccount = 'NT SERVICE\OmniKesApplication'
$logDirectory = Join-Path $env:ProgramData 'OmniKes\logs'
$logFile = Join-Path $logDirectory 'prepare-upgrade.log'

function Write-Log([string]$Message) {
  New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
  Add-Content -LiteralPath $logFile -Value "[$(Get-Date -Format o)] $Message"
}

function Stop-ProcessesFromInstall([string]$Name, [scriptblock]$Filter, [string]$Description) {
  $processes = @(Get-CimInstance Win32_Process -Filter "Name = '$Name'" -ErrorAction Stop | Where-Object $Filter)
  foreach ($process in $processes) {
    Write-Log "Stopping $Description PID $($process.ProcessId)"
    Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop
  }
  $deadline = (Get-Date).AddSeconds(20)
  do {
    Start-Sleep -Milliseconds 300
    $remaining = @(Get-CimInstance Win32_Process -Filter "Name = '$Name'" -ErrorAction Stop | Where-Object $Filter)
  } while ($remaining.Count -gt 0 -and (Get-Date) -lt $deadline)
  if ($remaining.Count -gt 0) {
    throw "$Description process remains active; refusing to replace locked runtime files."
  }
}

function Stop-AllProcessesFromRuntime {
  $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
    $_.ExecutablePath -and
    ([System.IO.Path]::GetFullPath($_.ExecutablePath)).StartsWith(
      $runtimeRoot + '\',
      [System.StringComparison]::OrdinalIgnoreCase
    )
  })
  foreach ($process in $processes) {
    Write-Log "Stopping remaining OmniKes runtime process $($process.Name) PID $($process.ProcessId)"
    Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop
  }

  $deadline = (Get-Date).AddSeconds(20)
  do {
    Start-Sleep -Milliseconds 300
    $remaining = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
      $_.ExecutablePath -and
      ([System.IO.Path]::GetFullPath($_.ExecutablePath)).StartsWith(
        $runtimeRoot + '\',
        [System.StringComparison]::OrdinalIgnoreCase
      )
    })
  } while ($remaining.Count -gt 0 -and (Get-Date) -lt $deadline)

  if ($remaining.Count -gt 0) {
    $details = ($remaining | ForEach-Object { "$($_.Name) PID $($_.ProcessId)" }) -join ', '
    throw "OmniKes runtime processes remain active ($details); refusing to replace runtime files."
  }
}

function Repair-RuntimeFilePermissions {
  if (-not (Test-Path -LiteralPath $runtimeRoot -PathType Container)) {
    # Inno Setup invokes PrepareToInstall for fresh installs as well as upgrades.
    # There are no existing runtime files to repair on a fresh installation;
    # the packaged runtime will inherit the ACLs applied by Setup.
    Write-Log "No existing runtime directory found; skipping pre-upgrade ACL repair for fresh installation: $runtimeRoot"
    return
  }

  $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
  # Avoid a recursive ACL reset: it removes explicit service-account ACEs
  # from packaged runtime files. Change only the principals needed here.
  Write-Log "Repairing required runtime access entries while preserving unrelated ACLs: $runtimeRoot"
  & $icacls $runtimeRoot /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' "${applicationServiceAccount}:(OI)(CI)(RX)" /T /C 2>&1 |
    ForEach-Object { Write-Log "$_" }
  if ($LASTEXITCODE -ne 0) {
    throw "Could not grant administrator, SYSTEM, and application-service access to runtime files (icacls /grant exit $LASTEXITCODE)."
  }
}

try {
  Write-Log "Preparing safe in-place upgrade for $InstallRoot"

  # Stop the application service before replacing Node/Next runtime files.
  $applicationService = Get-Service -Name 'OmniKesApplication' -ErrorAction SilentlyContinue
  if ($applicationService) {
    if ($applicationService.Status -ne 'Stopped') {
      Write-Log 'Stopping OmniKesApplication before replacing application runtime files.'
      Stop-Service -Name 'OmniKesApplication' -Force -ErrorAction Stop
      $applicationService = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      $applicationService.WaitForStatus(
        [System.ServiceProcess.ServiceControllerStatus]::Stopped,
        [TimeSpan]::FromSeconds(45)
      )
    }
    $applicationService.Close()
    Write-Log 'OmniKesApplication stopped; service registration and installation identity are preserved.'
  }

  $launcherPath = Join-Path $InstallRoot 'installer\omnikes.exe'
  Stop-ProcessesFromInstall 'omnikes.exe' {
    $_.ExecutablePath -and [System.IO.Path]::GetFullPath($_.ExecutablePath) -ieq $launcherPath
  } 'OmniKes launcher'

  $nodePath = Join-Path $InstallRoot 'runtime\node\node.exe'
  $serverPath = Join-Path $InstallRoot 'app\server.js'
  Stop-ProcessesFromInstall 'node.exe' {
    $_.ExecutablePath -and
    [System.IO.Path]::GetFullPath($_.ExecutablePath) -ieq $nodePath -and
    $_.CommandLine -and $_.CommandLine.Contains($serverPath)
  } 'OmniKes Node server'

  $service = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction SilentlyContinue
  if ($service) {
    if ($service.Status -ne 'Stopped') {
      Write-Log 'Stopping OmniKesPostgreSQL before replacing embedded PostgreSQL runtime files.'
      Stop-Service -Name 'OmniKesPostgreSQL' -Force -ErrorAction Stop
      $service = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction Stop
      $service.WaitForStatus(
        [System.ServiceProcess.ServiceControllerStatus]::Stopped,
        [TimeSpan]::FromSeconds(60)
      )
    }
    $service.Close()
  }

  # Catch helper processes launched from this installation that are not
  # children of the Windows services.
  Stop-AllProcessesFromRuntime

  $postgresPath = Join-Path $InstallRoot 'runtime\postgresql\bin\postgres.exe'
  $remainingPostgres = @(Get-CimInstance Win32_Process -Filter "Name = 'postgres.exe'" -ErrorAction Stop |
    Where-Object { $_.ExecutablePath -and [System.IO.Path]::GetFullPath($_.ExecutablePath) -ieq $postgresPath })
  if ($remainingPostgres.Count -gt 0) {
    throw 'Embedded PostgreSQL processes are still active after service stop; refusing to replace locked DLLs.'
  }

  # Repair only the app-owned Program Files runtime ACLs. ProgramData, database
  # files, credentials, backups, and user documents are deliberately untouched.
  Repair-RuntimeFilePermissions

  Write-Log 'Safe upgrade preparation passed: services and runtime processes are stopped; runtime ACLs are writable by Setup; ProgramData was not modified.'
  exit 0
} catch {
  Write-Log "SAFE UPGRADE PREPARATION FAILED: $($_.Exception.Message)"
  Write-Error $_
  exit 1
}
