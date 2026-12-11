# Regression test for the Windows service's narrowly scoped .env reader.
$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'OmniKesService.cs'
$cscCandidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
) | Where-Object { Test-Path $_ }
$csc = $cscCandidates | Select-Object -First 1
if (-not $csc) { throw 'The .NET Framework C# compiler is required for the service regression test.' }
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ('omnikes-license-env-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempRoot | Out-Null
try {
    $serviceAssembly = Join-Path $tempRoot 'OmniKesService.Test.exe'
    & $csc /nologo /target:exe /out:$serviceAssembly /reference:System.dll /reference:System.Core.dll /reference:System.ServiceProcess.dll /reference:System.Security.dll $source
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $serviceAssembly)) { throw 'Could not compile the Windows service for its configuration regression test.' }
    $loadedAssembly = [Reflection.Assembly]::LoadFrom($serviceAssembly)
    $serviceType = $loadedAssembly.GetType('OmniKesApplicationService', $false)
    if (-not $serviceType) { throw 'OmniKesApplicationService type was not loaded.' }
    $method = $serviceType.GetMethod('ApplyCentralLicenseConfiguration', [Reflection.BindingFlags]::NonPublic -bor [Reflection.BindingFlags]::Static)
    if (-not $method) { throw 'Central license .env configuration method was not found.' }

    function Invoke-LicenseConfiguration([Reflection.MethodInfo]$Reader, [Collections.Specialized.StringDictionary]$Environment, [string]$Path) {
        $arguments = New-Object object[] 2
        $arguments[0] = $Environment
        $arguments[1] = [string]$Path
        $Reader.Invoke($null, $arguments)
    }
    function Assert-LicenseConfigurationRejected([Reflection.MethodInfo]$Reader, [string]$Path, [string]$Reason) {
        $environment = New-Object Collections.Specialized.StringDictionary
        try {
            Invoke-LicenseConfiguration $Reader $environment $Path
        }
        catch {
            # PowerShell may wrap MethodInfo.Invoke failures in MethodInvocationException.
            # Unwrap the chain and verify the actual C# validation failure, rather than
            # treating any unrelated reflection/runtime error as a successful rejection.
            $exception = $_.Exception
            while ($exception.InnerException) { $exception = $exception.InnerException }
            if ($exception -is [InvalidOperationException] -and
                $exception.Message -like 'Central license API URL must begin with the HTTPS scheme*') {
                return
            }
            throw ('Unexpected exception while checking rejection: ' + $exception.GetType().FullName + ': ' + $exception.Message)
        }
        throw $Reason
    }

    $envPath = Join-Path $tempRoot 'app.env'
    $key = [Convert]::ToBase64String([byte[]](0..43))
    function Set-LicenseTestEnvironment([string]$Path, [string[]]$Lines) {
        [IO.File]::WriteAllLines($Path, $Lines, (New-Object Text.UTF8Encoding($false)))
    }
    @(
        '# generated installer environment'
        'DATABASE_URL=postgresql://local-user:must-not-be-forwarded@127.0.0.1:5433/omnikes'
        'OMNIKES_LICENSE_API_URL="https://licenses.omnikes.com/"'
        "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI='$key'"
    ) | ForEach-Object { $_ } | Out-Null
    Set-LicenseTestEnvironment $envPath @(
        '# generated installer environment'
        'DATABASE_URL=postgresql://local-user:must-not-be-forwarded@127.0.0.1:5433/omnikes'
        'OMNIKES_LICENSE_API_URL="https://licenses.omnikes.com/"'
        "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI='$key'"
    )
    $writtenApiLine = [IO.File]::ReadAllLines($envPath) | Where-Object { $_.StartsWith('OMNIKES_LICENSE_API_URL=') } | Select-Object -First 1
    if ($writtenApiLine -cne 'OMNIKES_LICENSE_API_URL="https://licenses.omnikes.com/"') {
        throw 'The positive HTTPS fixture was not written exactly as expected (line length: ' + $writtenApiLine.Length + ').'
    }

    $environment = New-Object Collections.Specialized.StringDictionary
    $environment['DATABASE_URL'] = 'postgresql://existing-secret@localhost/db'
    Invoke-LicenseConfiguration $method $environment $envPath
    if ($environment['OMNIKES_LICENSE_API_URL'] -ne 'https://licenses.omnikes.com') { throw 'API URL was not parsed and normalized correctly.' }
    if ($environment['OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI'] -ne $key) { throw 'Public SPKI key was not forwarded correctly.' }
    if ($environment['DATABASE_URL'] -ne 'postgresql://existing-secret@localhost/db') { throw 'The service changed the pre-existing database environment value.' }
    if ($environment.Count -ne 3) { throw 'The service forwarded unexpected environment variables.' }

    Set-LicenseTestEnvironment $envPath @('DATABASE_URL=postgresql://secret@localhost/db')
    $emptyEnvironment = New-Object Collections.Specialized.StringDictionary
    Invoke-LicenseConfiguration $method $emptyEnvironment $envPath
    if ($emptyEnvironment.Count -ne 0) { throw 'Absent central-license settings must not add environment variables.' }

    Set-LicenseTestEnvironment $envPath @('OMNIKES_LICENSE_API_URL=http://licenses.omnikes.com', "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI=$key")
    Assert-LicenseConfigurationRejected $method $envPath 'A non-HTTPS license API URL must be rejected.'
    Set-LicenseTestEnvironment $envPath @('OMNIKES_LICENSE_API_URL=https://licenses.omnikes.com')
    Assert-LicenseConfigurationRejected $method $envPath 'An incomplete central-license configuration must be rejected.'
    Set-LicenseTestEnvironment $envPath @('OMNIKES_LICENSE_API_URL=https://licenses.omnikes.com', 'OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI=not-base64')
    Assert-LicenseConfigurationRejected $method $envPath 'A malformed public SPKI key must be rejected.'
    Set-LicenseTestEnvironment $envPath @('OMNIKES_LICENSE_API_URL=https://licenses.omnikes.com', 'OMNIKES_LICENSE_API_URL=https://duplicate.omnikes.com', "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI=$key")
    Assert-LicenseConfigurationRejected $method $envPath 'Duplicate API URL settings must be rejected.'
    Set-LicenseTestEnvironment $envPath @('OMNIKES_LICENSE_API_URL=https://licenses.omnikes.com', "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI=$key", "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI=$key")
    Assert-LicenseConfigurationRejected $method $envPath 'Duplicate public key settings must be rejected.'

    $sourceText = [IO.File]::ReadAllText($source)
    if ([regex]::IsMatch($sourceText, 'env\["DATABASE_URL"\]\s*=')) { throw 'The service must not forward the database URL to Node.js.' }
    if (-not $sourceText.Contains('ApplyCentralLicenseConfiguration(env, Path.Combine(app, ".env"))')) { throw 'The validated configuration method is not connected to the Node.js process environment.' }
    Write-Host 'PASS: Windows service central-license parsing, validation, optional mode, duplicate rejection, and environment isolation.'
}
finally { Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue }
