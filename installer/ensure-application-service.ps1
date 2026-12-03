param(
  [Parameter(Mandatory = $true)][string]$InstallRoot,
  [string]$ProgramDataDir = $env:ProgramData,
  [string]$DiagnosticLog = '',
  [string]$ResultFile = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$serviceName = 'OmniKesApplication'
$serviceAccount = 'NT SERVICE\OmniKesApplication'
$InstallRoot = [System.IO.Path]::GetFullPath($InstallRoot)
if (-not $ProgramDataDir) { throw 'ProgramData directory is not available.' }
$ProgramDataDir = [System.IO.Path]::GetFullPath($ProgramDataDir)
$serviceExe = Join-Path $InstallRoot 'installer\OmniKesService.exe'
$appEnv = Join-Path $InstallRoot 'app\.env'
$identityDir = Join-Path $ProgramDataDir 'OmniKes\license'
$identityFile = Join-Path $identityDir 'installation-identity.dpapi'
$dataRoot = Join-Path $ProgramDataDir 'OmniKes'
if ([string]::IsNullOrWhiteSpace($DiagnosticLog)) {
  $DiagnosticLog = Join-Path $dataRoot 'logs\ensure-application-service.log'
}
if ([string]::IsNullOrWhiteSpace($ResultFile)) {
  $ResultFile = Join-Path $dataRoot 'logs\ensure-application-service.success'
}
$diagnosticDirectory = Split-Path -Parent $DiagnosticLog
New-Item -ItemType Directory -Path $diagnosticDirectory -Force | Out-Null
Remove-Item -LiteralPath $ResultFile -Force -ErrorAction SilentlyContinue
function Write-Diagnostic([string]$Message) {
  $entry = '[' + (Get-Date).ToString('o') + '] ' + $Message
  Add-Content -LiteralPath $DiagnosticLog -Value $entry -Encoding UTF8
}
trap {
  try { Write-Diagnostic ('FATAL: ' + ($_ | Out-String).Trim()) } catch {}
  throw
}
Write-Diagnostic '=== ENSURE APPLICATION SERVICE START ==='
Write-Diagnostic ("PowerShell={0}; PID={1}; Identity={2}; Elevated={3}" -f $PSVersionTable.PSVersion, $PID, [Security.Principal.WindowsIdentity]::GetCurrent().Name, ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))
Write-Diagnostic ("InstallRoot={0}; ProgramDataDir={1}; ScriptPath={2}; ResultFile={3}" -f $InstallRoot, $ProgramDataDir, $PSCommandPath, $ResultFile)

# Preserve backups created by older per-user/server launches. Copy them into
# the service-owned ProgramData directory; never move or delete the originals.
$legacyBackupDir = Join-Path $InstallRoot 'app\.omnikes\backups'
$backupDir = Join-Path $dataRoot 'backups'
if (Test-Path -LiteralPath $legacyBackupDir -PathType Container) {
  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
  $legacyRoot = $legacyBackupDir.TrimEnd([System.IO.Path]::DirectorySeparatorChar)
  foreach ($legacyFile in @(Get-ChildItem -LiteralPath $legacyBackupDir -File -Recurse)) {
    $relativePath = $legacyFile.FullName.Substring($legacyRoot.Length).TrimStart([System.IO.Path]::DirectorySeparatorChar)
    $destination = Join-Path $backupDir $relativePath
    $destinationDirectory = Split-Path -Parent $destination
    New-Item -ItemType Directory -Path $destinationDirectory -Force | Out-Null

    if (Test-Path -LiteralPath $destination -PathType Leaf) {
      $sourceHash = (Get-FileHash -LiteralPath $legacyFile.FullName -Algorithm SHA256).Hash
      $destinationHash = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash
      if ($sourceHash -eq $destinationHash) { continue }
      $stamp = [guid]::NewGuid().ToString('N')
      $destination = Join-Path $destinationDirectory ($legacyFile.BaseName + '.legacy-' + $stamp + $legacyFile.Extension)
    }

    Copy-Item -LiteralPath $legacyFile.FullName -Destination $destination -ErrorAction Stop
  }
}

foreach ($required in @($serviceExe, $appEnv, $identityFile,
    (Join-Path $dataRoot 'app-port.txt'), (Join-Path $dataRoot 'postgresql-port.txt'))) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
    throw "Required OmniKes service input is missing: $required"
  }
}

$sc = Join-Path $env:SystemRoot 'System32\sc.exe'
$icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
if (-not (Test-Path $sc) -or -not (Test-Path $icacls)) {
  throw 'Windows service or ACL management tools are unavailable.'
}

