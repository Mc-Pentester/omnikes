param(
  [Parameter(Mandatory = $true)]
  [string]$SetupExe,

  [string]$ExpectedLicenseApiUrl,

  [string]$ExpectedLicensePublicKeySpki
)

$ErrorActionPreference = 'Stop'
$installDir = Join-Path $env:RUNNER_TEMP 'OmniKes-Lifecycle-Test'
$programDataRoot = Join-Path $env:ProgramData 'OmniKes'
$databaseDir = Join-Path $programDataRoot 'postgresql-data'
$portFile = Join-Path $programDataRoot 'postgresql-port.txt'
$appPortFile = Join-Path $programDataRoot 'app-port.txt'
$script:baseUrl = $null
$passwordFile = Join-Path $programDataRoot '.omnikes-pg-password'
$logFile = Join-Path $env:RUNNER_TEMP 'omnikes-installer-lifecycle.log'
$licenseLog = Join-Path $programDataRoot 'legal\license-acceptance.log'

function Assert([object]$Condition, [string]$Message) {
  # Accept native booleans as well as values such as IDs without letting
  # PowerShell's parameter binder fail before the assertion can report context.
  if ($null -eq $Condition -or -not [bool]$Condition) { throw $Message }
}

function Install-OmniKes {
  Write-Host "Installing/upgrading OmniKes into $installDir"
  $arguments = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/ACCEPTLICENSE=yes', "/DIR=$installDir")
  $process = Start-Process -FilePath $SetupExe -ArgumentList $arguments -Wait -PassThru
  Assert ($process.ExitCode -eq 0) "OmniKes installer failed with exit code $($process.ExitCode)."
  Assert (Test-Path (Join-Path $installDir 'installer\omnikes.exe')) 'omnikes.exe was not installed.'
  Assert (Test-Path (Join-Path $databaseDir 'PG_VERSION')) 'PostgreSQL cluster was not initialized in ProgramData.'
  Assert (Test-Path $portFile) 'PostgreSQL port file is missing.'
  Assert (Test-Path $appPortFile) 'Application port file is missing.'
  Assert (Test-Path $passwordFile) 'PostgreSQL password file is missing.'
  $applicationEnv = Join-Path $installDir 'app\.env'
  Assert (Test-Path -LiteralPath $applicationEnv) 'The installer did not create the protected application environment file.'
  $applicationEnvText = Get-Content -LiteralPath $applicationEnv -Raw
  $hasExpectedLicenseUrl = -not [string]::IsNullOrWhiteSpace($ExpectedLicenseApiUrl)
  $hasExpectedLicenseKey = -not [string]::IsNullOrWhiteSpace($ExpectedLicensePublicKeySpki)
  Assert ($hasExpectedLicenseUrl -eq $hasExpectedLicenseKey) 'The lifecycle test must receive both expected central license values or neither.'

  $hasInstalledLicenseUrl = $applicationEnvText -match '(?m)^OMNIKES_LICENSE_API_URL="[^"]+"
  Assert (Test-Path -LiteralPath $licenseLog) "The installer did not persist the license acceptance record at expected path: $licenseLog."
  $licenseRecord = Get-Content -LiteralPath $licenseLog -Raw
  Assert ($licenseRecord.Contains('ContractVersion=1.0')) 'The license acceptance record has no contract version.'
  Assert ($licenseRecord.Contains('Editor=Kodyra Technologies')) 'The license acceptance record has the wrong editor.'
  Assert ($licenseRecord.Contains('AcceptedAtLocal=')) 'The license acceptance record has no acceptance timestamp.'
  Assert ($licenseRecord.Contains('AcceptanceMethod=ExplicitSilentCommandLine')) 'The silent installation did not record its explicit acceptance method.'
  $appPort = (Get-Content -LiteralPath $appPortFile -Raw).Trim()
  Assert ($appPort -match '^\d{4,5}$' -and [int]$appPort -ge 3001 -and [int]$appPort -le 3099) "Persisted application port is invalid: $appPort"
  $script:baseUrl = "http://127.0.0.1:$appPort"
}

function Stop-OmniKesServer {
  $service = Get-Service -Name 'OmniKesApplication' -ErrorAction SilentlyContinue
  if ($service) {
    if ($service.Status -ne 'Stopped') {
      Stop-Service -Name 'OmniKesApplication' -Force -ErrorAction Stop
      $service = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      $service.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(45))
    }
    $service.Close()
  }
  Start-Sleep -Seconds 2
}

function Write-ApplicationServiceDiagnostics([string]$Reason) {
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add("=== APPLICATION SERVICE FAILURE DIAGNOSTICS: $Reason ===")
  $service = Get-CimInstance Win32_Service -Filter "Name='OmniKesApplication'" -ErrorAction SilentlyContinue
  if ($service) {
    $lines.Add(("Win32_Service: State={0}; StartMode={1}; StartName={2}; ExitCode={3}; ServiceSpecificExitCode={4}; ProcessId={5}; PathName={6}" -f $service.State, $service.StartMode, $service.StartName, $service.ExitCode, $service.ServiceSpecificExitCode, $service.ProcessId, $service.PathName))
  } else {
    $lines.Add('Win32_Service: NOT FOUND')
  }
  foreach ($command in @('queryex', 'qc')) {
    $output = & (Join-Path $env:WINDIR 'System32\sc.exe') $command OmniKesApplication 2>&1
    $code = $LASTEXITCODE
    $lines.Add("sc.exe $command exit=$code")
    foreach ($line in @($output)) { $lines.Add([string]$line) }
  }
  $serviceLog = Join-Path $programDataRoot 'logs\application-service.log'
  if (Test-Path -LiteralPath $serviceLog) {
    $lines.Add("--- $serviceLog ---")
    foreach ($line in @(Get-Content -LiteralPath $serviceLog -Tail 120 -ErrorAction SilentlyContinue)) { $lines.Add([string]$line) }
  } else {
    $lines.Add("Application service log not found: $serviceLog")
  }
  $since = (Get-Date).AddMinutes(-15)
  foreach ($logName in @('System', 'Application')) {
    try {
      $events = Get-WinEvent -FilterHashtable @{ LogName = $logName; StartTime = $since } -MaxEvents 100 -ErrorAction Stop |
        Where-Object {
          $_.ProviderName -match 'Service Control Manager|\.NET Runtime|Application Error|Windows Error Reporting' -or
          $_.Message -match 'OmniKesApplication|OmniKesService'
        } | Select-Object -First 30
      foreach ($event in $events) {
        $lines.Add(("EVENT Log={0}; Provider={1}; Id={2}; Level={3}; Time={4}; Message={5}" -f $logName, $event.ProviderName, $event.Id, $event.LevelDisplayName, $event.TimeCreated.ToString('o'), $event.Message))
      }
    } catch {
      $lines.Add("Could not read $logName event log: $($_.Exception.Message)")
    }
  }
  $lines.Add('=== END APPLICATION SERVICE FAILURE DIAGNOSTICS ===')
  foreach ($line in $lines) { Write-Host $line }
  Add-Content -LiteralPath $logFile -Value $lines -Encoding UTF8
}

function Invoke-Psql([string]$Sql) {
  $port = (Get-Content -LiteralPath $portFile -Raw).Trim()
  $password = (Get-Content -LiteralPath $passwordFile -Raw).Trim()
  $psql = Join-Path $installDir 'runtime\postgresql\bin\psql.exe'
  $sqlFile = Join-Path $env:RUNNER_TEMP ("omnikes-psql-" + [guid]::NewGuid().ToString('N') + '.sql')
  $env:PGPASSWORD = $password
  try {
    # Do not pass SQL through a native -c argument: Windows PowerShell 5.1
    # can strip embedded identifier quotes before psql receives the command.
    # A UTF-8 file preserves quoted PostgreSQL identifiers exactly.
    [System.IO.File]::WriteAllText($sqlFile, $Sql, [System.Text.UTF8Encoding]::new($false))
    $output = & $psql -X -qAt -h 127.0.0.1 -p $port -U omnikes -d omnikes -v ON_ERROR_STOP=1 -f $sqlFile 2>&1
    $exitCode = $LASTEXITCODE
    Assert ($exitCode -eq 0) "PostgreSQL probe failed (exit $exitCode): $output"
    return ($output | Out-String).Trim()
  } finally {
    Remove-Item -LiteralPath $sqlFile -Force -ErrorAction SilentlyContinue
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
  }
}

