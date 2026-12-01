param(
  [string]$ProgramDataDir = $env:ProgramData
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Security

if (-not $ProgramDataDir) { throw 'ProgramData directory is not available.' }

$licenseDirectory = Join-Path $ProgramDataDir 'OmniKes\license'
$identityPath = Join-Path $licenseDirectory 'installation-identity.dpapi'
New-Item -ItemType Directory -Path $licenseDirectory -Force | Out-Null

function ConvertTo-Base64Url([byte[]]$Bytes) {
  return [Convert]::ToBase64String($Bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Get-RandomBase64Url {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return ConvertTo-Base64Url $bytes
}

function Read-IdentityPayload([string]$Path) {
  $protected = [System.IO.File]::ReadAllBytes($Path)
  $plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $protected,
    $null,
    [System.Security.Cryptography.DataProtectionScope]::LocalMachine
  )
  $lines = [System.Text.Encoding]::UTF8.GetString($plain) -split '\r?\n'
  if ($lines.Count -ne 4 -or $lines[0] -ne 'v1') {
    throw 'The protected OmniKes installation identity file has an unsupported format.'
  }
  if ($lines[1] -notmatch '^[0-9a-fA-F-]{36}$' -or
      $lines[2] -notmatch '^[A-Za-z0-9_-]{40,100}$' -or
      $lines[3] -notmatch '^[A-Za-z0-9_-]{40,100}$') {
    throw 'The protected OmniKes installation identity file is invalid.'
  }
  return $lines
}

if (-not (Test-Path -LiteralPath $identityPath)) {
  $installationId = [Guid]::NewGuid().ToString('D')
  $fingerprint = Get-RandomBase64Url
  $secret = Get-RandomBase64Url
  $payload = @('v1', $installationId, $fingerprint, $secret) -join [Environment]::NewLine
  $plain = [System.Text.Encoding]::UTF8.GetBytes($payload)
  $protected = [System.Security.Cryptography.ProtectedData]::Protect(
    $plain,
    $null,
    [System.Security.Cryptography.DataProtectionScope]::LocalMachine
  )
  $temporaryPath = $identityPath + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
  [System.IO.File]::WriteAllBytes($temporaryPath, $protected)
  try {
    [System.IO.File]::Move($temporaryPath, $identityPath)
  } catch {
    if (-not (Test-Path -LiteralPath $identityPath)) { throw }
    Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue
  }
}

# Verify the protected file before changing its ACL. A damaged identity is never
# silently regenerated because that would create a second central installation.
$null = Read-IdentityPayload $identityPath

$icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
if (-not (Test-Path -LiteralPath $icacls)) { throw 'Windows icacls.exe is unavailable.' }

& $icacls $licenseDirectory '/inheritance:r' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not disable inherited OmniKes license directory permissions.' }
& $icacls $licenseDirectory '/remove:g' '*S-1-5-32-545' '*S-1-5-11' '*S-1-1-0' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not remove standard-user access from the OmniKes license directory.' }
& $icacls $licenseDirectory '/grant:r' '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not secure the OmniKes license directory ACL.' }

& $icacls $identityPath '/inheritance:r' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not disable inherited installation identity permissions.' }
& $icacls $identityPath '/remove:g' '*S-1-5-32-545' '*S-1-5-11' '*S-1-1-0' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not remove standard-user access from the installation identity.' }
& $icacls $identityPath '/grant:r' '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not secure the OmniKes installation identity ACL.' }

Write-Host 'OmniKes installation identity is present, DPAPI-protected and access-restricted.'