function Remove-StandardUserAllowAces([string]$Path) {
  & $icacls $Path '/remove:g' '*S-1-5-32-545' '*S-1-5-11' '*S-1-1-0' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Could not remove standard-user ACL entries from $Path." }
}

$existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if (-not $existing) {
  $binaryPath = '"' + $serviceExe + '"'
  # Register first, then assign the virtual service account after SCM knows
  # the service name (NT SERVICE\\<ServiceName> is derived from that name).
  & $sc create $serviceName 'binPath=' $binaryPath 'start=' 'auto'
  if ($LASTEXITCODE -ne 0) { throw "Could not register Windows service $serviceName (exit $LASTEXITCODE)." }
}

# A virtual service account (NT SERVICE\\<name>) has no password. Omitting
# password= is required: passing an empty native argument makes sc.exe config
# reject the command with ERROR_INVALID_COMMAND_LINE (1639).
$configOutput = & $sc config $serviceName 'binPath=' ('"' + $serviceExe + '"') 'start=' 'delayed-auto' 'obj=' $serviceAccount 'depend=' 'OmniKesPostgreSQL' 2>&1
$configExitCode = $LASTEXITCODE
Write-Diagnostic ("SC config exit={0}; output={1}" -f $configExitCode, (($configOutput | Out-String).Trim()))
if ($configExitCode -ne 0) { throw "Could not configure Windows service $serviceName (exit $configExitCode): $configOutput" }
& $sc sidtype $serviceName 'unrestricted' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Could not enable the service SID for $serviceName." }
& $sc failure $serviceName 'reset=' '86400' 'actions=' 'restart/5000/restart/15000/restart/30000'
if ($LASTEXITCODE -ne 0) { throw "Could not configure automatic recovery for $serviceName." }

# The service account can read packaged runtime files. User accounts retain no
# access to the installation identity or the database credential file.
& $icacls $InstallRoot '/grant' "${serviceAccount}:(OI)(CI)(RX)" '/T' '/C' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not grant the application service read access to packaged files.' }

Remove-StandardUserAllowAces $appEnv
& $icacls $appEnv '/inheritance:r' '/grant:r' '*S-1-5-18:(R)' '*S-1-5-32-544:(R)' "${serviceAccount}:(R)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not restrict access to the OmniKes application environment file.' }

Remove-StandardUserAllowAces $identityDir
& $icacls $identityDir '/inheritance:r' '/grant:r' '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' "${serviceAccount}:(OI)(CI)(RX)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not restrict the installation identity directory to the service and system administrators.' }
Remove-StandardUserAllowAces $identityFile
& $icacls $identityFile '/inheritance:r' '/grant:r' '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' "${serviceAccount}:(R)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not restrict access to the protected installation identity.' }

# The service must read the selected ports, but it does not need access to
# PostgreSQL's data directory or credential file.
& $icacls $dataRoot '/grant' "${serviceAccount}:(RX)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not grant the application service read access to ProgramData configuration.' }
foreach ($portConfig in @((Join-Path $dataRoot 'app-port.txt'), (Join-Path $dataRoot 'postgresql-port.txt'))) {
  & $icacls $portConfig '/grant' "${serviceAccount}:(R)" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Could not grant the application service read access to $portConfig." }
}

$serviceWritable = @(
  (Join-Path $dataRoot 'logs'),
  (Join-Path $dataRoot 'cache'),
  (Join-Path $dataRoot 'temp'),
  (Join-Path $dataRoot 'backups'),
  (Join-Path $dataRoot 'next-cache'),
  (Join-Path $dataRoot 'license-state')
)
foreach ($directory in $serviceWritable) {
  New-Item -ItemType Directory -Path $directory -Force | Out-Null
  Remove-StandardUserAllowAces $directory
  & $icacls $directory '/inheritance:r' '/grant:r' '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' "${serviceAccount}:(OI)(CI)(M)" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Could not grant the application service write access to $directory." }
}

# Grant standard users only query/start rights. They cannot stop the service,
# change its executable/account/configuration, or read its protected files.
Write-Diagnostic ("Service existence before DACL: " + [bool](Get-Service -Name $serviceName -ErrorAction SilentlyContinue))
$descriptor = (& $sc sdshow $serviceName 2>&1 | Out-String).Trim()
$sdshowBeforeExit = $LASTEXITCODE
Write-Diagnostic ("SC sdshow BEFORE sdset exit={0}; output={1}" -f $sdshowBeforeExit, $descriptor)
if ($sdshowBeforeExit -ne 0) { throw "sc.exe sdshow before DACL update failed (exit $sdshowBeforeExit): $descriptor" }
$daclMatch = [regex]::Match($descriptor, 'D:.*?(?=S:|$)', [System.Text.RegularExpressions.RegexOptions]::Singleline)
if (-not $daclMatch.Success) { throw 'Could not read the application service security descriptor.' }