try {
  Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue
  $rejectedArguments = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/DIR=$installDir")
  $rejectedProcess = Start-Process -FilePath $SetupExe -ArgumentList $rejectedArguments -Wait -PassThru
  Assert ($rejectedProcess.ExitCode -ne 0) 'Silent installation without explicit license acceptance was not rejected.'
  Assert (-not (Test-Path $installDir)) 'Silent installation without acceptance created the installation directory.'
  Install-OmniKes
  # Validate the installer-applied DACL before testing service recovery.
  $initialDescriptor = (& (Join-Path $env:WINDIR 'System32\sc.exe') sdshow OmniKesApplication 2>&1 | Out-String).Trim()
  Assert ($LASTEXITCODE -eq 0) "Could not read initial OmniKesApplication DACL: $initialDescriptor"
  $initialMatch = [regex]::Match($initialDescriptor, 'D:.*?(?=S:|$)', [System.Text.RegularExpressions.RegexOptions]::Singleline)
  Assert $initialMatch.Success "SCM returned no initial OmniKesApplication DACL: $initialDescriptor"
  $expectedInitialDacl = 'D:(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)(A;;LCRPLO;;;BU)'
  Assert ($initialMatch.Value.Trim() -ceq $expectedInitialDacl) "Installer did not apply the expected OmniKesApplication DACL. Expected: $expectedInitialDacl Actual: $($initialMatch.Value.Trim())"

  # Verify a non-administrator can recover a stopped PostgreSQL service.
  # The installer must grant only SERVICE_START to BUILTIN\Users.
  $qaUserName = 'OmniKesStandardQA'
  $qaPassword = ConvertTo-SecureString 'OmniKes-Standard-QA-2026!x' -AsPlainText -Force
  $qaCredential = New-Object System.Management.Automation.PSCredential(($env:COMPUTERNAME + '\' + $qaUserName), $qaPassword)
  try {
    if (Get-LocalUser -Name $qaUserName -ErrorAction SilentlyContinue) {
      Remove-LocalUser -Name $qaUserName
    }
    New-LocalUser -Name $qaUserName -Password $qaPassword -PasswordNeverExpires -UserMayNotChangePassword | Out-Null
    $scExe = Join-Path $env:WINDIR 'System32\sc.exe'
    # OmniKesApplication declares OmniKesPostgreSQL as a service dependency.
    # Stop the dependent application first; sc.exe stop does not implicitly
    # stop dependents and otherwise returns ERROR_DEPENDENT_SERVICES_RUNNING.
    $dependentApp = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
    if ($dependentApp.Status -ne 'Stopped') {
      Stop-Service -Name 'OmniKesApplication' -Force -ErrorAction Stop
      $dependentApp = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      $dependentApp.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(45))
    }
    # Make this a deterministic manual-start test. An automatic-start service can
    # be brought back by another boot/start trigger between the stop assertion
    # and the standard-user StartService call. Preserve and restore its original
    # startup mode in the finally block below.
    $postgresServiceConfig = Get-CimInstance Win32_Service -Filter "Name='OmniKesPostgreSQL'" -ErrorAction Stop
    $script:postgresOriginalStartMode = [string]$postgresServiceConfig.StartMode
    $postgresDemandOutput = & $scExe config OmniKesPostgreSQL 'start=' 'demand' 2>&1
    $postgresDemandExitCode = $LASTEXITCODE
    Assert ($postgresDemandExitCode -eq 0) "Could not place PostgreSQL in temporary manual-start mode (sc.exe exit $postgresDemandExitCode): $($postgresDemandOutput | Out-String)"
    # OmniKesApplication declares OmniKesPostgreSQL as a dependency. Keep the
    # dependent application stopped while establishing the stopped DB state.
    $stopServiceOutput = & $scExe stop OmniKesPostgreSQL 2>&1
    $stopServiceExitCode = $LASTEXITCODE
    Assert ($stopServiceExitCode -eq 0) ("Administrator could not stop PostgreSQL for the standard-user service-start test (sc.exe exit $stopServiceExitCode). SCM output: $($stopServiceOutput | Out-String)")
    $serviceStopped = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
      $serviceState = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction Stop
      if ($serviceState.Status -eq 'Stopped') { $serviceStopped = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $serviceStopped 'PostgreSQL service did not reach Stopped before the standard-user start test.'
    # Re-read immediately before impersonation so a race is reported as a
    # state-stabilization failure, never misreported as a permissions failure.
    $serviceState = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction Stop
    Assert ($serviceState.Status -eq 'Stopped') "PostgreSQL was not stopped immediately before the standard-user start test (state: $($serviceState.Status))."
    $standardStart = Start-Process -FilePath $scExe -ArgumentList @('start', 'OmniKesPostgreSQL') -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    if ($standardStart.ExitCode -ne 0) {
      $serviceAfterStartAttempt = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction Stop
      if ($standardStart.ExitCode -eq 1056 -and $serviceAfterStartAttempt.Status -eq 'Running') {
        throw 'PostgreSQL started between the final Stopped-state check and the standard-user StartService request (SCM error 1056). This is a service-state race; the standard-user permission probe is inconclusive.'
      }
      throw "A standard Windows user could not start OmniKesPostgreSQL from the confirmed Stopped state (sc.exe exit $($standardStart.ExitCode), resulting state $($serviceAfterStartAttempt.Status))."
    }
    $pgPortForStandardUser = (Get-Content -LiteralPath $portFile -Raw).Trim()
    $pgReadyForStandardUser = Join-Path $installDir 'runtime\postgresql\bin\pg_isready.exe'
    $pgStartedForStandardUser = $false
    for ($attempt = 0; $attempt -lt 45; $attempt++) {
      & $pgReadyForStandardUser -h 127.0.0.1 -p $pgPortForStandardUser -t 2 *> $null
      if ($LASTEXITCODE -eq 0) { $pgStartedForStandardUser = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $pgStartedForStandardUser 'PostgreSQL did not become ready after a standard user started its Windows service.'
    Write-Host 'STANDARD WINDOWS USER CAN START POSTGRESQL SERVICE: PASS'

    # Standard users may control service start/stop but must not read secrets.
    $identityFile = Join-Path $programDataRoot 'license\installation-identity.dpapi'
    $applicationEnv = Join-Path $installDir 'app\.env'
    foreach ($protectedFile in @($identityFile, $applicationEnv)) {
      $probeCommand = "try { [System.IO.File]::ReadAllBytes('$protectedFile') | Out-Null; exit 0 } catch { exit 1 }"
      $readProbe = Start-Process -FilePath (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList @('-NoProfile', '-Command', $probeCommand) -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
      Assert ($readProbe.ExitCode -ne 0) "A standard Windows user could read protected OmniKes file: $protectedFile"
    }
    Write-Host 'STANDARD WINDOWS USER CANNOT READ LICENSE IDENTITY OR DATABASE CREDENTIALS: PASS'

    # PostgreSQL restart can stop its dependent application service. Recover it
    # and prove the health endpoint is live before issuing any stop request.
    $adminIdentity = (& whoami.exe 2>&1 | Out-String).Trim()
    $appServiceState = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
    if ($appServiceState.Status -ne 'Running') {
      try {
        Start-Service -Name 'OmniKesApplication' -ErrorAction Stop
      } catch {
        $startError = $_
        Write-ApplicationServiceDiagnostics ("Start-Service after PostgreSQL standard-user restart failed: " + $startError.Exception.ToString())
        throw ("Could not recover OmniKesApplication after PostgreSQL restart. " + $startError.Exception.ToString())
      }
    }
    $appRecovered = $false
    for ($attempt = 0; $attempt -lt 90; $attempt++) {
      $appServiceState = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      try {
        $appHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
        if ($appServiceState.Status -eq 'Running' -and $appHealth.StatusCode -eq 200) {
          $appRecovered = $true
          break
        }
      } catch {}
      Start-Sleep -Seconds 1
    }
    Assert $appRecovered 'OmniKesApplication did not recover after PostgreSQL restart; refusing to stop a non-running service.'

    # Verify the effective descriptor returned by SCM, not just the intended
    # installer command. Standard users must not receive stop/change rights.
    $serviceSecurityDescriptor = (& $scExe sdshow OmniKesApplication 2>&1 | Out-String).Trim()
    Assert ($LASTEXITCODE -eq 0) "Could not read OmniKesApplication service DACL: $serviceSecurityDescriptor"
    $daclMatch = [regex]::Match($serviceSecurityDescriptor, 'D:.*?(?=S:|$)', [System.Text.RegularExpressions.RegexOptions]::Singleline)
    Assert $daclMatch.Success "SCM returned no readable DACL for OmniKesApplication: $serviceSecurityDescriptor"
    $actualDacl = $daclMatch.Value
    Assert ($actualDacl.Contains('(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)')) "Administrators lack full service rights. Actual DACL: $actualDacl"
    Assert ($actualDacl.Contains('(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)')) "LocalSystem lacks full service rights. Actual DACL: $actualDacl"
    Assert ($actualDacl.Contains('(A;;LCRPLO;;;BU)')) "BUILTIN\\Users do not have the expected query/start/interrogate rights. Actual DACL: $actualDacl"
    Assert ($actualDacl -eq 'D:(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)(A;;LCRPLO;;;BU)') "OmniKesApplication DACL contains unexpected or excessive ACEs. Actual DACL: $actualDacl"
    Write-Host "OMNIKES APPLICATION SERVICE DACL VERIFIED: $actualDacl"

    # This stop is now meaningful: SCM and the health endpoint both confirmed
    # that OmniKesApplication is running.
    $stopAppOutput = & $scExe stop OmniKesApplication 2>&1
    $stopAppExitCode = $LASTEXITCODE
    Assert ($stopAppExitCode -eq 0) ("Administrator '$adminIdentity' could not stop running OmniKesApplication (sc.exe exit $stopAppExitCode). SCM output: $($stopAppOutput | Out-String). Service DACL: $serviceSecurityDescriptor")
    $appServiceStopped = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
      $appServiceState = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      if ($appServiceState.Status -eq 'Stopped') { $appServiceStopped = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $appServiceStopped 'OmniKesApplication did not stop before the standard-user start test.'
    $standardAppStart = Start-Process -FilePath $scExe -ArgumentList @('start', 'OmniKesApplication') -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    Assert ($standardAppStart.ExitCode -eq 0) "A standard Windows user could not start OmniKesApplication (sc.exe exit $($standardAppStart.ExitCode))."
    $appHealthReady = $false
    for ($attempt = 0; $attempt -lt 90; $attempt++) {
      try {
        $appHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
        if ($appHealth.StatusCode -eq 200) { $appHealthReady = $true; break }
      } catch {}
      Start-Sleep -Seconds 1
    }
    Assert $appHealthReady 'OmniKes application service did not become healthy after a standard user started it.'
    $standardAppStop = Start-Process -FilePath $scExe -ArgumentList @('stop', 'OmniKesApplication') -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    Assert ($standardAppStop.ExitCode -ne 0) 'A standard Windows user unexpectedly has permission to stop the OmniKes application service.'
    $clockStateFile = Join-Path $programDataRoot 'license-state\clock-checkpoint.json'
    $clockStateReady = $false
    for ($attempt = 0; $attempt -lt 15; $attempt++) {
      if (Test-Path -LiteralPath $clockStateFile) { $clockStateReady = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $clockStateReady 'The Windows service did not create its protected license clock checkpoint.'
    $clockReadProbeCommand = "try { [System.IO.File]::ReadAllBytes('$clockStateFile') | Out-Null; exit 0 } catch { exit 1 }"
    $clockReadProbe = Start-Process -FilePath (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList @('-NoProfile', '-Command', $clockReadProbeCommand) -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    Assert ($clockReadProbe.ExitCode -ne 0) 'A standard Windows user could read the protected license clock checkpoint.'
    Write-Host 'STANDARD WINDOWS USER CAN START BUT CANNOT STOP SERVICE OR READ LICENSE CLOCK STATE: PASS'
  } finally {
    # Restore the installer-configured startup mode even when the permission
    # assertion fails, so this test never leaves the runner service reconfigured.
    if ($script:postgresOriginalStartMode) {
      $restoreStartType = switch ($script:postgresOriginalStartMode) {
        'Auto' { 'auto' }
        'Manual' { 'demand' }
        'Disabled' { 'disabled' }
        default { $null }
      }
      if ($restoreStartType) {
        $restoreOutput = & $scExe config OmniKesPostgreSQL 'start=' $restoreStartType 2>&1
        $restoreExitCode = $LASTEXITCODE
        Assert ($restoreExitCode -eq 0) "Could not restore PostgreSQL startup mode '$($script:postgresOriginalStartMode)' (sc.exe exit $restoreExitCode): $($restoreOutput | Out-String)"
      }
      Remove-Variable -Name postgresOriginalStartMode -Scope Script -ErrorAction SilentlyContinue
    }
    if (Get-LocalUser -Name $qaUserName -ErrorAction SilentlyContinue) {
      Remove-LocalUser -Name $qaUserName
    }
  }

  $initialBackups = @(Get-ChildItem -LiteralPath (Join-Path $programDataRoot 'backups') -Filter 'omnikes-pre-migration-*.dump' -File -ErrorAction SilentlyContinue)
  Assert ($initialBackups.Count -eq 0) 'A fresh Windows installation created an unnecessary pre-migration backup.'

  # The installer provisions and starts the application under its dedicated service account.
  if ((Get-Service -Name 'OmniKesApplication').Status -ne 'Running') { Start-Service -Name 'OmniKesApplication' -ErrorAction Stop }
  $healthReady = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    try {
      $health = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
      if ($health.StatusCode -eq 200) { $healthReady = $true; break }
    } catch {}
    Start-Sleep -Seconds 1
  }

  if (-not $healthReady) {
    Write-Host '=== OmniKes launcher diagnostics ==='
    $launcherLogDir = Join-Path $env:LOCALAPPDATA 'OmniKes\logs'
    if (Test-Path $launcherLogDir) {
      Get-ChildItem $launcherLogDir -Filter 'launcher-*.log' -File |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 2 |
        ForEach-Object {
          Write-Host "--- $($_.FullName) ---"
          Get-Content -LiteralPath $_.FullName -Tail 160
        }
    } else {
      Write-Host "Launcher log directory not found: $launcherLogDir"
    }

    $runtimeLog = Join-Path $programDataRoot 'logs\runtime-install.log'
    if (Test-Path $runtimeLog) {
      Write-Host "--- $runtimeLog ---"
      Get-Content -LiteralPath $runtimeLog -Tail 160
    }

    Write-Host '--- PostgreSQL service ---'
    sc.exe queryex OmniKesPostgreSQL 2>&1
    Write-Host '--- PostgreSQL port configuration ---'
    if (Test-Path $portFile) {
      $diagnosticPort = (Get-Content -LiteralPath $portFile -Raw).Trim()
      Write-Host "Configured port: $diagnosticPort"
      & (Join-Path $installDir 'runtime\postgresql\bin\pg_isready.exe') -h 127.0.0.1 -p $diagnosticPort -t 3 2>&1
    } else {
      Write-Host 'PostgreSQL port file is missing.'
    }

    Write-Host '--- Relevant processes ---'
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^(node|postgres|omnikes)\.exe$' } |
      Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine |
      Format-List

    Write-Host '--- Application port listeners ---'
    if (Test-Path $appPortFile) {
      $diagnosticAppPort = (Get-Content -LiteralPath $appPortFile -Raw).Trim()
      Write-Host "Configured application port: $diagnosticAppPort"
      netstat.exe -ano -p tcp | Select-String ":$diagnosticAppPort"
    }
    Write-Host '=== End OmniKes launcher diagnostics ==='
  }

  Assert $healthReady 'Packaged OmniKes server did not become healthy.'

  # Reproduce the first-install user journey: create the admin, then create the first store.
  $session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
  $registration = @{
    organizationName = 'OmniKes Windows Installer QA'
    name = 'Installer QA Admin'
    email = 'installer-qa@omnikes.local'
    password = 'OmniKes-QA-Password-2026!'
    confirmPassword = 'OmniKes-QA-Password-2026!'
  } | ConvertTo-Json
  # Use .NET HttpClient for this POST instead of Windows PowerShell 5.1
  # Invoke-WebRequest, which can throw an internal NullReferenceException on
  # otherwise valid responses when handling cookies on hosted Windows runners.
  Add-Type -AssemblyName System.Net.Http
  $httpClient = New-Object System.Net.Http.HttpClient
  try {
    $request = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, "$baseUrl/api/auth/register")
    $request.Headers.TryAddWithoutValidation('Origin', $baseUrl) | Out-Null
    $request.Content = New-Object System.Net.Http.StringContent($registration, [System.Text.Encoding]::UTF8, 'application/json')
    $registerHttpResponse = $httpClient.SendAsync($request).GetAwaiter().GetResult()
    $registerContent = $registerHttpResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    Assert ([int]$registerHttpResponse.StatusCode -eq 200 -or [int]$registerHttpResponse.StatusCode -eq 201) "First administrator registration returned HTTP $([int]$registerHttpResponse.StatusCode): $registerContent"
    $registerResponse = $registerContent | ConvertFrom-Json
    Assert (-not [string]::IsNullOrWhiteSpace([string]$registerResponse.user.organizationId)) 'First administrator registration did not return an organization.'
    # The production cookie is Secure; pass its token explicitly because the CI smoke test uses local HTTP.
    $cookieHeader = ''
    if ($registerHttpResponse.Headers.Contains('Set-Cookie')) {
      $cookieHeader = [string]::Join('; ', $registerHttpResponse.Headers.GetValues('Set-Cookie'))
    }
    $tokenMatch = [regex]::Match($cookieHeader, 'auth_token=([^;]+)')
    Assert ($tokenMatch.Success) "Registration did not issue an auth_token cookie. Response headers: $($registerHttpResponse.Headers)"
  } finally {
    if ($request) { $request.Dispose() }
    $httpClient.Dispose()
  }
  # Use the bearer-token path supported by getSessionToken. This avoids
  # Windows PowerShell 5.1's inconsistent handling of manually supplied Cookie
  # headers while still exercising the production session validation.
  $authToken = $tokenMatch.Groups[1].Value
  $apiClient = New-Object System.Net.Http.HttpClient
  $apiClient.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $authToken)
  $apiClient.DefaultRequestHeaders.TryAddWithoutValidation('Origin', $baseUrl) | Out-Null

  $roleHttpResponse = $apiClient.GetAsync("$baseUrl/api/admin/roles").GetAwaiter().GetResult()
  $roleContent = $roleHttpResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
  Assert ([int]$roleHttpResponse.StatusCode -eq 200) "Admin roles API returned HTTP $([int]$roleHttpResponse.StatusCode): $roleContent"
  $roleResponse = $roleContent | ConvertFrom-Json
  $expectedRoleNames = @('ADMIN', 'MANAGER', 'SUPERVISOR', 'CASHIER', 'SALES_ASSOCIATE', 'INVENTORY_MANAGER', 'WAREHOUSE_CLERK', 'PURCHASING_MANAGER', 'ACCOUNTANT', 'SALES_MANAGER', 'CUSTOMER_SERVICE', 'STORE_MANAGER', 'SELLER', 'AUDITOR')
  $actualRoleNames = @($roleResponse.roles | ForEach-Object { $_.name })
  foreach ($roleName in $expectedRoleNames) { Assert ($actualRoleNames -contains $roleName) "Standard role '$roleName' is missing after first registration." }
  Assert ($actualRoleNames.Count -ge $expectedRoleNames.Count) "Expected at least $($expectedRoleNames.Count) standard roles, found $($actualRoleNames.Count)."
  Write-Host 'FIRST ORGANIZATION STANDARD RBAC ROLES: PASS'

  $storePayload = @{
    name = 'Magasin QA'
    code = 'QA-FIRST-STORE'
    address = ''
    city = ''
    country = ''
    phone = ''
    # email intentionally omitted: it is optional.
  } | ConvertTo-Json
  $storeRequest = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, "$baseUrl/api/stores")
  $storeRequest.Content = New-Object System.Net.Http.StringContent($storePayload, [System.Text.Encoding]::UTF8, 'application/json')
  try {
    $storeHttpResponse = $apiClient.SendAsync($storeRequest).GetAwaiter().GetResult()
    $storeContent = $storeHttpResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    Assert ([int]$storeHttpResponse.StatusCode -eq 200 -or [int]$storeHttpResponse.StatusCode -eq 201) "First store API returned HTTP $([int]$storeHttpResponse.StatusCode): $storeContent"
    $storeResponse = $storeContent | ConvertFrom-Json
  } finally {
    $storeRequest.Dispose()
    $apiClient.Dispose()
  }
  Assert ($null -ne $storeResponse.store) "First store API response did not contain a store object: $storeContent"
  $storeId = [string]$storeResponse.store.id
  $organizationId = [string]$registerResponse.user.organizationId
  Assert (-not [string]::IsNullOrWhiteSpace($storeId)) 'First store API did not return a persisted store ID.'
  Assert ($storeResponse.store.code -eq 'QA-FIRST-STORE') 'First store response contains an unexpected store code.'
  # Confirm the API result is durable in PostgreSQL and belongs to the new organization.
  $escapedStoreId = $storeId.Replace("'", "''")
  $escapedOrganizationId = $organizationId.Replace("'", "''")
  # Diagnose schema drift before checking the quoted camelCase identifier.
  $organizationColumn = Invoke-Psql "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'stores' AND column_name = 'organizationId';"
  Assert ([int]$organizationColumn -eq 1) 'The stores.organizationId column is missing from the installed database schema.'
  $storePersistedSql = 'SELECT COUNT(*) FROM stores WHERE id = ''' + $escapedStoreId + ''' AND code = ''QA-FIRST-STORE'' AND "organizationId" = ''' + $escapedOrganizationId + ''';'
  $storePersisted = Invoke-Psql $storePersistedSql
  Assert ([int]$storePersisted -eq 1) 'First store API returned a store that was not persisted for the newly created organization.'
  Write-Host 'FIRST ADMIN + FIRST STORE API + DATABASE PERSISTENCE: PASS'

  # Put durable markers in PostgreSQL and in the legacy backup folder, then
  # verify the service migration copies backups without deleting the originals.
  [void](Invoke-Psql "CREATE TABLE IF NOT EXISTS installer_upgrade_probe (probe_key text PRIMARY KEY, probe_value text NOT NULL); INSERT INTO installer_upgrade_probe VALUES ('preservation', 'must-survive-upgrade') ON CONFLICT (probe_key) DO UPDATE SET probe_value = EXCLUDED.probe_value;")
  $legacyBackupDir = Join-Path $installDir 'app\.omnikes\backups'
  New-Item -ItemType Directory -Path $legacyBackupDir -Force | Out-Null
  $legacyBackupFile = Join-Path $legacyBackupDir 'legacy-backup-preservation-probe.txt'
  Set-Content -LiteralPath $legacyBackupFile -Value 'legacy-backup-must-survive-service-migration' -Encoding UTF8
  Stop-OmniKesServer
  Install-OmniKes
  $backupDir = Join-Path $programDataRoot 'backups'
  $migratedLegacyBackup = Join-Path $backupDir 'legacy-backup-preservation-probe.txt'
  Assert (Test-Path -LiteralPath $migratedLegacyBackup) 'Service migration did not copy the pre-existing local backup into ProgramData.'
  Assert ((Get-Content -LiteralPath $migratedLegacyBackup -Raw).Trim() -eq 'legacy-backup-must-survive-service-migration') 'Migrated local backup content changed.'
  Assert (Test-Path -LiteralPath $legacyBackupFile) 'Service migration deleted the original local backup instead of preserving it.'
  $preMigrationBackups = @(Get-ChildItem -LiteralPath $backupDir -Filter 'omnikes-pre-migration-*.dump' -File -ErrorAction SilentlyContinue)
  Assert ($preMigrationBackups.Count -ge 1) 'In-place Windows upgrade did not create a pre-migration PostgreSQL backup.'
  $latestBackup = $preMigrationBackups | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
  Assert ($latestBackup.Length -gt 0) 'Pre-migration PostgreSQL backup is empty.'
  $pgRestore = Join-Path $installDir 'runtime\postgresql\bin\pg_restore.exe'
  Assert (Test-Path -LiteralPath $pgRestore) 'pg_restore.exe is missing from the Windows runtime.'
  $backupListing = & $pgRestore --list $latestBackup.FullName 2>&1
  $restoreExitCode = $LASTEXITCODE
  Assert ($restoreExitCode -eq 0) "Pre-migration PostgreSQL backup is unreadable (pg_restore exit $restoreExitCode)."
  Assert (@($backupListing | Where-Object { $_ -match '^\s*\d+;' }).Count -gt 0) 'Pre-migration PostgreSQL archive contains no readable TOC entries.'
  Write-Host 'PRE-MIGRATION BACKUP + PG_RESTORE VERIFICATION: PASS'
  Assert (Test-Path -LiteralPath $licenseLog) "The license acceptance log is missing after the in-place upgrade: $licenseLog"
  $licenseRecordAfterUpgrade = Get-Content -LiteralPath $licenseLog -Raw
  $acceptanceCount = ([regex]::Matches($licenseRecordAfterUpgrade, 'ContractVersion=1\.0')).Count
  Assert ($acceptanceCount -eq 2) "Expected the in-place upgrade to append a second license acceptance record, found $acceptanceCount."
  $probe = Invoke-Psql "SELECT probe_value FROM installer_upgrade_probe WHERE probe_key = 'preservation';"
  Assert ($probe -eq 'must-survive-upgrade') 'In-place upgrade did not preserve the PostgreSQL database.'
  $storeAfterUpgrade = Invoke-Psql $storePersistedSql
  Assert ([int]$storeAfterUpgrade -eq 1) 'In-place upgrade did not preserve the first organization and store.'
  # Verify the upgraded package has restarted its dedicated application service.
  if ((Get-Service -Name 'OmniKesApplication').Status -ne 'Running') { Start-Service -Name 'OmniKesApplication' -ErrorAction Stop }
  $upgradeHealthReady = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    try {
      $upgradeHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
      if ($upgradeHealth.StatusCode -eq 200) { $upgradeHealthReady = $true; break }
    } catch {}
    Start-Sleep -Seconds 1
  }
  Assert $upgradeHealthReady 'OmniKes did not become healthy after the in-place upgrade.'
  Write-Host 'IN-PLACE UPGRADE + DATABASE AND APPLICATION HEALTH: PASS'
  Stop-OmniKesServer

  # Exercise the actual Start Menu/Desktop executable after the application server
  # has been stopped. This reproduces the user's click-to-restart journey.
  $nativeLauncher = Join-Path $installDir 'installer\omnikes.exe'
  Assert (Test-Path -LiteralPath $nativeLauncher) 'Native omnikes.exe launcher is missing.'
  $nativeLauncherProcess = Start-Process -FilePath $nativeLauncher -WorkingDirectory $installDir -PassThru
  $nativeLaunchReady = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    try {
      $nativeHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
      $nativeHealthBody = $nativeHealth.Content | ConvertFrom-Json
      if ($nativeHealth.StatusCode -eq 200 -and $nativeHealthBody.application -eq 'OmniKes') {
        $nativeLaunchReady = $true
        break
      }
    } catch {}
    Start-Sleep -Seconds 1
  }
  Assert $nativeLaunchReady 'Clicking the native omnikes.exe did not restart the stopped OmniKes server.'
  $nativeLauncherProcess.Refresh()
  Assert (-not $nativeLauncherProcess.HasExited) 'Native OmniKes launcher exited unexpectedly after startup.'
  Write-Host 'NATIVE LAUNCHER CLICK-TO-RESTART AFTER SERVER STOP: PASS'
  Stop-OmniKesServer
  if (-not $nativeLauncherProcess.HasExited) {
    Stop-Process -Id $nativeLauncherProcess.Id -Force -ErrorAction SilentlyContinue
  }

  # Keep a separate Node process running to simulate Clarodaro. The OmniKes
  # uninstaller must leave applications outside its own installation directory
  # untouched, even when they also use Node.js.
  $clarodaroRoot = Join-Path $env:RUNNER_TEMP 'Clarodaro-Uninstall-Isolation'
  New-Item -ItemType Directory -Path $clarodaroRoot -Force | Out-Null
  $clarodaroServer = Join-Path $clarodaroRoot 'server.js'
  Set-Content -LiteralPath $clarodaroServer -Value 'setInterval(() => {}, 1000);' -Encoding UTF8
  $externalNode = (Get-Command node.exe -ErrorAction Stop).Source
  $clarodaroProcess = Start-Process -FilePath $externalNode -ArgumentList @("`"$clarodaroServer`"") -PassThru
  Start-Sleep -Seconds 2
  $clarodaroProcess.Refresh()
  Assert (-not $clarodaroProcess.HasExited) 'Clarodaro isolation process did not start.'

  $uninstaller = Join-Path $installDir 'unins000.exe'
  Assert (Test-Path $uninstaller) 'Inno Setup uninstaller is missing.'
  $innoUninstallLog = Join-Path $env:RUNNER_TEMP 'omnikes-uninstall-normal-inno.log'
  Remove-Item -LiteralPath $innoUninstallLog -Force -ErrorAction SilentlyContinue
  $uninstallProcess = Start-Process -FilePath $uninstaller -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=$innoUninstallLog") -Wait -PassThru
  Write-Host "Normal uninstaller exit code: $($uninstallProcess.ExitCode)"
  Assert ($uninstallProcess.ExitCode -eq 0) "OmniKes uninstaller failed with exit code $($uninstallProcess.ExitCode)."
  Start-Sleep -Seconds 2
  Assert (-not (Test-Path $installDir)) "Program Files installation directory remains after uninstall: $installDir"
  Assert (Test-Path (Join-Path $databaseDir 'PG_VERSION')) 'Uninstall unexpectedly removed PostgreSQL user data.'
  Assert (Test-Path $passwordFile) 'Uninstall unexpectedly removed the PostgreSQL credential.'
  $service = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction SilentlyContinue
  Assert (-not $service) 'PostgreSQL Windows service registration remains after uninstall.'
  $clarodaroProcess.Refresh()
  Assert (-not $clarodaroProcess.HasExited) 'OmniKes uninstaller terminated an unrelated Clarodaro-like Node process.'
  Write-Host 'UNINSTALL WITH CLARODARO-LIKE PROCESS RUNNING: PASS'
  Write-Host 'CLARODARO PROCESS ISOLATION: PASS'
  Write-Host 'UNINSTALL PROGRAM FILES + PRESERVE PROGRAMDATA: PASS'

  # Reinstall using the retained data, then explicitly request a full data purge.
  Install-OmniKes
  $purgeUninstaller = Join-Path $installDir 'unins000.exe'
  $purgeInnoLog = Join-Path $env:RUNNER_TEMP 'omnikes-uninstall-purge-inno.log'
  Remove-Item -LiteralPath $purgeInnoLog -Force -ErrorAction SilentlyContinue
  $purgeProcess = Start-Process -FilePath $purgeUninstaller -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/PURGEDATA=yes', "/LOG=$purgeInnoLog") -Wait -PassThru
  Write-Host "Explicit-purge uninstaller exit code: $($purgeProcess.ExitCode)"
  Assert ($purgeProcess.ExitCode -eq 0) "OmniKes full-data uninstaller failed with exit code $($purgeProcess.ExitCode)."
  Assert (-not (Test-Path $installDir)) "Program Files installation directory remains after full-data uninstall: $installDir"
  Assert (-not (Test-Path $programDataRoot)) "OmniKes ProgramData remains after explicit full-data uninstall: $programDataRoot"
  $clarodaroProcess.Refresh()
  Assert (-not $clarodaroProcess.HasExited) 'Full-data OmniKes uninstall terminated an unrelated Clarodaro-like Node process.'
  Write-Host 'EXPLICIT FULL DATA PURGE: PASS'
  Write-Host 'WINDOWS INSTALLER LIFECYCLE: PASS'
} catch {
  $_ | Out-String | Add-Content -LiteralPath $logFile
  foreach ($diagnosticPath in @(
    (Join-Path $programDataRoot 'logs\ensure-application-service.log'),
    (Join-Path $programDataRoot 'logs\application-service-lifecycle.log')
  )) {
    if (Test-Path -LiteralPath $diagnosticPath) {
      Add-Content -LiteralPath $logFile -Value ("=== DIAGNOSTIC: " + $diagnosticPath)
      Get-Content -LiteralPath $diagnosticPath -Tail 250 | Add-Content -LiteralPath $logFile
    }
  }
  $scExe = Join-Path $env:WINDIR 'System32\sc.exe'
  $scDiagnostics = @(
    @{ Name = 'qc'; Arguments = @('qc', 'OmniKesApplication') },
    @{ Name = 'queryex'; Arguments = @('queryex', 'OmniKesApplication') },
    @{ Name = 'sdshow'; Arguments = @('sdshow', 'OmniKesApplication') }
  )
  foreach ($scDiagnostic in $scDiagnostics) {
    Add-Content -LiteralPath $logFile -Value ("=== sc.exe " + $scDiagnostic.Name + " OmniKesApplication")
    & $scExe @($scDiagnostic.Arguments) 2>&1 | Add-Content -LiteralPath $logFile
    Add-Content -LiteralPath $logFile -Value ("sc.exe exit code: " + $LASTEXITCODE)
  }
  throw
} finally {
  if ($clarodaroProcess -and -not $clarodaroProcess.HasExited) {
    Stop-Process -Id $clarodaroProcess.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
}
  $hasInstalledLicenseKey = $applicationEnvText -match '(?m)^OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI="[^"]+"
  Assert (Test-Path -LiteralPath $licenseLog) "The installer did not persist the license acceptance record at expected path: $licenseLog."
  $licenseRecord = Get-Content -LiteralPath $licenseLog -Raw
  Assert ($licenseRecord.Contains('ContractVersion=1.0')) 'The license acceptance record has no contract version.'
  Assert ($licenseRecord.Contains('Editor=Kodyra Technologies')) 'The license acceptance record has the wrong editor.'
  Assert ($licenseRecord.Contains('AcceptedAtLocal=')) 'The license acceptance record has no acceptance timestamp.'
  Assert ($licenseRecord.Contains('AcceptanceMethod=ExplicitSilentCommandLine')) 'The silent installation did not record its explicit acceptance method.'
  $appPort = (Get-Content -LiteralPath $appPortFile -Raw).Trim()
  Assert ($appPort -match '^\d{4,5}$' -and [int]$appPort -ge 3001 -and [int]$appPort -le 3099) "Persisted application port is invalid: $appPort"
  $script:baseUrl = "http://127.0.0.1:$appPort"
}

function Stop-OmniKesServer {
  $service = Get-Service -Name 'OmniKesApplication' -ErrorAction SilentlyContinue
  if ($service) {
    if ($service.Status -ne 'Stopped') {
      Stop-Service -Name 'OmniKesApplication' -Force -ErrorAction Stop
      $service = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      $service.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(45))
    }
    $service.Close()
  }
  Start-Sleep -Seconds 2
}

function Write-ApplicationServiceDiagnostics([string]$Reason) {
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add("=== APPLICATION SERVICE FAILURE DIAGNOSTICS: $Reason ===")
  $service = Get-CimInstance Win32_Service -Filter "Name='OmniKesApplication'" -ErrorAction SilentlyContinue
  if ($service) {
    $lines.Add(("Win32_Service: State={0}; StartMode={1}; StartName={2}; ExitCode={3}; ServiceSpecificExitCode={4}; ProcessId={5}; PathName={6}" -f $service.State, $service.StartMode, $service.StartName, $service.ExitCode, $service.ServiceSpecificExitCode, $service.ProcessId, $service.PathName))
  } else {
    $lines.Add('Win32_Service: NOT FOUND')
  }
  foreach ($command in @('queryex', 'qc')) {
    $output = & (Join-Path $env:WINDIR 'System32\sc.exe') $command OmniKesApplication 2>&1
    $code = $LASTEXITCODE
    $lines.Add("sc.exe $command exit=$code")
    foreach ($line in @($output)) { $lines.Add([string]$line) }
  }
  $serviceLog = Join-Path $programDataRoot 'logs\application-service.log'
  if (Test-Path -LiteralPath $serviceLog) {
    $lines.Add("--- $serviceLog ---")
    foreach ($line in @(Get-Content -LiteralPath $serviceLog -Tail 120 -ErrorAction SilentlyContinue)) { $lines.Add([string]$line) }
  } else {
    $lines.Add("Application service log not found: $serviceLog")
  }
  $since = (Get-Date).AddMinutes(-15)
  foreach ($logName in @('System', 'Application')) {
    try {
      $events = Get-WinEvent -FilterHashtable @{ LogName = $logName; StartTime = $since } -MaxEvents 100 -ErrorAction Stop |
        Where-Object {
          $_.ProviderName -match 'Service Control Manager|\.NET Runtime|Application Error|Windows Error Reporting' -or
          $_.Message -match 'OmniKesApplication|OmniKesService'
        } | Select-Object -First 30
      foreach ($event in $events) {
        $lines.Add(("EVENT Log={0}; Provider={1}; Id={2}; Level={3}; Time={4}; Message={5}" -f $logName, $event.ProviderName, $event.Id, $event.LevelDisplayName, $event.TimeCreated.ToString('o'), $event.Message))
      }
    } catch {
      $lines.Add("Could not read $logName event log: $($_.Exception.Message)")
    }
  }
  $lines.Add('=== END APPLICATION SERVICE FAILURE DIAGNOSTICS ===')
  foreach ($line in $lines) { Write-Host $line }
  Add-Content -LiteralPath $logFile -Value $lines -Encoding UTF8
}

function Invoke-Psql([string]$Sql) {
  $port = (Get-Content -LiteralPath $portFile -Raw).Trim()
  $password = (Get-Content -LiteralPath $passwordFile -Raw).Trim()
  $psql = Join-Path $installDir 'runtime\postgresql\bin\psql.exe'
  $sqlFile = Join-Path $env:RUNNER_TEMP ("omnikes-psql-" + [guid]::NewGuid().ToString('N') + '.sql')
  $env:PGPASSWORD = $password
  try {
    # Do not pass SQL through a native -c argument: Windows PowerShell 5.1
    # can strip embedded identifier quotes before psql receives the command.
    # A UTF-8 file preserves quoted PostgreSQL identifiers exactly.
    [System.IO.File]::WriteAllText($sqlFile, $Sql, [System.Text.UTF8Encoding]::new($false))
    $output = & $psql -X -qAt -h 127.0.0.1 -p $port -U omnikes -d omnikes -v ON_ERROR_STOP=1 -f $sqlFile 2>&1
    $exitCode = $LASTEXITCODE
    Assert ($exitCode -eq 0) "PostgreSQL probe failed (exit $exitCode): $output"
    return ($output | Out-String).Trim()
  } finally {
    Remove-Item -LiteralPath $sqlFile -Force -ErrorAction SilentlyContinue
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
  }
}

try {
  Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue
  $rejectedArguments = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/DIR=$installDir")
  $rejectedProcess = Start-Process -FilePath $SetupExe -ArgumentList $rejectedArguments -Wait -PassThru
  Assert ($rejectedProcess.ExitCode -ne 0) 'Silent installation without explicit license acceptance was not rejected.'
  Assert (-not (Test-Path $installDir)) 'Silent installation without acceptance created the installation directory.'
  Install-OmniKes
  # Validate the installer-applied DACL before testing service recovery.
  $initialDescriptor = (& (Join-Path $env:WINDIR 'System32\sc.exe') sdshow OmniKesApplication 2>&1 | Out-String).Trim()
  Assert ($LASTEXITCODE -eq 0) "Could not read initial OmniKesApplication DACL: $initialDescriptor"
  $initialMatch = [regex]::Match($initialDescriptor, 'D:.*?(?=S:|$)', [System.Text.RegularExpressions.RegexOptions]::Singleline)
  Assert $initialMatch.Success "SCM returned no initial OmniKesApplication DACL: $initialDescriptor"
  $expectedInitialDacl = 'D:(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)(A;;LCRPLO;;;BU)'
  Assert ($initialMatch.Value.Trim() -ceq $expectedInitialDacl) "Installer did not apply the expected OmniKesApplication DACL. Expected: $expectedInitialDacl Actual: $($initialMatch.Value.Trim())"

  # Verify a non-administrator can recover a stopped PostgreSQL service.
  # The installer must grant only SERVICE_START to BUILTIN\Users.
  $qaUserName = 'OmniKesStandardQA'
  $qaPassword = ConvertTo-SecureString 'OmniKes-Standard-QA-2026!x' -AsPlainText -Force
  $qaCredential = New-Object System.Management.Automation.PSCredential(($env:COMPUTERNAME + '\' + $qaUserName), $qaPassword)
  try {
    if (Get-LocalUser -Name $qaUserName -ErrorAction SilentlyContinue) {
      Remove-LocalUser -Name $qaUserName
    }
    New-LocalUser -Name $qaUserName -Password $qaPassword -PasswordNeverExpires -UserMayNotChangePassword | Out-Null
    $scExe = Join-Path $env:WINDIR 'System32\sc.exe'
    # OmniKesApplication declares OmniKesPostgreSQL as a service dependency.
    # Stop the dependent application first; sc.exe stop does not implicitly
    # stop dependents and otherwise returns ERROR_DEPENDENT_SERVICES_RUNNING.
    $dependentApp = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
    if ($dependentApp.Status -ne 'Stopped') {
      Stop-Service -Name 'OmniKesApplication' -Force -ErrorAction Stop
      $dependentApp = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      $dependentApp.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(45))
    }
    # Make this a deterministic manual-start test. An automatic-start service can
    # be brought back by another boot/start trigger between the stop assertion
    # and the standard-user StartService call. Preserve and restore its original
    # startup mode in the finally block below.
    $postgresServiceConfig = Get-CimInstance Win32_Service -Filter "Name='OmniKesPostgreSQL'" -ErrorAction Stop
    $script:postgresOriginalStartMode = [string]$postgresServiceConfig.StartMode
    $postgresDemandOutput = & $scExe config OmniKesPostgreSQL 'start=' 'demand' 2>&1
    $postgresDemandExitCode = $LASTEXITCODE
    Assert ($postgresDemandExitCode -eq 0) "Could not place PostgreSQL in temporary manual-start mode (sc.exe exit $postgresDemandExitCode): $($postgresDemandOutput | Out-String)"
    # OmniKesApplication declares OmniKesPostgreSQL as a dependency. Keep the
    # dependent application stopped while establishing the stopped DB state.
    $stopServiceOutput = & $scExe stop OmniKesPostgreSQL 2>&1
    $stopServiceExitCode = $LASTEXITCODE
    Assert ($stopServiceExitCode -eq 0) ("Administrator could not stop PostgreSQL for the standard-user service-start test (sc.exe exit $stopServiceExitCode). SCM output: $($stopServiceOutput | Out-String)")
    $serviceStopped = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
      $serviceState = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction Stop
      if ($serviceState.Status -eq 'Stopped') { $serviceStopped = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $serviceStopped 'PostgreSQL service did not reach Stopped before the standard-user start test.'
    # Re-read immediately before impersonation so a race is reported as a
    # state-stabilization failure, never misreported as a permissions failure.
    $serviceState = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction Stop
    Assert ($serviceState.Status -eq 'Stopped') "PostgreSQL was not stopped immediately before the standard-user start test (state: $($serviceState.Status))."
    $standardStart = Start-Process -FilePath $scExe -ArgumentList @('start', 'OmniKesPostgreSQL') -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    if ($standardStart.ExitCode -ne 0) {
      $serviceAfterStartAttempt = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction Stop
      if ($standardStart.ExitCode -eq 1056 -and $serviceAfterStartAttempt.Status -eq 'Running') {
        throw 'PostgreSQL started between the final Stopped-state check and the standard-user StartService request (SCM error 1056). This is a service-state race; the standard-user permission probe is inconclusive.'
      }
      throw "A standard Windows user could not start OmniKesPostgreSQL from the confirmed Stopped state (sc.exe exit $($standardStart.ExitCode), resulting state $($serviceAfterStartAttempt.Status))."
    }
    $pgPortForStandardUser = (Get-Content -LiteralPath $portFile -Raw).Trim()
    $pgReadyForStandardUser = Join-Path $installDir 'runtime\postgresql\bin\pg_isready.exe'
    $pgStartedForStandardUser = $false
    for ($attempt = 0; $attempt -lt 45; $attempt++) {
      & $pgReadyForStandardUser -h 127.0.0.1 -p $pgPortForStandardUser -t 2 *> $null
      if ($LASTEXITCODE -eq 0) { $pgStartedForStandardUser = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $pgStartedForStandardUser 'PostgreSQL did not become ready after a standard user started its Windows service.'
    Write-Host 'STANDARD WINDOWS USER CAN START POSTGRESQL SERVICE: PASS'

    # Standard users may control service start/stop but must not read secrets.
    $identityFile = Join-Path $programDataRoot 'license\installation-identity.dpapi'
    $applicationEnv = Join-Path $installDir 'app\.env'
    foreach ($protectedFile in @($identityFile, $applicationEnv)) {
      $probeCommand = "try { [System.IO.File]::ReadAllBytes('$protectedFile') | Out-Null; exit 0 } catch { exit 1 }"
      $readProbe = Start-Process -FilePath (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList @('-NoProfile', '-Command', $probeCommand) -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
      Assert ($readProbe.ExitCode -ne 0) "A standard Windows user could read protected OmniKes file: $protectedFile"
    }
    Write-Host 'STANDARD WINDOWS USER CANNOT READ LICENSE IDENTITY OR DATABASE CREDENTIALS: PASS'

    # PostgreSQL restart can stop its dependent application service. Recover it
    # and prove the health endpoint is live before issuing any stop request.
    $adminIdentity = (& whoami.exe 2>&1 | Out-String).Trim()
    $appServiceState = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
    if ($appServiceState.Status -ne 'Running') {
      try {
        Start-Service -Name 'OmniKesApplication' -ErrorAction Stop
      } catch {
        $startError = $_
        Write-ApplicationServiceDiagnostics ("Start-Service after PostgreSQL standard-user restart failed: " + $startError.Exception.ToString())
        throw ("Could not recover OmniKesApplication after PostgreSQL restart. " + $startError.Exception.ToString())
      }
    }
    $appRecovered = $false
    for ($attempt = 0; $attempt -lt 90; $attempt++) {
      $appServiceState = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      try {
        $appHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
        if ($appServiceState.Status -eq 'Running' -and $appHealth.StatusCode -eq 200) {
          $appRecovered = $true
          break
        }
      } catch {}
      Start-Sleep -Seconds 1
    }
    Assert $appRecovered 'OmniKesApplication did not recover after PostgreSQL restart; refusing to stop a non-running service.'

    # Verify the effective descriptor returned by SCM, not just the intended
    # installer command. Standard users must not receive stop/change rights.
    $serviceSecurityDescriptor = (& $scExe sdshow OmniKesApplication 2>&1 | Out-String).Trim()
    Assert ($LASTEXITCODE -eq 0) "Could not read OmniKesApplication service DACL: $serviceSecurityDescriptor"
    $daclMatch = [regex]::Match($serviceSecurityDescriptor, 'D:.*?(?=S:|$)', [System.Text.RegularExpressions.RegexOptions]::Singleline)
    Assert $daclMatch.Success "SCM returned no readable DACL for OmniKesApplication: $serviceSecurityDescriptor"
    $actualDacl = $daclMatch.Value
    Assert ($actualDacl.Contains('(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)')) "Administrators lack full service rights. Actual DACL: $actualDacl"
    Assert ($actualDacl.Contains('(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)')) "LocalSystem lacks full service rights. Actual DACL: $actualDacl"
    Assert ($actualDacl.Contains('(A;;LCRPLO;;;BU)')) "BUILTIN\\Users do not have the expected query/start/interrogate rights. Actual DACL: $actualDacl"
    Assert ($actualDacl -eq 'D:(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)(A;;LCRPLO;;;BU)') "OmniKesApplication DACL contains unexpected or excessive ACEs. Actual DACL: $actualDacl"
    Write-Host "OMNIKES APPLICATION SERVICE DACL VERIFIED: $actualDacl"

    # This stop is now meaningful: SCM and the health endpoint both confirmed
    # that OmniKesApplication is running.
    $stopAppOutput = & $scExe stop OmniKesApplication 2>&1
    $stopAppExitCode = $LASTEXITCODE
    Assert ($stopAppExitCode -eq 0) ("Administrator '$adminIdentity' could not stop running OmniKesApplication (sc.exe exit $stopAppExitCode). SCM output: $($stopAppOutput | Out-String). Service DACL: $serviceSecurityDescriptor")
    $appServiceStopped = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
      $appServiceState = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      if ($appServiceState.Status -eq 'Stopped') { $appServiceStopped = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $appServiceStopped 'OmniKesApplication did not stop before the standard-user start test.'
    $standardAppStart = Start-Process -FilePath $scExe -ArgumentList @('start', 'OmniKesApplication') -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    Assert ($standardAppStart.ExitCode -eq 0) "A standard Windows user could not start OmniKesApplication (sc.exe exit $($standardAppStart.ExitCode))."
    $appHealthReady = $false
    for ($attempt = 0; $attempt -lt 90; $attempt++) {
      try {
        $appHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
        if ($appHealth.StatusCode -eq 200) { $appHealthReady = $true; break }
      } catch {}
      Start-Sleep -Seconds 1
    }
    Assert $appHealthReady 'OmniKes application service did not become healthy after a standard user started it.'
    $standardAppStop = Start-Process -FilePath $scExe -ArgumentList @('stop', 'OmniKesApplication') -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    Assert ($standardAppStop.ExitCode -ne 0) 'A standard Windows user unexpectedly has permission to stop the OmniKes application service.'
    $clockStateFile = Join-Path $programDataRoot 'license-state\clock-checkpoint.json'
    $clockStateReady = $false
    for ($attempt = 0; $attempt -lt 15; $attempt++) {
      if (Test-Path -LiteralPath $clockStateFile) { $clockStateReady = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $clockStateReady 'The Windows service did not create its protected license clock checkpoint.'
    $clockReadProbeCommand = "try { [System.IO.File]::ReadAllBytes('$clockStateFile') | Out-Null; exit 0 } catch { exit 1 }"
    $clockReadProbe = Start-Process -FilePath (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList @('-NoProfile', '-Command', $clockReadProbeCommand) -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    Assert ($clockReadProbe.ExitCode -ne 0) 'A standard Windows user could read the protected license clock checkpoint.'
    Write-Host 'STANDARD WINDOWS USER CAN START BUT CANNOT STOP SERVICE OR READ LICENSE CLOCK STATE: PASS'
  } finally {
    # Restore the installer-configured startup mode even when the permission
    # assertion fails, so this test never leaves the runner service reconfigured.
    if ($script:postgresOriginalStartMode) {
      $restoreStartType = switch ($script:postgresOriginalStartMode) {
        'Auto' { 'auto' }
        'Manual' { 'demand' }
        'Disabled' { 'disabled' }
        default { $null }
      }
      if ($restoreStartType) {
        $restoreOutput = & $scExe config OmniKesPostgreSQL 'start=' $restoreStartType 2>&1
        $restoreExitCode = $LASTEXITCODE
        Assert ($restoreExitCode -eq 0) "Could not restore PostgreSQL startup mode '$($script:postgresOriginalStartMode)' (sc.exe exit $restoreExitCode): $($restoreOutput | Out-String)"
      }
      Remove-Variable -Name postgresOriginalStartMode -Scope Script -ErrorAction SilentlyContinue
    }
    if (Get-LocalUser -Name $qaUserName -ErrorAction SilentlyContinue) {
      Remove-LocalUser -Name $qaUserName
    }
  }

  $initialBackups = @(Get-ChildItem -LiteralPath (Join-Path $programDataRoot 'backups') -Filter 'omnikes-pre-migration-*.dump' -File -ErrorAction SilentlyContinue)
  Assert ($initialBackups.Count -eq 0) 'A fresh Windows installation created an unnecessary pre-migration backup.'

  # The installer provisions and starts the application under its dedicated service account.
  if ((Get-Service -Name 'OmniKesApplication').Status -ne 'Running') { Start-Service -Name 'OmniKesApplication' -ErrorAction Stop }
  $healthReady = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    try {
      $health = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
      if ($health.StatusCode -eq 200) { $healthReady = $true; break }
    } catch {}
    Start-Sleep -Seconds 1
  }

  if (-not $healthReady) {
    Write-Host '=== OmniKes launcher diagnostics ==='
    $launcherLogDir = Join-Path $env:LOCALAPPDATA 'OmniKes\logs'
    if (Test-Path $launcherLogDir) {
      Get-ChildItem $launcherLogDir -Filter 'launcher-*.log' -File |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 2 |
        ForEach-Object {
          Write-Host "--- $($_.FullName) ---"
          Get-Content -LiteralPath $_.FullName -Tail 160
        }
    } else {
      Write-Host "Launcher log directory not found: $launcherLogDir"
    }

    $runtimeLog = Join-Path $programDataRoot 'logs\runtime-install.log'
    if (Test-Path $runtimeLog) {
      Write-Host "--- $runtimeLog ---"
      Get-Content -LiteralPath $runtimeLog -Tail 160
    }

    Write-Host '--- PostgreSQL service ---'
    sc.exe queryex OmniKesPostgreSQL 2>&1
    Write-Host '--- PostgreSQL port configuration ---'
    if (Test-Path $portFile) {
      $diagnosticPort = (Get-Content -LiteralPath $portFile -Raw).Trim()
      Write-Host "Configured port: $diagnosticPort"
      & (Join-Path $installDir 'runtime\postgresql\bin\pg_isready.exe') -h 127.0.0.1 -p $diagnosticPort -t 3 2>&1
    } else {
      Write-Host 'PostgreSQL port file is missing.'
    }

    Write-Host '--- Relevant processes ---'
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^(node|postgres|omnikes)\.exe$' } |
      Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine |
      Format-List

    Write-Host '--- Application port listeners ---'
    if (Test-Path $appPortFile) {
      $diagnosticAppPort = (Get-Content -LiteralPath $appPortFile -Raw).Trim()
      Write-Host "Configured application port: $diagnosticAppPort"
      netstat.exe -ano -p tcp | Select-String ":$diagnosticAppPort"
    }
    Write-Host '=== End OmniKes launcher diagnostics ==='
  }

  Assert $healthReady 'Packaged OmniKes server did not become healthy.'

  # Reproduce the first-install user journey: create the admin, then create the first store.
  $session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
  $registration = @{
    organizationName = 'OmniKes Windows Installer QA'
    name = 'Installer QA Admin'
    email = 'installer-qa@omnikes.local'
    password = 'OmniKes-QA-Password-2026!'
    confirmPassword = 'OmniKes-QA-Password-2026!'
  } | ConvertTo-Json
  # Use .NET HttpClient for this POST instead of Windows PowerShell 5.1
  # Invoke-WebRequest, which can throw an internal NullReferenceException on
  # otherwise valid responses when handling cookies on hosted Windows runners.
  Add-Type -AssemblyName System.Net.Http
  $httpClient = New-Object System.Net.Http.HttpClient
  try {
    $request = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, "$baseUrl/api/auth/register")
    $request.Headers.TryAddWithoutValidation('Origin', $baseUrl) | Out-Null
    $request.Content = New-Object System.Net.Http.StringContent($registration, [System.Text.Encoding]::UTF8, 'application/json')
    $registerHttpResponse = $httpClient.SendAsync($request).GetAwaiter().GetResult()
    $registerContent = $registerHttpResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    Assert ([int]$registerHttpResponse.StatusCode -eq 200 -or [int]$registerHttpResponse.StatusCode -eq 201) "First administrator registration returned HTTP $([int]$registerHttpResponse.StatusCode): $registerContent"
    $registerResponse = $registerContent | ConvertFrom-Json
    Assert (-not [string]::IsNullOrWhiteSpace([string]$registerResponse.user.organizationId)) 'First administrator registration did not return an organization.'
    # The production cookie is Secure; pass its token explicitly because the CI smoke test uses local HTTP.
    $cookieHeader = ''
    if ($registerHttpResponse.Headers.Contains('Set-Cookie')) {
      $cookieHeader = [string]::Join('; ', $registerHttpResponse.Headers.GetValues('Set-Cookie'))
    }
    $tokenMatch = [regex]::Match($cookieHeader, 'auth_token=([^;]+)')
    Assert ($tokenMatch.Success) "Registration did not issue an auth_token cookie. Response headers: $($registerHttpResponse.Headers)"
  } finally {
    if ($request) { $request.Dispose() }
    $httpClient.Dispose()
  }
  # Use the bearer-token path supported by getSessionToken. This avoids
  # Windows PowerShell 5.1's inconsistent handling of manually supplied Cookie
  # headers while still exercising the production session validation.
  $authToken = $tokenMatch.Groups[1].Value
  $apiClient = New-Object System.Net.Http.HttpClient
  $apiClient.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $authToken)
  $apiClient.DefaultRequestHeaders.TryAddWithoutValidation('Origin', $baseUrl) | Out-Null

  $roleHttpResponse = $apiClient.GetAsync("$baseUrl/api/admin/roles").GetAwaiter().GetResult()
  $roleContent = $roleHttpResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
  Assert ([int]$roleHttpResponse.StatusCode -eq 200) "Admin roles API returned HTTP $([int]$roleHttpResponse.StatusCode): $roleContent"
  $roleResponse = $roleContent | ConvertFrom-Json
  $expectedRoleNames = @('ADMIN', 'MANAGER', 'SUPERVISOR', 'CASHIER', 'SALES_ASSOCIATE', 'INVENTORY_MANAGER', 'WAREHOUSE_CLERK', 'PURCHASING_MANAGER', 'ACCOUNTANT', 'SALES_MANAGER', 'CUSTOMER_SERVICE', 'STORE_MANAGER', 'SELLER', 'AUDITOR')
  $actualRoleNames = @($roleResponse.roles | ForEach-Object { $_.name })
  foreach ($roleName in $expectedRoleNames) { Assert ($actualRoleNames -contains $roleName) "Standard role '$roleName' is missing after first registration." }
  Assert ($actualRoleNames.Count -ge $expectedRoleNames.Count) "Expected at least $($expectedRoleNames.Count) standard roles, found $($actualRoleNames.Count)."
  Write-Host 'FIRST ORGANIZATION STANDARD RBAC ROLES: PASS'

  $storePayload = @{
    name = 'Magasin QA'
    code = 'QA-FIRST-STORE'
    address = ''
    city = ''
    country = ''
    phone = ''
    # email intentionally omitted: it is optional.
  } | ConvertTo-Json
  $storeRequest = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, "$baseUrl/api/stores")
  $storeRequest.Content = New-Object System.Net.Http.StringContent($storePayload, [System.Text.Encoding]::UTF8, 'application/json')
  try {
    $storeHttpResponse = $apiClient.SendAsync($storeRequest).GetAwaiter().GetResult()
    $storeContent = $storeHttpResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    Assert ([int]$storeHttpResponse.StatusCode -eq 200 -or [int]$storeHttpResponse.StatusCode -eq 201) "First store API returned HTTP $([int]$storeHttpResponse.StatusCode): $storeContent"
    $storeResponse = $storeContent | ConvertFrom-Json
  } finally {
    $storeRequest.Dispose()
    $apiClient.Dispose()
  }
  Assert ($null -ne $storeResponse.store) "First store API response did not contain a store object: $storeContent"
  $storeId = [string]$storeResponse.store.id
  $organizationId = [string]$registerResponse.user.organizationId
  Assert (-not [string]::IsNullOrWhiteSpace($storeId)) 'First store API did not return a persisted store ID.'
  Assert ($storeResponse.store.code -eq 'QA-FIRST-STORE') 'First store response contains an unexpected store code.'
  # Confirm the API result is durable in PostgreSQL and belongs to the new organization.
  $escapedStoreId = $storeId.Replace("'", "''")
  $escapedOrganizationId = $organizationId.Replace("'", "''")
  # Diagnose schema drift before checking the quoted camelCase identifier.
  $organizationColumn = Invoke-Psql "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'stores' AND column_name = 'organizationId';"
  Assert ([int]$organizationColumn -eq 1) 'The stores.organizationId column is missing from the installed database schema.'
  $storePersistedSql = 'SELECT COUNT(*) FROM stores WHERE id = ''' + $escapedStoreId + ''' AND code = ''QA-FIRST-STORE'' AND "organizationId" = ''' + $escapedOrganizationId + ''';'
  $storePersisted = Invoke-Psql $storePersistedSql
  Assert ([int]$storePersisted -eq 1) 'First store API returned a store that was not persisted for the newly created organization.'
  Write-Host 'FIRST ADMIN + FIRST STORE API + DATABASE PERSISTENCE: PASS'

  # Put durable markers in PostgreSQL and in the legacy backup folder, then
  # verify the service migration copies backups without deleting the originals.
  [void](Invoke-Psql "CREATE TABLE IF NOT EXISTS installer_upgrade_probe (probe_key text PRIMARY KEY, probe_value text NOT NULL); INSERT INTO installer_upgrade_probe VALUES ('preservation', 'must-survive-upgrade') ON CONFLICT (probe_key) DO UPDATE SET probe_value = EXCLUDED.probe_value;")
  $legacyBackupDir = Join-Path $installDir 'app\.omnikes\backups'
  New-Item -ItemType Directory -Path $legacyBackupDir -Force | Out-Null
  $legacyBackupFile = Join-Path $legacyBackupDir 'legacy-backup-preservation-probe.txt'
  Set-Content -LiteralPath $legacyBackupFile -Value 'legacy-backup-must-survive-service-migration' -Encoding UTF8
  Stop-OmniKesServer
  Install-OmniKes
  $backupDir = Join-Path $programDataRoot 'backups'
  $migratedLegacyBackup = Join-Path $backupDir 'legacy-backup-preservation-probe.txt'
  Assert (Test-Path -LiteralPath $migratedLegacyBackup) 'Service migration did not copy the pre-existing local backup into ProgramData.'
  Assert ((Get-Content -LiteralPath $migratedLegacyBackup -Raw).Trim() -eq 'legacy-backup-must-survive-service-migration') 'Migrated local backup content changed.'
  Assert (Test-Path -LiteralPath $legacyBackupFile) 'Service migration deleted the original local backup instead of preserving it.'
  $preMigrationBackups = @(Get-ChildItem -LiteralPath $backupDir -Filter 'omnikes-pre-migration-*.dump' -File -ErrorAction SilentlyContinue)
  Assert ($preMigrationBackups.Count -ge 1) 'In-place Windows upgrade did not create a pre-migration PostgreSQL backup.'
  $latestBackup = $preMigrationBackups | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
  Assert ($latestBackup.Length -gt 0) 'Pre-migration PostgreSQL backup is empty.'
  $pgRestore = Join-Path $installDir 'runtime\postgresql\bin\pg_restore.exe'
  Assert (Test-Path -LiteralPath $pgRestore) 'pg_restore.exe is missing from the Windows runtime.'
  $backupListing = & $pgRestore --list $latestBackup.FullName 2>&1
  $restoreExitCode = $LASTEXITCODE
  Assert ($restoreExitCode -eq 0) "Pre-migration PostgreSQL backup is unreadable (pg_restore exit $restoreExitCode)."
  Assert (@($backupListing | Where-Object { $_ -match '^\s*\d+;' }).Count -gt 0) 'Pre-migration PostgreSQL archive contains no readable TOC entries.'
  Write-Host 'PRE-MIGRATION BACKUP + PG_RESTORE VERIFICATION: PASS'
  Assert (Test-Path -LiteralPath $licenseLog) "The license acceptance log is missing after the in-place upgrade: $licenseLog"
  $licenseRecordAfterUpgrade = Get-Content -LiteralPath $licenseLog -Raw
  $acceptanceCount = ([regex]::Matches($licenseRecordAfterUpgrade, 'ContractVersion=1\.0')).Count
  Assert ($acceptanceCount -eq 2) "Expected the in-place upgrade to append a second license acceptance record, found $acceptanceCount."
  $probe = Invoke-Psql "SELECT probe_value FROM installer_upgrade_probe WHERE probe_key = 'preservation';"
  Assert ($probe -eq 'must-survive-upgrade') 'In-place upgrade did not preserve the PostgreSQL database.'
  $storeAfterUpgrade = Invoke-Psql $storePersistedSql
  Assert ([int]$storeAfterUpgrade -eq 1) 'In-place upgrade did not preserve the first organization and store.'
  # Verify the upgraded package has restarted its dedicated application service.
  if ((Get-Service -Name 'OmniKesApplication').Status -ne 'Running') { Start-Service -Name 'OmniKesApplication' -ErrorAction Stop }
  $upgradeHealthReady = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    try {
      $upgradeHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
      if ($upgradeHealth.StatusCode -eq 200) { $upgradeHealthReady = $true; break }
    } catch {}
    Start-Sleep -Seconds 1
  }
  Assert $upgradeHealthReady 'OmniKes did not become healthy after the in-place upgrade.'
  Write-Host 'IN-PLACE UPGRADE + DATABASE AND APPLICATION HEALTH: PASS'
  Stop-OmniKesServer

  # Exercise the actual Start Menu/Desktop executable after the application server
  # has been stopped. This reproduces the user's click-to-restart journey.
  $nativeLauncher = Join-Path $installDir 'installer\omnikes.exe'
  Assert (Test-Path -LiteralPath $nativeLauncher) 'Native omnikes.exe launcher is missing.'
  $nativeLauncherProcess = Start-Process -FilePath $nativeLauncher -WorkingDirectory $installDir -PassThru
  $nativeLaunchReady = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    try {
      $nativeHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
      $nativeHealthBody = $nativeHealth.Content | ConvertFrom-Json
      if ($nativeHealth.StatusCode -eq 200 -and $nativeHealthBody.application -eq 'OmniKes') {
        $nativeLaunchReady = $true
        break
      }
    } catch {}
    Start-Sleep -Seconds 1
  }
  Assert $nativeLaunchReady 'Clicking the native omnikes.exe did not restart the stopped OmniKes server.'
  $nativeLauncherProcess.Refresh()
  Assert (-not $nativeLauncherProcess.HasExited) 'Native OmniKes launcher exited unexpectedly after startup.'
  Write-Host 'NATIVE LAUNCHER CLICK-TO-RESTART AFTER SERVER STOP: PASS'
  Stop-OmniKesServer
  if (-not $nativeLauncherProcess.HasExited) {
    Stop-Process -Id $nativeLauncherProcess.Id -Force -ErrorAction SilentlyContinue
  }

  # Keep a separate Node process running to simulate Clarodaro. The OmniKes
  # uninstaller must leave applications outside its own installation directory
  # untouched, even when they also use Node.js.
  $clarodaroRoot = Join-Path $env:RUNNER_TEMP 'Clarodaro-Uninstall-Isolation'
  New-Item -ItemType Directory -Path $clarodaroRoot -Force | Out-Null
  $clarodaroServer = Join-Path $clarodaroRoot 'server.js'
  Set-Content -LiteralPath $clarodaroServer -Value 'setInterval(() => {}, 1000);' -Encoding UTF8
  $externalNode = (Get-Command node.exe -ErrorAction Stop).Source
  $clarodaroProcess = Start-Process -FilePath $externalNode -ArgumentList @("`"$clarodaroServer`"") -PassThru
  Start-Sleep -Seconds 2
  $clarodaroProcess.Refresh()
  Assert (-not $clarodaroProcess.HasExited) 'Clarodaro isolation process did not start.'

  $uninstaller = Join-Path $installDir 'unins000.exe'
  Assert (Test-Path $uninstaller) 'Inno Setup uninstaller is missing.'
  $innoUninstallLog = Join-Path $env:RUNNER_TEMP 'omnikes-uninstall-normal-inno.log'
  Remove-Item -LiteralPath $innoUninstallLog -Force -ErrorAction SilentlyContinue
  $uninstallProcess = Start-Process -FilePath $uninstaller -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=$innoUninstallLog") -Wait -PassThru
  Write-Host "Normal uninstaller exit code: $($uninstallProcess.ExitCode)"
  Assert ($uninstallProcess.ExitCode -eq 0) "OmniKes uninstaller failed with exit code $($uninstallProcess.ExitCode)."
  Start-Sleep -Seconds 2
  Assert (-not (Test-Path $installDir)) "Program Files installation directory remains after uninstall: $installDir"
  Assert (Test-Path (Join-Path $databaseDir 'PG_VERSION')) 'Uninstall unexpectedly removed PostgreSQL user data.'
  Assert (Test-Path $passwordFile) 'Uninstall unexpectedly removed the PostgreSQL credential.'
  $service = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction SilentlyContinue
  Assert (-not $service) 'PostgreSQL Windows service registration remains after uninstall.'
  $clarodaroProcess.Refresh()
  Assert (-not $clarodaroProcess.HasExited) 'OmniKes uninstaller terminated an unrelated Clarodaro-like Node process.'
  Write-Host 'UNINSTALL WITH CLARODARO-LIKE PROCESS RUNNING: PASS'
  Write-Host 'CLARODARO PROCESS ISOLATION: PASS'
  Write-Host 'UNINSTALL PROGRAM FILES + PRESERVE PROGRAMDATA: PASS'

  # Reinstall using the retained data, then explicitly request a full data purge.
  Install-OmniKes
  $purgeUninstaller = Join-Path $installDir 'unins000.exe'
  $purgeInnoLog = Join-Path $env:RUNNER_TEMP 'omnikes-uninstall-purge-inno.log'
  Remove-Item -LiteralPath $purgeInnoLog -Force -ErrorAction SilentlyContinue
  $purgeProcess = Start-Process -FilePath $purgeUninstaller -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/PURGEDATA=yes', "/LOG=$purgeInnoLog") -Wait -PassThru
  Write-Host "Explicit-purge uninstaller exit code: $($purgeProcess.ExitCode)"
  Assert ($purgeProcess.ExitCode -eq 0) "OmniKes full-data uninstaller failed with exit code $($purgeProcess.ExitCode)."
  Assert (-not (Test-Path $installDir)) "Program Files installation directory remains after full-data uninstall: $installDir"
  Assert (-not (Test-Path $programDataRoot)) "OmniKes ProgramData remains after explicit full-data uninstall: $programDataRoot"
  $clarodaroProcess.Refresh()
  Assert (-not $clarodaroProcess.HasExited) 'Full-data OmniKes uninstall terminated an unrelated Clarodaro-like Node process.'
  Write-Host 'EXPLICIT FULL DATA PURGE: PASS'
  Write-Host 'WINDOWS INSTALLER LIFECYCLE: PASS'
} catch {
  $_ | Out-String | Add-Content -LiteralPath $logFile
  foreach ($diagnosticPath in @(
    (Join-Path $programDataRoot 'logs\ensure-application-service.log'),
    (Join-Path $programDataRoot 'logs\application-service-lifecycle.log')
  )) {
    if (Test-Path -LiteralPath $diagnosticPath) {
      Add-Content -LiteralPath $logFile -Value ("=== DIAGNOSTIC: " + $diagnosticPath)
      Get-Content -LiteralPath $diagnosticPath -Tail 250 | Add-Content -LiteralPath $logFile
    }
  }
  $scExe = Join-Path $env:WINDIR 'System32\sc.exe'
  $scDiagnostics = @(
    @{ Name = 'qc'; Arguments = @('qc', 'OmniKesApplication') },
    @{ Name = 'queryex'; Arguments = @('queryex', 'OmniKesApplication') },
    @{ Name = 'sdshow'; Arguments = @('sdshow', 'OmniKesApplication') }
  )
  foreach ($scDiagnostic in $scDiagnostics) {
    Add-Content -LiteralPath $logFile -Value ("=== sc.exe " + $scDiagnostic.Name + " OmniKesApplication")
    & $scExe @($scDiagnostic.Arguments) 2>&1 | Add-Content -LiteralPath $logFile
    Add-Content -LiteralPath $logFile -Value ("sc.exe exit code: " + $LASTEXITCODE)
  }
  throw
} finally {
  if ($clarodaroProcess -and -not $clarodaroProcess.HasExited) {
    Stop-Process -Id $clarodaroProcess.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
}
  Assert ($hasInstalledLicenseUrl -eq $hasInstalledLicenseKey) 'The installed app environment contains an incomplete central license configuration.'

  if ($hasExpectedLicenseUrl) {
    $expectedUrlLine = 'OMNIKES_LICENSE_API_URL="' + $ExpectedLicenseApiUrl + '"'
    $expectedKeyLine = 'OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI="' + $ExpectedLicensePublicKeySpki + '"'
    Assert ($applicationEnvText.Contains($expectedUrlLine)) "The installed app environment does not contain the packaged central license API URL '$ExpectedLicenseApiUrl'."
    Assert ($applicationEnvText.Contains($expectedKeyLine)) 'The installed app environment does not contain the packaged central license SPKI public key.'
  } else {
    Write-Host 'No expected central license configuration supplied; verified that URL and public key are either both present or both absent.'
  }
  Assert (Test-Path -LiteralPath $licenseLog) "The installer did not persist the license acceptance record at expected path: $licenseLog."
  $licenseRecord = Get-Content -LiteralPath $licenseLog -Raw
  Assert ($licenseRecord.Contains('ContractVersion=1.0')) 'The license acceptance record has no contract version.'
  Assert ($licenseRecord.Contains('Editor=Kodyra Technologies')) 'The license acceptance record has the wrong editor.'
  Assert ($licenseRecord.Contains('AcceptedAtLocal=')) 'The license acceptance record has no acceptance timestamp.'
  Assert ($licenseRecord.Contains('AcceptanceMethod=ExplicitSilentCommandLine')) 'The silent installation did not record its explicit acceptance method.'
  $appPort = (Get-Content -LiteralPath $appPortFile -Raw).Trim()
  Assert ($appPort -match '^\d{4,5}$' -and [int]$appPort -ge 3001 -and [int]$appPort -le 3099) "Persisted application port is invalid: $appPort"
  $script:baseUrl = "http://127.0.0.1:$appPort"
}

function Stop-OmniKesServer {
  $service = Get-Service -Name 'OmniKesApplication' -ErrorAction SilentlyContinue
  if ($service) {
    if ($service.Status -ne 'Stopped') {
      Stop-Service -Name 'OmniKesApplication' -Force -ErrorAction Stop
      $service = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      $service.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(45))
    }
    $service.Close()
  }
  Start-Sleep -Seconds 2
}

function Write-ApplicationServiceDiagnostics([string]$Reason) {
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add("=== APPLICATION SERVICE FAILURE DIAGNOSTICS: $Reason ===")
  $service = Get-CimInstance Win32_Service -Filter "Name='OmniKesApplication'" -ErrorAction SilentlyContinue
  if ($service) {
    $lines.Add(("Win32_Service: State={0}; StartMode={1}; StartName={2}; ExitCode={3}; ServiceSpecificExitCode={4}; ProcessId={5}; PathName={6}" -f $service.State, $service.StartMode, $service.StartName, $service.ExitCode, $service.ServiceSpecificExitCode, $service.ProcessId, $service.PathName))
  } else {
    $lines.Add('Win32_Service: NOT FOUND')
  }
  foreach ($command in @('queryex', 'qc')) {
    $output = & (Join-Path $env:WINDIR 'System32\sc.exe') $command OmniKesApplication 2>&1
    $code = $LASTEXITCODE
    $lines.Add("sc.exe $command exit=$code")
    foreach ($line in @($output)) { $lines.Add([string]$line) }
  }
  $serviceLog = Join-Path $programDataRoot 'logs\application-service.log'
  if (Test-Path -LiteralPath $serviceLog) {
    $lines.Add("--- $serviceLog ---")
    foreach ($line in @(Get-Content -LiteralPath $serviceLog -Tail 120 -ErrorAction SilentlyContinue)) { $lines.Add([string]$line) }
  } else {
    $lines.Add("Application service log not found: $serviceLog")
  }
  $since = (Get-Date).AddMinutes(-15)
  foreach ($logName in @('System', 'Application')) {
    try {
      $events = Get-WinEvent -FilterHashtable @{ LogName = $logName; StartTime = $since } -MaxEvents 100 -ErrorAction Stop |
        Where-Object {
          $_.ProviderName -match 'Service Control Manager|\.NET Runtime|Application Error|Windows Error Reporting' -or
          $_.Message -match 'OmniKesApplication|OmniKesService'
        } | Select-Object -First 30
      foreach ($event in $events) {
        $lines.Add(("EVENT Log={0}; Provider={1}; Id={2}; Level={3}; Time={4}; Message={5}" -f $logName, $event.ProviderName, $event.Id, $event.LevelDisplayName, $event.TimeCreated.ToString('o'), $event.Message))
      }
    } catch {
      $lines.Add("Could not read $logName event log: $($_.Exception.Message)")
    }
  }
  $lines.Add('=== END APPLICATION SERVICE FAILURE DIAGNOSTICS ===')
  foreach ($line in $lines) { Write-Host $line }
  Add-Content -LiteralPath $logFile -Value $lines -Encoding UTF8
}

function Invoke-Psql([string]$Sql) {
  $port = (Get-Content -LiteralPath $portFile -Raw).Trim()
  $password = (Get-Content -LiteralPath $passwordFile -Raw).Trim()
  $psql = Join-Path $installDir 'runtime\postgresql\bin\psql.exe'
  $sqlFile = Join-Path $env:RUNNER_TEMP ("omnikes-psql-" + [guid]::NewGuid().ToString('N') + '.sql')
  $env:PGPASSWORD = $password
  try {
    # Do not pass SQL through a native -c argument: Windows PowerShell 5.1
    # can strip embedded identifier quotes before psql receives the command.
    # A UTF-8 file preserves quoted PostgreSQL identifiers exactly.
    [System.IO.File]::WriteAllText($sqlFile, $Sql, [System.Text.UTF8Encoding]::new($false))
    $output = & $psql -X -qAt -h 127.0.0.1 -p $port -U omnikes -d omnikes -v ON_ERROR_STOP=1 -f $sqlFile 2>&1
    $exitCode = $LASTEXITCODE
    Assert ($exitCode -eq 0) "PostgreSQL probe failed (exit $exitCode): $output"
    return ($output | Out-String).Trim()
  } finally {
    Remove-Item -LiteralPath $sqlFile -Force -ErrorAction SilentlyContinue
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
  }
}

try {
  Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue
  $rejectedArguments = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/DIR=$installDir")
  $rejectedProcess = Start-Process -FilePath $SetupExe -ArgumentList $rejectedArguments -Wait -PassThru
  Assert ($rejectedProcess.ExitCode -ne 0) 'Silent installation without explicit license acceptance was not rejected.'
  Assert (-not (Test-Path $installDir)) 'Silent installation without acceptance created the installation directory.'
  Install-OmniKes
  # Validate the installer-applied DACL before testing service recovery.
  $initialDescriptor = (& (Join-Path $env:WINDIR 'System32\sc.exe') sdshow OmniKesApplication 2>&1 | Out-String).Trim()
  Assert ($LASTEXITCODE -eq 0) "Could not read initial OmniKesApplication DACL: $initialDescriptor"
  $initialMatch = [regex]::Match($initialDescriptor, 'D:.*?(?=S:|$)', [System.Text.RegularExpressions.RegexOptions]::Singleline)
  Assert $initialMatch.Success "SCM returned no initial OmniKesApplication DACL: $initialDescriptor"
  $expectedInitialDacl = 'D:(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)(A;;LCRPLO;;;BU)'
  Assert ($initialMatch.Value.Trim() -ceq $expectedInitialDacl) "Installer did not apply the expected OmniKesApplication DACL. Expected: $expectedInitialDacl Actual: $($initialMatch.Value.Trim())"

  # Verify a non-administrator can recover a stopped PostgreSQL service.
  # The installer must grant only SERVICE_START to BUILTIN\Users.
  $qaUserName = 'OmniKesStandardQA'
  $qaPassword = ConvertTo-SecureString 'OmniKes-Standard-QA-2026!x' -AsPlainText -Force
  $qaCredential = New-Object System.Management.Automation.PSCredential(($env:COMPUTERNAME + '\' + $qaUserName), $qaPassword)
  try {
    if (Get-LocalUser -Name $qaUserName -ErrorAction SilentlyContinue) {
      Remove-LocalUser -Name $qaUserName
    }
    New-LocalUser -Name $qaUserName -Password $qaPassword -PasswordNeverExpires -UserMayNotChangePassword | Out-Null
    $scExe = Join-Path $env:WINDIR 'System32\sc.exe'
    # OmniKesApplication declares OmniKesPostgreSQL as a service dependency.
    # Stop the dependent application first; sc.exe stop does not implicitly
    # stop dependents and otherwise returns ERROR_DEPENDENT_SERVICES_RUNNING.
    $dependentApp = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
    if ($dependentApp.Status -ne 'Stopped') {
      Stop-Service -Name 'OmniKesApplication' -Force -ErrorAction Stop
      $dependentApp = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      $dependentApp.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(45))
    }
    # Make this a deterministic manual-start test. An automatic-start service can
    # be brought back by another boot/start trigger between the stop assertion
    # and the standard-user StartService call. Preserve and restore its original
    # startup mode in the finally block below.
    $postgresServiceConfig = Get-CimInstance Win32_Service -Filter "Name='OmniKesPostgreSQL'" -ErrorAction Stop
    $script:postgresOriginalStartMode = [string]$postgresServiceConfig.StartMode
    $postgresDemandOutput = & $scExe config OmniKesPostgreSQL 'start=' 'demand' 2>&1
    $postgresDemandExitCode = $LASTEXITCODE
    Assert ($postgresDemandExitCode -eq 0) "Could not place PostgreSQL in temporary manual-start mode (sc.exe exit $postgresDemandExitCode): $($postgresDemandOutput | Out-String)"
    # OmniKesApplication declares OmniKesPostgreSQL as a dependency. Keep the
    # dependent application stopped while establishing the stopped DB state.
    $stopServiceOutput = & $scExe stop OmniKesPostgreSQL 2>&1
    $stopServiceExitCode = $LASTEXITCODE
    Assert ($stopServiceExitCode -eq 0) ("Administrator could not stop PostgreSQL for the standard-user service-start test (sc.exe exit $stopServiceExitCode). SCM output: $($stopServiceOutput | Out-String)")
    $serviceStopped = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
      $serviceState = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction Stop
      if ($serviceState.Status -eq 'Stopped') { $serviceStopped = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $serviceStopped 'PostgreSQL service did not reach Stopped before the standard-user start test.'
    # Re-read immediately before impersonation so a race is reported as a
    # state-stabilization failure, never misreported as a permissions failure.
    $serviceState = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction Stop
    Assert ($serviceState.Status -eq 'Stopped') "PostgreSQL was not stopped immediately before the standard-user start test (state: $($serviceState.Status))."
    $standardStart = Start-Process -FilePath $scExe -ArgumentList @('start', 'OmniKesPostgreSQL') -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    if ($standardStart.ExitCode -ne 0) {
      $serviceAfterStartAttempt = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction Stop
      if ($standardStart.ExitCode -eq 1056 -and $serviceAfterStartAttempt.Status -eq 'Running') {
        throw 'PostgreSQL started between the final Stopped-state check and the standard-user StartService request (SCM error 1056). This is a service-state race; the standard-user permission probe is inconclusive.'
      }
      throw "A standard Windows user could not start OmniKesPostgreSQL from the confirmed Stopped state (sc.exe exit $($standardStart.ExitCode), resulting state $($serviceAfterStartAttempt.Status))."
    }
    $pgPortForStandardUser = (Get-Content -LiteralPath $portFile -Raw).Trim()
    $pgReadyForStandardUser = Join-Path $installDir 'runtime\postgresql\bin\pg_isready.exe'
    $pgStartedForStandardUser = $false
    for ($attempt = 0; $attempt -lt 45; $attempt++) {
      & $pgReadyForStandardUser -h 127.0.0.1 -p $pgPortForStandardUser -t 2 *> $null
      if ($LASTEXITCODE -eq 0) { $pgStartedForStandardUser = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $pgStartedForStandardUser 'PostgreSQL did not become ready after a standard user started its Windows service.'
    Write-Host 'STANDARD WINDOWS USER CAN START POSTGRESQL SERVICE: PASS'

    # Standard users may control service start/stop but must not read secrets.
    $identityFile = Join-Path $programDataRoot 'license\installation-identity.dpapi'
    $applicationEnv = Join-Path $installDir 'app\.env'
    foreach ($protectedFile in @($identityFile, $applicationEnv)) {
      $probeCommand = "try { [System.IO.File]::ReadAllBytes('$protectedFile') | Out-Null; exit 0 } catch { exit 1 }"
      $readProbe = Start-Process -FilePath (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList @('-NoProfile', '-Command', $probeCommand) -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
      Assert ($readProbe.ExitCode -ne 0) "A standard Windows user could read protected OmniKes file: $protectedFile"
    }
    Write-Host 'STANDARD WINDOWS USER CANNOT READ LICENSE IDENTITY OR DATABASE CREDENTIALS: PASS'

    # PostgreSQL restart can stop its dependent application service. Recover it
    # and prove the health endpoint is live before issuing any stop request.
    $adminIdentity = (& whoami.exe 2>&1 | Out-String).Trim()
    $appServiceState = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
    if ($appServiceState.Status -ne 'Running') {
      try {
        Start-Service -Name 'OmniKesApplication' -ErrorAction Stop
      } catch {
        $startError = $_
        Write-ApplicationServiceDiagnostics ("Start-Service after PostgreSQL standard-user restart failed: " + $startError.Exception.ToString())
        throw ("Could not recover OmniKesApplication after PostgreSQL restart. " + $startError.Exception.ToString())
      }
    }
    $appRecovered = $false
    for ($attempt = 0; $attempt -lt 90; $attempt++) {
      $appServiceState = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      try {
        $appHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
        if ($appServiceState.Status -eq 'Running' -and $appHealth.StatusCode -eq 200) {
          $appRecovered = $true
          break
        }
      } catch {}
      Start-Sleep -Seconds 1
    }
    Assert $appRecovered 'OmniKesApplication did not recover after PostgreSQL restart; refusing to stop a non-running service.'

    # Verify the effective descriptor returned by SCM, not just the intended
    # installer command. Standard users must not receive stop/change rights.
    $serviceSecurityDescriptor = (& $scExe sdshow OmniKesApplication 2>&1 | Out-String).Trim()
    Assert ($LASTEXITCODE -eq 0) "Could not read OmniKesApplication service DACL: $serviceSecurityDescriptor"
    $daclMatch = [regex]::Match($serviceSecurityDescriptor, 'D:.*?(?=S:|$)', [System.Text.RegularExpressions.RegexOptions]::Singleline)
    Assert $daclMatch.Success "SCM returned no readable DACL for OmniKesApplication: $serviceSecurityDescriptor"
    $actualDacl = $daclMatch.Value
    Assert ($actualDacl.Contains('(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)')) "Administrators lack full service rights. Actual DACL: $actualDacl"
    Assert ($actualDacl.Contains('(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)')) "LocalSystem lacks full service rights. Actual DACL: $actualDacl"
    Assert ($actualDacl.Contains('(A;;LCRPLO;;;BU)')) "BUILTIN\\Users do not have the expected query/start/interrogate rights. Actual DACL: $actualDacl"
    Assert ($actualDacl -eq 'D:(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)(A;;LCRPLO;;;BU)') "OmniKesApplication DACL contains unexpected or excessive ACEs. Actual DACL: $actualDacl"
    Write-Host "OMNIKES APPLICATION SERVICE DACL VERIFIED: $actualDacl"

    # This stop is now meaningful: SCM and the health endpoint both confirmed
    # that OmniKesApplication is running.
    $stopAppOutput = & $scExe stop OmniKesApplication 2>&1
    $stopAppExitCode = $LASTEXITCODE
    Assert ($stopAppExitCode -eq 0) ("Administrator '$adminIdentity' could not stop running OmniKesApplication (sc.exe exit $stopAppExitCode). SCM output: $($stopAppOutput | Out-String). Service DACL: $serviceSecurityDescriptor")
    $appServiceStopped = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
      $appServiceState = Get-Service -Name 'OmniKesApplication' -ErrorAction Stop
      if ($appServiceState.Status -eq 'Stopped') { $appServiceStopped = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $appServiceStopped 'OmniKesApplication did not stop before the standard-user start test.'
    $standardAppStart = Start-Process -FilePath $scExe -ArgumentList @('start', 'OmniKesApplication') -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    Assert ($standardAppStart.ExitCode -eq 0) "A standard Windows user could not start OmniKesApplication (sc.exe exit $($standardAppStart.ExitCode))."
    $appHealthReady = $false
    for ($attempt = 0; $attempt -lt 90; $attempt++) {
      try {
        $appHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
        if ($appHealth.StatusCode -eq 200) { $appHealthReady = $true; break }
      } catch {}
      Start-Sleep -Seconds 1
    }
    Assert $appHealthReady 'OmniKes application service did not become healthy after a standard user started it.'
    $standardAppStop = Start-Process -FilePath $scExe -ArgumentList @('stop', 'OmniKesApplication') -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    Assert ($standardAppStop.ExitCode -ne 0) 'A standard Windows user unexpectedly has permission to stop the OmniKes application service.'
    $clockStateFile = Join-Path $programDataRoot 'license-state\clock-checkpoint.json'
    $clockStateReady = $false
    for ($attempt = 0; $attempt -lt 15; $attempt++) {
      if (Test-Path -LiteralPath $clockStateFile) { $clockStateReady = $true; break }
      Start-Sleep -Seconds 1
    }
    Assert $clockStateReady 'The Windows service did not create its protected license clock checkpoint.'
    $clockReadProbeCommand = "try { [System.IO.File]::ReadAllBytes('$clockStateFile') | Out-Null; exit 0 } catch { exit 1 }"
    $clockReadProbe = Start-Process -FilePath (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList @('-NoProfile', '-Command', $clockReadProbeCommand) -Credential $qaCredential -LoadUserProfile -Wait -PassThru -WindowStyle Hidden
    Assert ($clockReadProbe.ExitCode -ne 0) 'A standard Windows user could read the protected license clock checkpoint.'
    Write-Host 'STANDARD WINDOWS USER CAN START BUT CANNOT STOP SERVICE OR READ LICENSE CLOCK STATE: PASS'
  } finally {
    # Restore the installer-configured startup mode even when the permission
    # assertion fails, so this test never leaves the runner service reconfigured.
    if ($script:postgresOriginalStartMode) {
      $restoreStartType = switch ($script:postgresOriginalStartMode) {
        'Auto' { 'auto' }
        'Manual' { 'demand' }
        'Disabled' { 'disabled' }
        default { $null }
      }
      if ($restoreStartType) {
        $restoreOutput = & $scExe config OmniKesPostgreSQL 'start=' $restoreStartType 2>&1
        $restoreExitCode = $LASTEXITCODE
        Assert ($restoreExitCode -eq 0) "Could not restore PostgreSQL startup mode '$($script:postgresOriginalStartMode)' (sc.exe exit $restoreExitCode): $($restoreOutput | Out-String)"
      }
      Remove-Variable -Name postgresOriginalStartMode -Scope Script -ErrorAction SilentlyContinue
    }
    if (Get-LocalUser -Name $qaUserName -ErrorAction SilentlyContinue) {
      Remove-LocalUser -Name $qaUserName
    }
  }

  $initialBackups = @(Get-ChildItem -LiteralPath (Join-Path $programDataRoot 'backups') -Filter 'omnikes-pre-migration-*.dump' -File -ErrorAction SilentlyContinue)
  Assert ($initialBackups.Count -eq 0) 'A fresh Windows installation created an unnecessary pre-migration backup.'

  # The installer provisions and starts the application under its dedicated service account.
  if ((Get-Service -Name 'OmniKesApplication').Status -ne 'Running') { Start-Service -Name 'OmniKesApplication' -ErrorAction Stop }
  $healthReady = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    try {
      $health = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
      if ($health.StatusCode -eq 200) { $healthReady = $true; break }
    } catch {}
    Start-Sleep -Seconds 1
  }

  if (-not $healthReady) {
    Write-Host '=== OmniKes launcher diagnostics ==='
    $launcherLogDir = Join-Path $env:LOCALAPPDATA 'OmniKes\logs'
    if (Test-Path $launcherLogDir) {
      Get-ChildItem $launcherLogDir -Filter 'launcher-*.log' -File |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 2 |
        ForEach-Object {
          Write-Host "--- $($_.FullName) ---"
          Get-Content -LiteralPath $_.FullName -Tail 160
        }
    } else {
      Write-Host "Launcher log directory not found: $launcherLogDir"
    }

    $runtimeLog = Join-Path $programDataRoot 'logs\runtime-install.log'
    if (Test-Path $runtimeLog) {
      Write-Host "--- $runtimeLog ---"
      Get-Content -LiteralPath $runtimeLog -Tail 160
    }

    Write-Host '--- PostgreSQL service ---'
    sc.exe queryex OmniKesPostgreSQL 2>&1
    Write-Host '--- PostgreSQL port configuration ---'
    if (Test-Path $portFile) {
      $diagnosticPort = (Get-Content -LiteralPath $portFile -Raw).Trim()
      Write-Host "Configured port: $diagnosticPort"
      & (Join-Path $installDir 'runtime\postgresql\bin\pg_isready.exe') -h 127.0.0.1 -p $diagnosticPort -t 3 2>&1
    } else {
      Write-Host 'PostgreSQL port file is missing.'
    }

    Write-Host '--- Relevant processes ---'
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^(node|postgres|omnikes)\.exe$' } |
      Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine |
      Format-List

    Write-Host '--- Application port listeners ---'
    if (Test-Path $appPortFile) {
      $diagnosticAppPort = (Get-Content -LiteralPath $appPortFile -Raw).Trim()
      Write-Host "Configured application port: $diagnosticAppPort"
      netstat.exe -ano -p tcp | Select-String ":$diagnosticAppPort"
    }
    Write-Host '=== End OmniKes launcher diagnostics ==='
  }

  Assert $healthReady 'Packaged OmniKes server did not become healthy.'

  # Reproduce the first-install user journey: create the admin, then create the first store.
  $session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
  $registration = @{
    organizationName = 'OmniKes Windows Installer QA'
    name = 'Installer QA Admin'
    email = 'installer-qa@omnikes.local'
    password = 'OmniKes-QA-Password-2026!'
    confirmPassword = 'OmniKes-QA-Password-2026!'
  } | ConvertTo-Json
  # Use .NET HttpClient for this POST instead of Windows PowerShell 5.1
  # Invoke-WebRequest, which can throw an internal NullReferenceException on
  # otherwise valid responses when handling cookies on hosted Windows runners.
  Add-Type -AssemblyName System.Net.Http
  $httpClient = New-Object System.Net.Http.HttpClient
  try {
    $request = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, "$baseUrl/api/auth/register")
    $request.Headers.TryAddWithoutValidation('Origin', $baseUrl) | Out-Null
    $request.Content = New-Object System.Net.Http.StringContent($registration, [System.Text.Encoding]::UTF8, 'application/json')
    $registerHttpResponse = $httpClient.SendAsync($request).GetAwaiter().GetResult()
    $registerContent = $registerHttpResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    Assert ([int]$registerHttpResponse.StatusCode -eq 200 -or [int]$registerHttpResponse.StatusCode -eq 201) "First administrator registration returned HTTP $([int]$registerHttpResponse.StatusCode): $registerContent"
    $registerResponse = $registerContent | ConvertFrom-Json
    Assert (-not [string]::IsNullOrWhiteSpace([string]$registerResponse.user.organizationId)) 'First administrator registration did not return an organization.'
    # The production cookie is Secure; pass its token explicitly because the CI smoke test uses local HTTP.
    $cookieHeader = ''
    if ($registerHttpResponse.Headers.Contains('Set-Cookie')) {
      $cookieHeader = [string]::Join('; ', $registerHttpResponse.Headers.GetValues('Set-Cookie'))
    }
    $tokenMatch = [regex]::Match($cookieHeader, 'auth_token=([^;]+)')
    Assert ($tokenMatch.Success) "Registration did not issue an auth_token cookie. Response headers: $($registerHttpResponse.Headers)"
  } finally {
    if ($request) { $request.Dispose() }
    $httpClient.Dispose()
  }
  # Use the bearer-token path supported by getSessionToken. This avoids
  # Windows PowerShell 5.1's inconsistent handling of manually supplied Cookie
  # headers while still exercising the production session validation.
  $authToken = $tokenMatch.Groups[1].Value
  $apiClient = New-Object System.Net.Http.HttpClient
  $apiClient.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $authToken)
  $apiClient.DefaultRequestHeaders.TryAddWithoutValidation('Origin', $baseUrl) | Out-Null

  $roleHttpResponse = $apiClient.GetAsync("$baseUrl/api/admin/roles").GetAwaiter().GetResult()
  $roleContent = $roleHttpResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
  Assert ([int]$roleHttpResponse.StatusCode -eq 200) "Admin roles API returned HTTP $([int]$roleHttpResponse.StatusCode): $roleContent"
  $roleResponse = $roleContent | ConvertFrom-Json
  $expectedRoleNames = @('ADMIN', 'MANAGER', 'SUPERVISOR', 'CASHIER', 'SALES_ASSOCIATE', 'INVENTORY_MANAGER', 'WAREHOUSE_CLERK', 'PURCHASING_MANAGER', 'ACCOUNTANT', 'SALES_MANAGER', 'CUSTOMER_SERVICE', 'STORE_MANAGER', 'SELLER', 'AUDITOR')
  $actualRoleNames = @($roleResponse.roles | ForEach-Object { $_.name })
  foreach ($roleName in $expectedRoleNames) { Assert ($actualRoleNames -contains $roleName) "Standard role '$roleName' is missing after first registration." }
  Assert ($actualRoleNames.Count -ge $expectedRoleNames.Count) "Expected at least $($expectedRoleNames.Count) standard roles, found $($actualRoleNames.Count)."
  Write-Host 'FIRST ORGANIZATION STANDARD RBAC ROLES: PASS'

  $storePayload = @{
    name = 'Magasin QA'
    code = 'QA-FIRST-STORE'
    address = ''
    city = ''
    country = ''
    phone = ''
    # email intentionally omitted: it is optional.
  } | ConvertTo-Json
  $storeRequest = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, "$baseUrl/api/stores")
  $storeRequest.Content = New-Object System.Net.Http.StringContent($storePayload, [System.Text.Encoding]::UTF8, 'application/json')
  try {
    $storeHttpResponse = $apiClient.SendAsync($storeRequest).GetAwaiter().GetResult()
    $storeContent = $storeHttpResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    Assert ([int]$storeHttpResponse.StatusCode -eq 200 -or [int]$storeHttpResponse.StatusCode -eq 201) "First store API returned HTTP $([int]$storeHttpResponse.StatusCode): $storeContent"
    $storeResponse = $storeContent | ConvertFrom-Json
  } finally {
    $storeRequest.Dispose()
    $apiClient.Dispose()
  }
  Assert ($null -ne $storeResponse.store) "First store API response did not contain a store object: $storeContent"
  $storeId = [string]$storeResponse.store.id
  $organizationId = [string]$registerResponse.user.organizationId
  Assert (-not [string]::IsNullOrWhiteSpace($storeId)) 'First store API did not return a persisted store ID.'
  Assert ($storeResponse.store.code -eq 'QA-FIRST-STORE') 'First store response contains an unexpected store code.'
  # Confirm the API result is durable in PostgreSQL and belongs to the new organization.
  $escapedStoreId = $storeId.Replace("'", "''")
  $escapedOrganizationId = $organizationId.Replace("'", "''")
  # Diagnose schema drift before checking the quoted camelCase identifier.
  $organizationColumn = Invoke-Psql "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'stores' AND column_name = 'organizationId';"
  Assert ([int]$organizationColumn -eq 1) 'The stores.organizationId column is missing from the installed database schema.'
  $storePersistedSql = 'SELECT COUNT(*) FROM stores WHERE id = ''' + $escapedStoreId + ''' AND code = ''QA-FIRST-STORE'' AND "organizationId" = ''' + $escapedOrganizationId + ''';'
  $storePersisted = Invoke-Psql $storePersistedSql
  Assert ([int]$storePersisted -eq 1) 'First store API returned a store that was not persisted for the newly created organization.'
  Write-Host 'FIRST ADMIN + FIRST STORE API + DATABASE PERSISTENCE: PASS'

  # Put durable markers in PostgreSQL and in the legacy backup folder, then
  # verify the service migration copies backups without deleting the originals.
  [void](Invoke-Psql "CREATE TABLE IF NOT EXISTS installer_upgrade_probe (probe_key text PRIMARY KEY, probe_value text NOT NULL); INSERT INTO installer_upgrade_probe VALUES ('preservation', 'must-survive-upgrade') ON CONFLICT (probe_key) DO UPDATE SET probe_value = EXCLUDED.probe_value;")
  $legacyBackupDir = Join-Path $installDir 'app\.omnikes\backups'
  New-Item -ItemType Directory -Path $legacyBackupDir -Force | Out-Null
  $legacyBackupFile = Join-Path $legacyBackupDir 'legacy-backup-preservation-probe.txt'
  Set-Content -LiteralPath $legacyBackupFile -Value 'legacy-backup-must-survive-service-migration' -Encoding UTF8
  Stop-OmniKesServer
  Install-OmniKes
  $backupDir = Join-Path $programDataRoot 'backups'
  $migratedLegacyBackup = Join-Path $backupDir 'legacy-backup-preservation-probe.txt'
  Assert (Test-Path -LiteralPath $migratedLegacyBackup) 'Service migration did not copy the pre-existing local backup into ProgramData.'
  Assert ((Get-Content -LiteralPath $migratedLegacyBackup -Raw).Trim() -eq 'legacy-backup-must-survive-service-migration') 'Migrated local backup content changed.'
  Assert (Test-Path -LiteralPath $legacyBackupFile) 'Service migration deleted the original local backup instead of preserving it.'
  $preMigrationBackups = @(Get-ChildItem -LiteralPath $backupDir -Filter 'omnikes-pre-migration-*.dump' -File -ErrorAction SilentlyContinue)
  Assert ($preMigrationBackups.Count -ge 1) 'In-place Windows upgrade did not create a pre-migration PostgreSQL backup.'
  $latestBackup = $preMigrationBackups | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
  Assert ($latestBackup.Length -gt 0) 'Pre-migration PostgreSQL backup is empty.'
  $pgRestore = Join-Path $installDir 'runtime\postgresql\bin\pg_restore.exe'
  Assert (Test-Path -LiteralPath $pgRestore) 'pg_restore.exe is missing from the Windows runtime.'
  $backupListing = & $pgRestore --list $latestBackup.FullName 2>&1
  $restoreExitCode = $LASTEXITCODE
  Assert ($restoreExitCode -eq 0) "Pre-migration PostgreSQL backup is unreadable (pg_restore exit $restoreExitCode)."
  Assert (@($backupListing | Where-Object { $_ -match '^\s*\d+;' }).Count -gt 0) 'Pre-migration PostgreSQL archive contains no readable TOC entries.'
  Write-Host 'PRE-MIGRATION BACKUP + PG_RESTORE VERIFICATION: PASS'
  Assert (Test-Path -LiteralPath $licenseLog) "The license acceptance log is missing after the in-place upgrade: $licenseLog"
  $licenseRecordAfterUpgrade = Get-Content -LiteralPath $licenseLog -Raw
  $acceptanceCount = ([regex]::Matches($licenseRecordAfterUpgrade, 'ContractVersion=1\.0')).Count
  Assert ($acceptanceCount -eq 2) "Expected the in-place upgrade to append a second license acceptance record, found $acceptanceCount."
  $probe = Invoke-Psql "SELECT probe_value FROM installer_upgrade_probe WHERE probe_key = 'preservation';"
  Assert ($probe -eq 'must-survive-upgrade') 'In-place upgrade did not preserve the PostgreSQL database.'
  $storeAfterUpgrade = Invoke-Psql $storePersistedSql
  Assert ([int]$storeAfterUpgrade -eq 1) 'In-place upgrade did not preserve the first organization and store.'
  # Verify the upgraded package has restarted its dedicated application service.
  if ((Get-Service -Name 'OmniKesApplication').Status -ne 'Running') { Start-Service -Name 'OmniKesApplication' -ErrorAction Stop }
  $upgradeHealthReady = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    try {
      $upgradeHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
      if ($upgradeHealth.StatusCode -eq 200) { $upgradeHealthReady = $true; break }
    } catch {}
    Start-Sleep -Seconds 1
  }
  Assert $upgradeHealthReady 'OmniKes did not become healthy after the in-place upgrade.'
  Write-Host 'IN-PLACE UPGRADE + DATABASE AND APPLICATION HEALTH: PASS'
  Stop-OmniKesServer

  # Exercise the actual Start Menu/Desktop executable after the application server
  # has been stopped. This reproduces the user's click-to-restart journey.
  $nativeLauncher = Join-Path $installDir 'installer\omnikes.exe'
  Assert (Test-Path -LiteralPath $nativeLauncher) 'Native omnikes.exe launcher is missing.'
  $nativeLauncherProcess = Start-Process -FilePath $nativeLauncher -WorkingDirectory $installDir -PassThru
  $nativeLaunchReady = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    try {
      $nativeHealth = Invoke-WebRequest -Uri "$baseUrl/api/health" -UseBasicParsing -TimeoutSec 2
      $nativeHealthBody = $nativeHealth.Content | ConvertFrom-Json
      if ($nativeHealth.StatusCode -eq 200 -and $nativeHealthBody.application -eq 'OmniKes') {
        $nativeLaunchReady = $true
        break
      }
    } catch {}
    Start-Sleep -Seconds 1
  }
  Assert $nativeLaunchReady 'Clicking the native omnikes.exe did not restart the stopped OmniKes server.'
  $nativeLauncherProcess.Refresh()
  Assert (-not $nativeLauncherProcess.HasExited) 'Native OmniKes launcher exited unexpectedly after startup.'
  Write-Host 'NATIVE LAUNCHER CLICK-TO-RESTART AFTER SERVER STOP: PASS'
  Stop-OmniKesServer
  if (-not $nativeLauncherProcess.HasExited) {
    Stop-Process -Id $nativeLauncherProcess.Id -Force -ErrorAction SilentlyContinue
  }

  # Keep a separate Node process running to simulate Clarodaro. The OmniKes
  # uninstaller must leave applications outside its own installation directory
  # untouched, even when they also use Node.js.
  $clarodaroRoot = Join-Path $env:RUNNER_TEMP 'Clarodaro-Uninstall-Isolation'
  New-Item -ItemType Directory -Path $clarodaroRoot -Force | Out-Null
  $clarodaroServer = Join-Path $clarodaroRoot 'server.js'
  Set-Content -LiteralPath $clarodaroServer -Value 'setInterval(() => {}, 1000);' -Encoding UTF8
  $externalNode = (Get-Command node.exe -ErrorAction Stop).Source
  $clarodaroProcess = Start-Process -FilePath $externalNode -ArgumentList @("`"$clarodaroServer`"") -PassThru
  Start-Sleep -Seconds 2
  $clarodaroProcess.Refresh()
  Assert (-not $clarodaroProcess.HasExited) 'Clarodaro isolation process did not start.'

  $uninstaller = Join-Path $installDir 'unins000.exe'
  Assert (Test-Path $uninstaller) 'Inno Setup uninstaller is missing.'
  $innoUninstallLog = Join-Path $env:RUNNER_TEMP 'omnikes-uninstall-normal-inno.log'
  Remove-Item -LiteralPath $innoUninstallLog -Force -ErrorAction SilentlyContinue
  $uninstallProcess = Start-Process -FilePath $uninstaller -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=$innoUninstallLog") -Wait -PassThru
  Write-Host "Normal uninstaller exit code: $($uninstallProcess.ExitCode)"
  Assert ($uninstallProcess.ExitCode -eq 0) "OmniKes uninstaller failed with exit code $($uninstallProcess.ExitCode)."
  Start-Sleep -Seconds 2
  Assert (-not (Test-Path $installDir)) "Program Files installation directory remains after uninstall: $installDir"
  Assert (Test-Path (Join-Path $databaseDir 'PG_VERSION')) 'Uninstall unexpectedly removed PostgreSQL user data.'
  Assert (Test-Path $passwordFile) 'Uninstall unexpectedly removed the PostgreSQL credential.'
  $service = Get-Service -Name 'OmniKesPostgreSQL' -ErrorAction SilentlyContinue
  Assert (-not $service) 'PostgreSQL Windows service registration remains after uninstall.'
  $clarodaroProcess.Refresh()
  Assert (-not $clarodaroProcess.HasExited) 'OmniKes uninstaller terminated an unrelated Clarodaro-like Node process.'
  Write-Host 'UNINSTALL WITH CLARODARO-LIKE PROCESS RUNNING: PASS'
  Write-Host 'CLARODARO PROCESS ISOLATION: PASS'
  Write-Host 'UNINSTALL PROGRAM FILES + PRESERVE PROGRAMDATA: PASS'

  # Reinstall using the retained data, then explicitly request a full data purge.
  Install-OmniKes
  $purgeUninstaller = Join-Path $installDir 'unins000.exe'
  $purgeInnoLog = Join-Path $env:RUNNER_TEMP 'omnikes-uninstall-purge-inno.log'
  Remove-Item -LiteralPath $purgeInnoLog -Force -ErrorAction SilentlyContinue
  $purgeProcess = Start-Process -FilePath $purgeUninstaller -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/PURGEDATA=yes', "/LOG=$purgeInnoLog") -Wait -PassThru
  Write-Host "Explicit-purge uninstaller exit code: $($purgeProcess.ExitCode)"
  Assert ($purgeProcess.ExitCode -eq 0) "OmniKes full-data uninstaller failed with exit code $($purgeProcess.ExitCode)."
  Assert (-not (Test-Path $installDir)) "Program Files installation directory remains after full-data uninstall: $installDir"
  Assert (-not (Test-Path $programDataRoot)) "OmniKes ProgramData remains after explicit full-data uninstall: $programDataRoot"
  $clarodaroProcess.Refresh()
  Assert (-not $clarodaroProcess.HasExited) 'Full-data OmniKes uninstall terminated an unrelated Clarodaro-like Node process.'
  Write-Host 'EXPLICIT FULL DATA PURGE: PASS'
  Write-Host 'WINDOWS INSTALLER LIFECYCLE: PASS'
} catch {
  $_ | Out-String | Add-Content -LiteralPath $logFile
  foreach ($diagnosticPath in @(
    (Join-Path $programDataRoot 'logs\ensure-application-service.log'),
    (Join-Path $programDataRoot 'logs\application-service-lifecycle.log')
  )) {
    if (Test-Path -LiteralPath $diagnosticPath) {
      Add-Content -LiteralPath $logFile -Value ("=== DIAGNOSTIC: " + $diagnosticPath)
      Get-Content -LiteralPath $diagnosticPath -Tail 250 | Add-Content -LiteralPath $logFile
    }
  }
  $scExe = Join-Path $env:WINDIR 'System32\sc.exe'
  $scDiagnostics = @(
    @{ Name = 'qc'; Arguments = @('qc', 'OmniKesApplication') },
    @{ Name = 'queryex'; Arguments = @('queryex', 'OmniKesApplication') },
    @{ Name = 'sdshow'; Arguments = @('sdshow', 'OmniKesApplication') }
  )
  foreach ($scDiagnostic in $scDiagnostics) {
    Add-Content -LiteralPath $logFile -Value ("=== sc.exe " + $scDiagnostic.Name + " OmniKesApplication")
    & $scExe @($scDiagnostic.Arguments) 2>&1 | Add-Content -LiteralPath $logFile
    Add-Content -LiteralPath $logFile -Value ("sc.exe exit code: " + $LASTEXITCODE)
  }
  throw
} finally {
  if ($clarodaroProcess -and -not $clarodaroProcess.HasExited) {
    Stop-Process -Id $clarodaroProcess.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
}