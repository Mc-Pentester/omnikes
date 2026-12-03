/**
 * Verification test for Windows launcher configuration and PostgreSQL startup.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

describe('Windows Launcher Verification', () => {
  it('should pass the release version to Inno Setup from the resolved package version', () => {
    const packaging = readFileSync(path.join(root, 'scripts', 'package-windows.ps1'), 'utf8');
    expect(packaging).toContain('& $iscc "/DMyAppVersion=$appVersion" "installer\\OmniKes.iss"');
    expect(packaging).toContain('Write-Host "Packaging OmniKes application version: $appVersion"');
  });

  const root = process.cwd();
  const installerPath = path.join(root, 'installer');
  const launcherPath = path.join(installerPath, 'OmniKesLauncher.cmd');
  const runtimeInstallerPath = path.join(installerPath, 'install-runtime.cjs');
  const recoveryScriptPath = path.join(installerPath, 'ensure-postgres-service.ps1');
  const issPath = path.join(installerPath, 'OmniKes.iss');
  const uninstall = readFileSync(path.join(installerPath, 'uninstall-runtime.ps1'), 'utf8');

  it('should provide the native omnikes.exe launcher source', () => {
    const source = readFileSync(path.join(installerPath, 'OmniKesLauncher.cs'), 'utf8');
    expect(source).toContain('omnikes-logo.jpeg');
    expect(source).toContain('new Bitmap(sourceLogo)');
    expect(source).toContain('mark.Image == null');
    expect(source).toContain('PictureBoxSizeMode.Zoom');
    expect(existsSync(path.join(root, 'public', 'branding', 'omnikes-logo.jpeg'))).toBe(true);
    expect(source).toContain('ReadApplicationUrl');
    expect(source).toContain('application');
    expect(source).toContain('app-port.txt');
    expect(source).not.toContain('127.0.0.1:3000');
    expect(source).not.toContain('localhost:3000');
    expect(source).toContain('MessageBox.Show');
    expect(source).toContain('using Microsoft.Web.WebView2.WinForms;');
    expect(source).toContain('new WebView2()');
    expect(source).toContain('CoreWebView2Environment.CreateAsync');
    expect(source).toContain('browser.CoreWebView2.Navigate(appUrl)');
    expect(source).toContain('AreDevToolsEnabled = false');
    expect(source).toContain('WebView2');
    expect(source).toContain('new ServiceController("OmniKesApplication")');
    expect(source).toContain('StartApplicationService');
    expect(source).not.toContain('ProtectedData.Unprotect');
    const serviceHost = readFileSync(path.join(installerPath, 'OmniKesService.cs'), 'utf8');
    const serviceProvisioning = readFileSync(path.join(installerPath, 'ensure-application-service.ps1'), 'utf8');
    expect(serviceHost).toContain('ProtectedData.Unprotect');
    expect(serviceHost).toContain('OMNIKES_INSTALLATION_SECRET');
    expect(serviceHost).toContain('DataProtectionScope.LocalMachine');
    expect(serviceHost).toContain('env.Remove("HOSTNAME")');
    expect(serviceHost).not.toContain('env["HOSTNAME"] = "127.0.0.1"');
    expect(serviceHost).toContain('env["TEMP"] = env["OMNIKES_TEMP_DIR"]');
    expect(serviceHost).toContain('env["TMP"] = env["OMNIKES_TEMP_DIR"]');
    expect(serviceHost).toContain('OMNIKES_BACKUP_DIR');
    expect(serviceHost).toContain('OMNIKES_LICENSE_STATE_DIR');
    expect(serviceProvisioning).toContain("Join-Path $dataRoot 'license-state'");
    expect(serviceHost).toContain('Directory.CreateDirectory(env["OMNIKES_LICENSE_STATE_DIR"])');
    expect(serviceProvisioning).toContain('${serviceAccount}:(OI)(CI)(RX)');
    expect(serviceHost).toContain('PG_DUMP_PATH');
    expect(serviceHost).toContain('PG_RESTORE_PATH');
    expect(serviceProvisioning).toContain("Join-Path $dataRoot 'backups'");
    const backupRoute = readFileSync(path.join(root, 'src', 'app', 'api', 'backup', 'route.ts'), 'utf8');
    expect(backupRoute).toContain('process.env.OMNIKES_TEMP_DIR');
    const centralLicense = readFileSync(path.join(root, 'src', 'services', 'central-license.service.ts'), 'utf8');
    const instrumentation = readFileSync(path.join(root, 'src', 'instrumentation.ts'), 'utf8');
    expect(centralLicense).toContain('isClockRollbackDetected');
    expect(centralLicense).toContain('centralLicenseLastObservedAt');
    expect(instrumentation).toContain('startCentralLicenseClockMonitor');
    const runtimeInstaller = readFileSync(path.join(installerPath, 'install-runtime.cjs'), 'utf8');
    expect(runtimeInstaller).toContain("const icacls = path.join(systemRoot, 'System32', 'icacls.exe')");
    expect(runtimeInstaller).toContain("'/inheritance:r'");
    expect(runtimeInstaller).toContain("'*S-1-5-32-544:(R)'");
    const packaging = readFileSync(path.join(root, 'scripts', 'package-windows.ps1'), 'utf8');
    expect(serviceProvisioning).toContain('NT SERVICE\\OmniKesApplication');
    expect(serviceProvisioning).toContain('LCRPLO');
    const serviceDacl = serviceProvisioning.match(/\$serviceDacl\s*=\s*'([^']+)'/)?.[1] ?? '';
    expect(serviceDacl).toContain('(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)');
    expect(serviceDacl).toContain('(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)');
    expect(serviceDacl).toContain('(A;;LCRPLO;;;BU)');
    expect(serviceDacl).not.toMatch(/\(A;;[^)]*RPWP[^)]*;;;BU\)/);
    expect(serviceProvisioning).toContain('${serviceAccount}:(OI)(CI)(RX)');
    expect(serviceProvisioning).toContain('legacyBackupDir');
    expect(serviceProvisioning).toContain('Get-FileHash');
    expect(serviceProvisioning).toContain('Copy-Item -LiteralPath');
    expect(serviceProvisioning).toContain('installation-identity.dpapi');
    expect(serviceProvisioning).toContain("app\\.env");
    expect(packaging).toContain('OmniKesService.cs');
    expect(packaging).toContain('/reference:System.ServiceProcess.dll');
    expect(packaging).not.toContain('Copy-Item "installer\\OmniKesService.cs"');
    expect(packaging).not.toContain('Copy-Item "installer\\OmniKesLauncher.cmd"');
    expect(packaging).toContain('target:winexe');
    expect(packaging).toContain('omnikes.exe');
    expect(packaging).toContain('public/branding/omnikes-logo.jpeg');
    expect(packaging).toContain('Copy-Item $logoSource $logoTarget -Force');
    expect(packaging).toContain('$jpegVerifier = Join-Path $PSScriptRoot "verify-jpeg-dimensions.cjs"');
    expect(packaging).toContain('node $jpegVerifier --self-test');
    expect(packaging).toContain('node $jpegVerifier $logoTarget');
    expect(packaging).not.toContain('System.Drawing.Image');
    const jpegVerifierPath = path.join(root, 'scripts', 'verify-jpeg-dimensions.cjs');
    expect(existsSync(jpegVerifierPath)).toBe(true);
    const jpegVerifier = readFileSync(jpegVerifierPath, 'utf8');
    expect(jpegVerifier).toContain('width < 1000 || height < 400');
    expect(jpegVerifier).toContain('1000x400 pixels');
    expect(jpegVerifier).toContain('JPEG dimension parser self-tests: PASS');
    expect(packaging).toContain('Microsoft.Web.WebView2');
    expect(packaging).toContain('MicrosoftEdgeWebView2RuntimeInstallerX64.exe');
    expect(packaging).not.toContain('Copy-Item "installer\\ensure-postgres-service.ps1" $installer -Force');
    expect(packaging).not.toContain('Copy-Item "installer\\prepare-user-env.cjs" $installer -Force');
    expect(packaging).not.toContain('Copy-Item "installer\\install-runtime.cmd" $installer -Force');
    expect(readFileSync(path.join(installerPath, 'OmniKesService.cs'), 'utf8')).toContain('pg_isready.exe');
    expect(packaging).toContain('WebView2Loader.dll');
    expect(packaging).toContain('$nodeVersion = "22.22.2"');
    expect(packaging).toContain('node-v$nodeVersion-win-x64');
    expect(packaging).toContain('$packagedNodeVersion -ne "v$nodeVersion"');
  });

  it('should package the application as a protected Windows service', () => {
    const installer = readFileSync(issPath, 'utf8');
    const serviceHost = readFileSync(path.join(installerPath, 'OmniKesService.cs'), 'utf8');
    const provisioning = readFileSync(path.join(installerPath, 'ensure-application-service.ps1'), 'utf8');
    expect(installer).toContain('ensure-application-service.ps1');
    expect(serviceHost).toContain('ServiceBase.Run');
    expect(serviceHost).toContain('DataProtectionScope.LocalMachine');
    expect(provisioning).toContain('NT SERVICE\\OmniKesApplication');
    expect(provisioning).toContain('LCRPLO');
    expect(provisioning).toContain('installation-identity.dpapi');
  });

  it('should have OmniKesLauncher.cmd as the hidden internal startup helper', () => {
    expect(existsSync(launcherPath)).toBe(true);
  });

  it('should configure OMNIKES_HOME correctly', () => {
    const helper = readFileSync(launcherPath, 'utf8');
    expect(helper).toContain('OMNIKES_HOME=%~dp0..');
    expect(helper).toContain('native WebView2 window');
    expect(helper).toContain('set "DATABASE_URL="');
    expect(helper).not.toContain('start "" "http://127.0.0.1:3000"');
  });

  it('should create user-writable directories and initialize logging first', () => {
    const content = readFileSync(launcherPath, 'utf8');
    expect(content).toContain('OMNIKES_DATA_DIR=%LOCALAPPDATA%');
    expect(content).toContain('OMNIKES_CACHE_DIR');
    expect(content.indexOf('set "LOG_FILE=')).toBeLessThan(content.indexOf('Preparing user-writable environment'));
  });

  it('should detect an existing application instance', () => {
    const helper = readFileSync(launcherPath, 'utf8');
    expect(helper).toContain(':%APP_PORT%');
    expect(helper).toContain("$j.application -eq 'OmniKes'");
    expect(helper).toContain('APP_PORT_FILE=%ProgramData%\\OmniKes\\app-port.txt');
  });

  it('should verify the packaged PostgreSQL readiness executable', () => {
    const content = readFileSync(launcherPath, 'utf8');
    expect(content).toContain('runtime\\postgresql\\bin\\pg_isready.exe');
    expect(content).toContain('SERVICE_RECOVERY=%OMNIKES_HOME%\\installer\\ensure-postgres-service.ps1');
    expect(content).toContain('powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SERVICE_RECOVERY%"');
    expect(content).toContain('PostgreSQL service recovery failed');
    expect(content).not.toContain('sc.exe query OmniKesPostgreSQL');
    expect(content).not.toContain('sc.exe start OmniKesPostgreSQL');
    expect(content).toContain(':postgres_wait');
    expect(content).toContain('PG_PORT_FILE=%ProgramData%\\OmniKes\\postgresql-port.txt');
    expect(content).toContain('APP_PORT_FILE=%ProgramData%\\OmniKes\\app-port.txt');
    expect(content).toContain('-p %PG_PORT%');
    expect(content).not.toContain('-p 5432');
  });

  it('should use the persisted application port in the Windows lifecycle test', () => {
    const lifecycle = readFileSync(path.join(root, 'scripts', 'test-windows-installer-lifecycle.ps1'), 'utf8');
    const health = readFileSync(path.join(root, 'src', 'app', 'api', 'health', 'route.ts'), 'utf8');
    expect(lifecycle).toContain("app-port.txt");
    expect(lifecycle).toContain('$script:baseUrl = "http://127.0.0.1:$appPort"');
    expect(lifecycle).not.toContain('127.0.0.1:3000');
    expect(health).toContain("application: 'OmniKes'");
  });

  it('should wait for application health', () => {
    const helper = readFileSync(launcherPath, 'utf8');
    expect(helper).toContain('%APP_HEALTH_URL%');
    expect(helper).toContain('/api/health');
  });

  it('should resolve the installer parent directory before invoking the runtime installer', () => {
    const content = readFileSync(path.join(installerPath, 'install-runtime.cmd'), 'utf8');
    expect(content).toContain('OMNIKES_HOME=%~dp0..');
    expect(content).toContain('%OMNIKES_HOME%\\runtime\\node\\node.exe');
    expect(content).toContain('%OMNIKES_HOME%\\installer\\install-runtime.cjs');
  });

  it('should register, start, and verify the PostgreSQL Windows service during installation', () => {
    const content = readFileSync(runtimeInstallerPath, 'utf8');
    expect(content).toContain("['register', '-D', data, '-N', serviceName, '-S', 'auto'");
    expect(content).toContain("['start', serviceName]");
    expect(content).toContain("['config', serviceName, 'start=', 'delayed-auto']");
    expect(content).toContain("['failure', serviceName, 'reset=', '86400', 'actions=', 'restart/5000/restart/15000/restart/30000']");
    expect(content).toContain('waitForPostgres(password, port)');
    expect(content).toContain('serviceState()');
  });

  it('should avoid an existing PostgreSQL listener on port 5432 by selecting and persisting a dedicated port', () => {
    const runtime = readFileSync(runtimeInstallerPath, 'utf8');
    expect(runtime).toContain('programDataArg');
    expect(runtime).toContain('const minPort = 5433');
    expect(runtime).toContain('const maxPort = 5532');
    expect(runtime).toContain('const minAppPort = 3001');
    expect(runtime).toContain('const maxAppPort = 3099');
    expect(runtime).toContain('function chooseAppPort()');
    expect(runtime).toContain('app-port.txt');
    expect(runtime).toContain('function securePasswordFile()');
    expect(runtime).toContain('icacls.exe');
    expect(runtime).toContain("'/inheritance:r'");
    expect(runtime).toContain("'/grant:r'");
    expect(runtime).toContain("execFileSync('netstat.exe'");
    expect(runtime).toContain('function choosePort()');
    expect(runtime).toContain("String(port) + '\\n'");
    expect(runtime).toContain('String(targetPort)');
    expect(runtime).not.toContain('const port = 5432');
    expect(runtime).toContain("'@127.0.0.1:' + port + '/' + dbName");
  });

  it('should require the PostgreSQL readiness binary during packaging', () => {
    const content = readFileSync(path.join(root, 'scripts', 'prepare-embedded-postgres.ts'), 'utf8');
    expect(content).toContain("'pg_isready.exe'");
  });


  it('should use one shared tenant RBAC catalog in registration and offline Windows bootstrap', () => {
    const catalog = JSON.parse(readFileSync(path.join(root, 'config', 'rbac-catalog.json'), 'utf8')) as {
      permissionCodes: string[];
      standardRoles: Array<{ name: string; permissionCodes: string[] | null }>;
    };
    const roleService = readFileSync(path.join(root, 'src', 'lib', 'rbac', 'standard-organization-roles.ts'), 'utf8');
    const registration = readFileSync(path.join(root, 'src', 'services', 'registration.service.ts'), 'utf8');
    const initializer = readFileSync(path.join(installerPath, 'initialize-rbac.cjs'), 'utf8');
    const packaging = readFileSync(path.join(root, 'scripts', 'package-windows.ps1'), 'utf8');
    expect(catalog.standardRoles).toHaveLength(14);
    expect(catalog.permissionCodes.length).toBeGreaterThan(0);
    expect(roleService).toContain("../../../config/rbac-catalog.json");
    expect(registration).toContain('provisionStandardOrganizationRoles');
    expect(initializer).toContain("rbac-catalog.json");
    expect(packaging).toContain('config\\rbac-catalog.json');
    expect(new Set(catalog.permissionCodes).size).toBe(catalog.permissionCodes.length);
  });


  it('should keep Haiti registration defaults while allowing a configurable organization currency', () => {
    const registrationPage = readFileSync(path.join(root, 'src', 'app', 'register', 'page.tsx'), 'utf8');
    const validation = readFileSync(path.join(root, 'src', 'lib', 'validation.ts'), 'utf8');
    const service = readFileSync(path.join(root, 'src', 'services', 'registration.service.ts'), 'utf8');
    expect(registrationPage).toContain("useState('HT')");
    expect(registrationPage).toContain("useState('HTG')");
    expect(registrationPage).toContain("useState('fr-HT')");
    expect(registrationPage).toContain("useState('America/Port-au-Prince')");
    expect(validation).toContain("country: z.string().trim().length(2).default('HT')");
    expect(validation).toContain("currency: z.string().default('USD')");
    expect(validation).toContain("currency: z.string().trim().min(3).max(12)");
    expect(validation).toContain("locale: z.string().trim().min(2).max(20).default('fr-HT')");
    expect(validation).toContain("timezone: z.string().trim().min(1).max(100).default('America/Port-au-Prince')");
    expect(service).toContain('country,');
    expect(service).toContain('currency,');
    expect(service).toContain('locale,');
    expect(service).toContain('locale, timezone, taxEnabled = false, taxRate = 0 }');
    expect(service).toContain('taxEnabled,');
    expect(service).toContain('taxRate: taxRate / 100');
  });

  it('should retain the first-launch environment preparation script', () => {
    expect(existsSync(path.join(installerPath, 'prepare-user-env.cjs'))).toBe(true);
  });

  it('should recover PostgreSQL without depending on localized Windows service output', () => {
    const recovery = readFileSync(recoveryScriptPath, 'utf8');
    expect(recovery).toContain("Get-Service -Name $serviceName");
    for (const state of ['Running', 'Stopped', 'StartPending', 'StopPending']) expect(recovery).toContain(state);
    expect(recovery).toContain('Start-Service -Name $serviceName');
    expect(recovery).toContain('existing database files are preserved');
  });

  it('should configure automatic launch at Windows sign-in and remove it on uninstall', () => {
    const content = readFileSync(issPath, 'utf8');
    expect(content).toContain('[Registry]');
    expect(content).toContain('ValueName: "OmniKes"');
    expect(content).toContain('Flags: uninsdeletevalue');
  });

  it('should retain the Inno Setup launcher and runtime installation configuration', () => {
    const content = readFileSync(issPath, 'utf8');
    expect(content).toContain('installer\\omnikes.exe');
    expect(content).toContain('runtime\\node\\node.exe');
    expect(content).toContain('install-runtime.cjs');
    expect(content).not.toContain('install-runtime.cmd');
    expect(content).toContain('procedure CurStepChanged(CurStep: TSetupStep)');
    expect(content).toContain('if ResultCode <> 0 then');
    expect(content).toContain('--program-data-dir');
    expect(content).toContain('postgresql-port.txt');
    expect(content).toContain('app-port.txt');
    expect(content).toContain('MicrosoftEdgeWebView2RuntimeInstallerX64.exe');
    expect(content).toContain("'/silent /install'");
    expect(content).toContain('WebView2');
    expect(content).toContain('ewWaitUntilTerminated');
    expect(content).toContain('RaiseException');
    expect(content).toContain('omnikes.exe');
    expect(content).toContain('{autoprograms}');
    expect(content).toContain('PrivilegesRequired=admin');
  });
  
  it('should support in-place reinstall without replacing local configuration or PostgreSQL data', () => {
    const installer = readFileSync(issPath, 'utf8');
    const runtime = readFileSync(runtimeInstallerPath, 'utf8');
    expect(installer).toContain('AppId={{A2F77B5A-7D0E-4B15-9B8A-0A9B6E6A5C11}}');
    expect(installer).toContain('Excludes: ".env, .env.*"');
    expect(installer).toContain('{commonappdata}\\OmniKes\\postgresql-data');
    expect(installer).toContain('function InitializeUninstall(): Boolean;');
    expect(installer).toContain('uninstall-runtime.ps1');
    expect(installer).toContain('ResultCode <> 0');
    expect(installer).toContain('[UninstallDelete]');
    expect(installer).toContain('Type: filesandordirs; Name: "{app}\\app"');
    expect(installer).toContain('Type: filesandordirs; Name: "{app}\\runtime"');
    expect(installer).toContain('Type: filesandordirs; Name: "{app}\\installer"');
    expect(installer).toContain("ProgramData is preserved by default and deleted only after the user's explicit double confirmation.");
    expect(installer).toContain('UninstallSilent()');
    expect(installer).toContain('MB_YESNO or MB_DEFBUTTON2');
    expect(installer).toContain('CONFIRMATION DÉFINITIVE');
    expect(installer).toContain("CleanupArguments := CleanupArguments + ' -DeleteData'");
    expect(uninstall).toContain('[switch]$DeleteData');
    expect(uninstall).toContain('Remove-Item -LiteralPath $dataRoot -Recurse -Force');
    expect(uninstall).toContain('User chose to keep ProgramData');
    expect(uninstall).toContain('User explicitly selected deletion');
    expect(runtime).toContain("const programDataArg = process.argv.indexOf('--program-data-dir')");
    expect(runtime).toContain("const omniKesDataDir = path.join(programDataDir, 'OmniKes')");
    expect(runtime).toContain("const data = path.join(omniKesDataDir, 'postgresql-data')");
    expect(runtime).toContain("const portFile = path.join(omniKesDataDir, 'postgresql-port.txt')");
    expect(runtime).toContain("const dbPasswordFile = path.join(omniKesDataDir, '.omnikes-pg-password')");
    expect(runtime).toContain("const legacyDbPasswordFile = path.join(data, '.omnikes-pg-password')");
    expect(runtime).toContain('fs.renameSync(legacyDbPasswordFile, dbPasswordFile)');
    expect(runtime).toContain('const remainingEntries = fs.readdirSync(data)');
    expect(runtime).toContain('Refusing to delete or overwrite these files.');
    expect(runtime).not.toContain("const dbPasswordFile = path.join(data, '.omnikes-pg-password')");
    expect(runtime).toContain("if (exists(path.join(data, 'PG_VERSION')))");
    expect(runtime).toContain("if (!exists(envPath))");
    expect(runtime).toContain("if (!state)");
    expect(uninstall).toContain("Get-Service -Name 'OmniKesPostgreSQL'");
    expect(uninstall).toContain('& "$env:SystemRoot\\System32\\sc.exe" delete OmniKesPostgreSQL | Out-Null');
    expect(uninstall).toContain("WaitForStatus");
    expect(uninstall).toContain('ProgramData was left untouched');
    expect(uninstall).toContain('Remove-Item -LiteralPath $dataRoot -Recurse -Force -ErrorAction Stop');
    expect(uninstall).toContain("$dataRoot -ine (Join-Path $programDataRoot 'OmniKes')");
    expect(uninstall).toContain("$InstallRoot 'app\\server.js'");
    expect(runtime).toContain("run(process.execPath, [prismaCli, 'migrate', 'deploy', '--schema', schema], { ...process.env, DATABASE_URL: url }, app)");
  });


  it('pins the patched Effect release required by the Prisma production dependency tree', () => {
    const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    const packageLock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    expect(packageJson.overrides?.effect).toBe('3.22.1');
    expect(packageLock.packages?.['node_modules/effect']?.version).toBe('3.22.1');
  });

  it('should verify a pre-migration backup of an existing database before applying Prisma migrations', () => {
    const runtime = readFileSync(runtimeInstallerPath, 'utf8');
    const backupStart = runtime.indexOf("if (dbExists === '1')");
    const migrationStart = runtime.indexOf("writeLog('Applying packaged Prisma migrations.')");
    expect(backupStart).toBeGreaterThan(-1);
    expect(migrationStart).toBeGreaterThan(backupStart);
    const backup = runtime.slice(backupStart, migrationStart);
    expect(backup).toContain("pg('pg_dump')");
    expect(backup).toContain("pg('pg_restore')");
    expect(backup).toContain("'-Fc'");
    expect(backup).toContain("'--list'");
    expect(backup).toContain('fs.statSync(temporaryBackup).size === 0');
    expect(backup).toContain('fs.renameSync(temporaryBackup, backupFile)');
    expect(backup).toContain('Refusing to apply migrations.');
    expect(backup).toContain('PRE-MIGRATION BACKUP FAILED');
  });

  it('should allow first-store creation without optional email and preserve actionable API errors', () => {
    const onboarding = readFileSync(path.join(root, 'src', 'app', 'onboarding', 'page.tsx'), 'utf8');
    const storeApi = readFileSync(path.join(root, 'src', 'app', 'api', 'stores', 'route.ts'), 'utf8');
    const validation = readFileSync(path.join(root, 'src', 'lib', 'validation.ts'), 'utf8');
    expect(onboarding).toContain("method: 'POST'");
    expect(onboarding).toContain('name,');
    expect(onboarding).toContain('code,');
    expect(onboarding).not.toContain("email: ''");
    expect(onboarding).toContain('errorData?.error');
    expect(storeApi).toContain("requirePermission(request, 'store.create')");
    expect(storeApi).toContain('storeSchema.parse');
    expect(validation).toContain('email: z.string().email().optional()');
  });

  it('should guide the first administrator to create the first store instead of showing a dead end', () => {
    const page = readFileSync(path.join(root, 'src', 'app', 'page.tsx'), 'utf8');
    expect(page).toContain('Votre premier magasin reste à configurer');
    expect(page).toContain("router.push('/onboarding')");
    expect(page).toContain('Configurer mon premier magasin');
  });

  it('should persist PostgreSQL runtime failure details for installer diagnostics', () => {
    const runtime = readFileSync(runtimeInstallerPath, 'utf8');
    const installer = readFileSync(issPath, 'utf8');
    expect(runtime).toContain("path.join(omniKesDataDir, 'logs', 'runtime-install.log')");
    expect(runtime).toContain('function writeLog(message)');
    expect(runtime).toContain('COMMAND FAILED:');
    expect(runtime).toContain('RBAC permission catalogue initialization completed.');
    expect(installer).toContain('runtime-install.log');
  });
});