# Use the explicit SERVICE_ALL_ACCESS rights string. SCM expands GenericAll (GA)
# when it serializes the descriptor, so writing the expanded mask makes the
# post-write read-back deterministic. BUILTIN\Users receive only query-status,
# start, and interrogate rights (never stop/change).
$serviceDacl = 'D:(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)(A;;LCRPLO;;;BU)'
$updated = $descriptor.Substring(0, $daclMatch.Index) + $serviceDacl + $descriptor.Substring($daclMatch.Index + $daclMatch.Length)
Write-Diagnostic ("SC sdset requested descriptor: " + $updated)
$sdsetOutput = & $sc sdset $serviceName $updated 2>&1
$sdsetExitCode = $LASTEXITCODE
Write-Diagnostic ("SC sdset exit={0}; output={1}" -f $sdsetExitCode, (($sdsetOutput | Out-String).Trim()))
if ($sdsetExitCode -ne 0) {
  throw "Could not apply the restricted application service security descriptor (sc.exe exit $sdsetExitCode): $sdsetOutput"
}

# Read the descriptor back from SCM. Do not silently continue if Windows did
# not persist the intended access rules.
$verifiedDescriptor = (& $sc sdshow $serviceName 2>&1 | Out-String).Trim()
$verifiedSdshowExitCode = $LASTEXITCODE
Write-Diagnostic ("SC sdshow AFTER sdset exit={0}; output={1}" -f $verifiedSdshowExitCode, $verifiedDescriptor)
if ($verifiedSdshowExitCode -ne 0) { throw "sc.exe sdshow after DACL update failed (exit $verifiedSdshowExitCode): $verifiedDescriptor" }
$verifiedDaclMatch = [regex]::Match($verifiedDescriptor, 'D:.*?(?=S:|$)', [System.Text.RegularExpressions.RegexOptions]::Singleline)
if (-not $verifiedDaclMatch.Success) {
  throw "Windows returned no readable DACL after securing OmniKes service. Actual descriptor: $verifiedDescriptor"
}
$verifiedDacl = $verifiedDaclMatch.Value.Trim()
if ($verifiedDacl -cne $serviceDacl) {
  throw "Windows did not persist the exact OmniKes service DACL. Expected: $serviceDacl Actual: $verifiedDacl"
}
Write-Host "OMNIKES APPLICATION SERVICE DACL APPLIED AND VERIFIED: $verifiedDacl"

$service = Get-Service -Name $serviceName
if ($service.Status -ne 'Running') {
  Start-Service -Name $serviceName
  $service = Get-Service -Name $serviceName
  $service.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Running, [TimeSpan]::FromSeconds(30))
}
$service.Close()

# A Running SCM state only confirms that the host process started. Wait for
# the real Next.js health endpoint before allowing setup to report success.
$appPort = (Get-Content -LiteralPath (Join-Path $dataRoot 'app-port.txt') -Raw).Trim()
$healthUrl = "http://127.0.0.1:$appPort/api/health"
$healthDeadline = (Get-Date).AddSeconds(90)
$healthReady = $false
do {
  try {
    $health = Invoke-WebRequest -Uri $healthUrl -UseBasicParsing -TimeoutSec 3
    $healthBody = $health.Content | ConvertFrom-Json
    if ($health.StatusCode -eq 200 -and $healthBody.application -eq 'OmniKes') {
      $healthReady = $true
      break
    }
  } catch {}
  Start-Sleep -Seconds 1
} while ((Get-Date) -lt $healthDeadline)

if (-not $healthReady) {
  throw "OmniKes application service did not become healthy within 90 seconds. Review $dataRoot\logs\application-service.log."
}

Write-Diagnostic ("Service healthy; final state={0}" -f (Get-Service -Name $serviceName).Status)
Set-Content -LiteralPath $ResultFile -Value 'OMNIKES_APPLICATION_SERVICE_CONFIGURATION_SUCCESS' -Encoding ASCII
Write-Diagnostic ("SUCCESS marker written: " + $ResultFile)
Write-Diagnostic '=== ENSURE APPLICATION SERVICE COMPLETE ==='
Write-Host 'OmniKes dedicated application service registered, secured, and healthy.'
