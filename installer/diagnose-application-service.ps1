param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('before-webview2', 'after-webview2')]
  [string]$Phase,
  [Parameter(Mandatory = $true)]
  [string]$LogFile
)

$ErrorActionPreference = 'Stop'
$directory = Split-Path -Parent $LogFile
New-Item -ItemType Directory -Path $directory -Force | Out-Null
$sc = Join-Path $env:SystemRoot 'System32\sc.exe'
$lines = New-Object System.Collections.Generic.List[string]
$lines.Add('=== APPLICATION SERVICE DIAGNOSTIC: ' + $Phase + ' ===')
$lines.Add('Timestamp=' + (Get-Date).ToString('o'))
$lines.Add('Identity=' + [Security.Principal.WindowsIdentity]::GetCurrent().Name)
$lines.Add('PowerShell=' + $PSVersionTable.PSVersion.ToString())

$service = Get-CimInstance -ClassName Win32_Service -Filter "Name='OmniKesApplication'" -ErrorAction SilentlyContinue
if ($service) {
  $lines.Add(('Win32_Service: State={0}; StartName={1}; StartMode={2}; ProcessId={3}; PathName={4}' -f $service.State, $service.StartName, $service.StartMode, $service.ProcessId, $service.PathName))
} else {
  $lines.Add('Win32_Service: NOT FOUND')
}

$commands = @(
  @{ Name = 'qc'; Arguments = @('qc', 'OmniKesApplication') },
  @{ Name = 'queryex'; Arguments = @('queryex', 'OmniKesApplication') },
  @{ Name = 'sdshow'; Arguments = @('sdshow', 'OmniKesApplication') }
)
foreach ($command in $commands) {
  $output = & $sc @($command.Arguments) 2>&1
  $exitCode = $LASTEXITCODE
  $lines.Add('sc.exe ' + $command.Name + ' OmniKesApplication exit=' + $exitCode)
  foreach ($line in @($output)) { $lines.Add([string]$line) }
}
$lines.Add('=== END APPLICATION SERVICE DIAGNOSTIC ===')
Add-Content -LiteralPath $LogFile -Value $lines -Encoding UTF8
Write-Host ("Application service diagnostics captured ({0}): {1}" -f $Phase, $LogFile)
