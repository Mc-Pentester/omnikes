using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

internal static class OmniKesServiceHost
{
    private static void Main()
    {
        ServiceBase.Run(new OmniKesApplicationService());
    }
}

internal sealed class OmniKesApplicationService : ServiceBase
{
    private readonly object logLock = new object();
    private volatile bool stopping;
    private Process server;
    private string installRoot;
    private string programData;
    private string logFile;
    private int appPort;
    private int postgresPort;

    public OmniKesApplicationService()
    {
        ServiceName = "OmniKesApplication";
        CanStop = true;
        CanShutdown = true;
        AutoLog = false;
    }

    protected override void OnStart(string[] args)
    {
        stopping = false;
        installRoot = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory);
        // The service executable is installed in <root>\\installer.
        installRoot = Path.GetFullPath(Path.Combine(installRoot, ".."));
        programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        string dataRoot = Path.Combine(programData, "OmniKes");
        logFile = Path.Combine(dataRoot, "logs", "application-service.log");
        appPort = ReadPort(Path.Combine(dataRoot, "app-port.txt"), 3001, 3099, "application");
        postgresPort = ReadPort(Path.Combine(dataRoot, "postgresql-port.txt"), 5433, 5532, "PostgreSQL");
        ThreadPool.QueueUserWorkItem(delegate { StartAndMonitorServer(); });
        WriteLog("Windows application service started; initialization is running.");
    }

    protected override void OnStop()
    {
        stopping = true;
        Process current = server;
        if (current != null)
        {
            try
            {
                if (!current.HasExited)
                {
                    current.Kill();
                    if (!current.WaitForExit(15000))
                        WriteLog("Node server did not stop within 15 seconds.");
                }
            }
            catch (Exception error) { WriteLog("Node stop warning: " + error); }
            finally { current.Dispose(); server = null; }
        }
        WriteLog("Windows application service stopped.");
    }

    protected override void OnShutdown()
    {
        OnStop();
        base.OnShutdown();
    }

    private void StartAndMonitorServer()
    {
        try
        {
            string app = Path.Combine(installRoot, "app");
            string node = Path.Combine(installRoot, "runtime", "node", "node.exe");
            string serverPath = Path.Combine(app, "server.js");
            string pgReady = Path.Combine(installRoot, "runtime", "postgresql", "bin", "pg_isready.exe");
            string identityPath = Path.Combine(programData, "OmniKes", "license", "installation-identity.dpapi");
            if (!File.Exists(node) || !File.Exists(serverPath) || !File.Exists(pgReady))
                throw new FileNotFoundException("A packaged Node.js, application server, or PostgreSQL readiness component is missing.");
            InstallationIdentity identity = ReadInstallationIdentity(identityPath);
            WriteLog("Waiting for PostgreSQL readiness on 127.0.0.1:" + postgresPort + ".");
            WaitForPostgres(pgReady);
            if (stopping) return;

            ProcessStartInfo start = new ProcessStartInfo();
            start.FileName = node;
            start.Arguments = "\"" + serverPath + "\"";
            start.WorkingDirectory = app;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            var env = start.EnvironmentVariables;
            env.Remove("DATABASE_URL");
            // Preserve Next.js default 0.0.0.0 binding for optional LAN terminals;
            // the desktop WebView2 client still connects through 127.0.0.1.
            env.Remove("HOSTNAME");
            env["NODE_ENV"] = "production";
            string postgresBin = Path.Combine(installRoot, "runtime", "postgresql", "bin");
            env["PATH"] = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "System32") +
                Path.PathSeparator + Path.Combine(installRoot, "runtime", "node") + Path.PathSeparator + postgresBin;
            env["PG_DUMP_PATH"] = Path.Combine(postgresBin, "pg_dump.exe");
            env["PG_RESTORE_PATH"] = Path.Combine(postgresBin, "pg_restore.exe");
            env["ComSpec"] = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "System32", "cmd.exe");
            env["OMNIKES_HOME"] = installRoot;
            env["OMNIKES_DATA_DIR"] = Path.Combine(programData, "OmniKes");
            env["OMNIKES_CACHE_DIR"] = Path.Combine(programData, "OmniKes", "cache");
            env["OMNIKES_LOGS_DIR"] = Path.Combine(programData, "OmniKes", "logs");
            env["OMNIKES_TEMP_DIR"] = Path.Combine(programData, "OmniKes", "temp");
            env["OMNIKES_BACKUP_DIR"] = Path.Combine(programData, "OmniKes", "backups");
            env["OMNIKES_LICENSE_STATE_DIR"] = Path.Combine(programData, "OmniKes", "license-state");
            env["TEMP"] = env["OMNIKES_TEMP_DIR"];
            env["TMP"] = env["OMNIKES_TEMP_DIR"];
            env["OMNIKES_LOG_DIR"] = env["OMNIKES_LOGS_DIR"];
            env["NEXT_CACHE_DIR"] = Path.Combine(programData, "OmniKes", "next-cache");
            env["OMNIKES_INSTALLATION_ID"] = identity.InstallationId;
            env["OMNIKES_INSTALLATION_FINGERPRINT"] = identity.Fingerprint;
            env["OMNIKES_INSTALLATION_SECRET"] = identity.Secret;

            // Read only the two public central-license settings. The .env file also
            // contains the local database password and must never be copied wholesale.
            CentralLicenseConfiguration licenseConfiguration =
                ReadCentralLicenseConfiguration(Path.Combine(app, ".env"));
            if (licenseConfiguration != null)
            {
                env["OMNIKES_LICENSE_API_URL"] = licenseConfiguration.ApiUrl;
                env["OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI"] = licenseConfiguration.PublicKeySpki;
                WriteLog("Central license verification configuration loaded for the application process.");
            }
            else
            {
                env.Remove("OMNIKES_LICENSE_API_URL");
                env.Remove("OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI");
                WriteLog("Central license verification configuration is absent or incomplete; activation will report not configured.");
            }

            env["PORT"] = appPort.ToString();
            env["NODE_OPTIONS"] = "";
            Directory.CreateDirectory(env["OMNIKES_CACHE_DIR"]);
            Directory.CreateDirectory(env["OMNIKES_LOGS_DIR"]);
            Directory.CreateDirectory(env["OMNIKES_TEMP_DIR"]);
            Directory.CreateDirectory(env["OMNIKES_LICENSE_STATE_DIR"]);
            Directory.CreateDirectory(env["NEXT_CACHE_DIR"]);

            Process child = new Process();
            child.StartInfo = start;
            child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) WriteLog(e.Data); };
            child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) WriteLog("ERROR " + e.Data); };
            if (!child.Start()) throw new InvalidOperationException("Node.js application process could not be started.");
            server = child;
            if (stopping)
            {
                try { child.Kill(); } catch { }
                child.Dispose();
                server = null;
                return;
            }
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            WriteLog("Node.js application process started (PID " + child.Id + ") on application port " + appPort + ".");
            child.WaitForExit();
            int exitCode = child.ExitCode;
            child.Dispose();
            server = null;
            if (!stopping)
            {
                WriteLog("Node.js application process exited unexpectedly with code " + exitCode + "; requesting SCM recovery.");
                Environment.Exit(exitCode == 0 ? 1 : exitCode);
            }
        }
        catch (Exception error)
        {
            WriteLog("FATAL application service startup/runtime error: " + error);
            if (!stopping) Environment.Exit(1);
        }
    }

    private static CentralLicenseConfiguration ReadCentralLicenseConfiguration(string envPath)
    {
        if (!File.Exists(envPath)) return null;

        string apiUrl = null;
        string publicKeySpki = null;
        string[] lines = File.ReadAllLines(envPath, Encoding.UTF8);
        foreach (string rawLine in lines)
        {
            string line = rawLine.Trim();
            if (line.Length == 0 || line.StartsWith("#", StringComparison.Ordinal)) continue;
            int separator = line.IndexOf('=');
            if (separator <= 0) continue;

            string name = line.Substring(0, separator).Trim();
            if (name != "OMNIKES_LICENSE_API_URL" &&
                name != "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI") continue;

            string value = line.Substring(separator + 1).Trim();
            if (value.Length >= 2 &&
                ((value[0] == '"' && value[value.Length - 1] == '"') ||
                 (value[0] == '\'' && value[value.Length - 1] == '\'')))
                value = value.Substring(1, value.Length - 2);

            if (name == "OMNIKES_LICENSE_API_URL") apiUrl = value;
            else publicKeySpki = value;
        }

        Uri parsedUrl;
        if (String.IsNullOrWhiteSpace(apiUrl) ||
            !Uri.TryCreate(apiUrl, UriKind.Absolute, out parsedUrl) ||
            (parsedUrl.Scheme != Uri.UriSchemeHttps && parsedUrl.Scheme != Uri.UriSchemeHttp) ||
            String.IsNullOrWhiteSpace(publicKeySpki)) return null;

        try
        {
            byte[] keyBytes = Convert.FromBase64String(publicKeySpki);
            if (keyBytes.Length < 32) return null;
        }
        catch (FormatException) { return null; }

        return new CentralLicenseConfiguration(apiUrl, publicKeySpki);
    }

    private sealed class CentralLicenseConfiguration
    {
        public readonly string ApiUrl;
        public readonly string PublicKeySpki;

        public CentralLicenseConfiguration(string apiUrl, string publicKeySpki)
        {
            ApiUrl = apiUrl;
            PublicKeySpki = publicKeySpki;
        }
    }

    private void WaitForPostgres(string pgReady)
    {
        DateTime deadline = DateTime.UtcNow.AddSeconds(60);
        while (!stopping && DateTime.UtcNow < deadline)
        {
            ProcessStartInfo check = new ProcessStartInfo();
            check.FileName = pgReady;
            check.Arguments = "-h 127.0.0.1 -p " + postgresPort + " -t 2";
            check.UseShellExecute = false;
            check.CreateNoWindow = true;
            check.WindowStyle = ProcessWindowStyle.Hidden;
            check.RedirectStandardOutput = true;
            check.RedirectStandardError = true;
            using (Process probe = Process.Start(check))
            {
                if (probe != null && probe.WaitForExit(5000) && probe.ExitCode == 0) return;
                if (probe != null && !probe.HasExited) { try { probe.Kill(); } catch { } }
            }
            Thread.Sleep(1000);
        }
        if (!stopping) throw new System.TimeoutException("PostgreSQL did not become ready within 60 seconds.");
    }

    private static int ReadPort(string path, int minimum, int maximum, string name)
    {
        if (!File.Exists(path)) throw new FileNotFoundException("OmniKes " + name + " port configuration is missing.", path);
        int value;
        if (!Int32.TryParse(File.ReadAllText(path).Trim(), out value) || value < minimum || value > maximum)
            throw new InvalidOperationException("OmniKes " + name + " port is outside its reserved range.");
        return value;
    }

    private static InstallationIdentity ReadInstallationIdentity(string path)
    {
        if (!File.Exists(path))
            throw new FileNotFoundException("The existing protected installation identity is missing. No replacement identity was generated.", path);
        byte[] protectedBytes = File.ReadAllBytes(path);
        byte[] plainBytes = ProtectedData.Unprotect(protectedBytes, null, DataProtectionScope.LocalMachine);
        string[] lines = Encoding.UTF8.GetString(plainBytes).Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
        if (lines.Length != 4 || lines[0] != "v1" ||
            !Regex.IsMatch(lines[1], "^[0-9a-fA-F-]{36}$") ||
            !Regex.IsMatch(lines[2], "^[A-Za-z0-9_-]{40,100}$") ||
            !Regex.IsMatch(lines[3], "^[A-Za-z0-9_-]{40,100}$"))
            throw new InvalidOperationException("The existing protected installation identity is invalid. No replacement identity was generated.");
        return new InstallationIdentity(lines[1], lines[2], lines[3]);
    }

    private void WriteLog(string message)
    {
        try
        {
            lock (logLock)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(logFile));
                File.AppendAllText(logFile, "[" + DateTime.Now.ToString("o") + "] " + message + Environment.NewLine, Encoding.UTF8);
            }
        }
        catch { }
    }

    private sealed class InstallationIdentity
    {
        public readonly string InstallationId;
        public readonly string Fingerprint;
        public readonly string Secret;
        public InstallationIdentity(string id, string fingerprint, string secret)
        {
            InstallationId = id;
            Fingerprint = fingerprint;
            Secret = secret;
        }
    }
}
