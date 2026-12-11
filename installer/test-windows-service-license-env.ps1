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
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $serviceAssembly)) {
        throw 'Could not compile the Windows service for its configuration regression test.'
    }
    [Reflection.Assembly]::LoadFrom($serviceAssembly) | Out-Null

    $serviceType = [AppDomain]::CurrentDomain.GetAssemblies() |
        ForEach-Object { $_.GetType('OmniKesApplicationService', $false) } |
        Where-Object { $_ -ne $null } |
        Select-Object -First 1
    if (-not $serviceType) { throw 'OmniKesApplicationService type was not loaded.' }

    $method = $serviceType.GetMethod(
        'ReadCentralLicenseConfiguration',
        [Reflection.BindingFlags]::NonPublic -bor [Reflection.BindingFlags]::Static
    )
    if (-not $method) { throw 'Central license .env reader was not found.' }

    function Invoke-LicenseConfigurationReader([Reflection.MethodInfo]$Reader, [string]$Path) {
        $arguments = New-Object object[] 1
        $arguments[0] = [string]$Path
        return $Reader.Invoke($null, $arguments)
    }

    $envPath = Join-Path $tempRoot 'app.env'
    $key = [Convert]::ToBase64String([byte[]](0..63))
    @(
        '# generated installer environment'
        'DATABASE_URL=postgresql://local-user:must-not-be-forwarded@127.0.0.1:5433/omnikes'
        'OMNIKES_LICENSE_API_URL="https://licenses.omnikes.com"'
        "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI='$key'"
    ) | Set-Content -Path $envPath -Encoding UTF8

    $configuration = (Invoke-LicenseConfigurationReader $method $envPath)
    if (-not $configuration) { throw 'Valid central-license configuration was rejected.' }
    if ($configuration.ApiUrl -ne 'https://licenses.omnikes.com') { throw 'API URL was not parsed correctly.' }
    if ($configuration.PublicKeySpki -ne $key) { throw 'Public SPKI key was not parsed correctly.' }

    Set-Content -Path $envPath -Value @(
        'DATABASE_URL=postgresql://secret@localhost/db'
        'OMNIKES_LICENSE_API_URL=file:///not-allowed'
        "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI=$key"
    ) -Encoding UTF8
    if ($method.Invoke($null, @($envPath))) { throw 'A non-HTTP(S) license API URL must be rejected.' }

    Set-Content -Path $envPath -Value 'OMNIKES_LICENSE_API_URL=https://licenses.omnikes.com' -Encoding UTF8
    if ($method.Invoke($null, @($envPath))) { throw 'An incomplete central-license configuration must be rejected.' }

    Set-Content -Path $envPath -Value @(
        'OMNIKES_LICENSE_API_URL=https://licenses.omnikes.com'
        'OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI=not-base64'
    ) -Encoding UTF8
    if ($method.Invoke($null, @($envPath))) { throw 'A malformed public SPKI key must be rejected.' }

    $sourceText = [IO.File]::ReadAllText($source)
    if ([regex]::IsMatch($sourceText, 'env\["DATABASE_URL"\]\s*=')) {
        throw 'The service must not forward the database URL to Node.js.'
    }
    if (-not [regex]::IsMatch($sourceText, 'env\["OMNIKES_LICENSE_API_URL"\]\s*=\s*licenseConfiguration\.ApiUrl') -or
        -not [regex]::IsMatch($sourceText, 'env\["OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI"\]\s*=\s*licenseConfiguration\.PublicKeySpki')) {
        throw 'The service must forward both validated central-license settings to Node.js.'
    }

    Write-Host 'PASS: Windows service central-license configuration parsing and process environment contract.'
}
finally {
    Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
