using System;
using System.Collections.Specialized;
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
            // The service process does not load app/.env itself. Forward only the two
            // public central-license settings; never import database credentials/secrets.
            env.Remove("OMNIKES_LICENSE_API_URL");
            env.Remove("OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI");
            ApplyCentralLicenseConfiguration(env, Path.Combine(app, ".env"));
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

    private static void ApplyCentralLicenseConfiguration(StringDictionary environment, string envPath)
    {
        if (!File.Exists(envPath))
            throw new FileNotFoundException("OmniKes application environment file is missing.", envPath);

        string apiUrl = null;
        string publicKeySpki = null;
        // StreamReader detects UTF BOMs; strip any residual marker defensively.
        using (StreamReader reader = new StreamReader(envPath, Encoding.UTF8, true))
        {
            string rawLine;
            while ((rawLine = reader.ReadLine()) != null)
            {
                string line = rawLine.Trim().TrimStart((char)0xFEFF).Trim();
                if (line.Length == 0 || line.StartsWith("#", StringComparison.Ordinal)) continue;
                int separator = line.IndexOf('=');
                if (separator <= 0) continue;

                string key = line.Substring(0, separator).Trim().TrimStart((char)0xFEFF);
                if (key != "OMNIKES_LICENSE_API_URL" &&
                    key != "OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI") continue;

                string value = line.Substring(separator + 1).Trim().TrimStart((char)0xFEFF).Trim();
                if (value.Length >= 2 && value[0] == '"' && value[value.Length - 1] == '"')
                    value = value.Substring(1, value.Length - 2).Trim();
                else if (value.Length >= 2 && value[0] == (char)39 && value[value.Length - 1] == (char)39)
                    value = value.Substring(1, value.Length - 2).Trim();

                if (key == "OMNIKES_LICENSE_API_URL")
                {
                    if (apiUrl != null) throw new InvalidOperationException("Duplicate central license API URL configuration.");
                    apiUrl = value;
                }
                else
                {
                    if (publicKeySpki != null) throw new InvalidOperationException("Duplicate central license public key configuration.");
                    publicKeySpki = value;
                }
            }
        }

        bool hasApiUrl = !String.IsNullOrWhiteSpace(apiUrl);
        bool hasPublicKey = !String.IsNullOrWhiteSpace(publicKeySpki);
        if (!hasApiUrl && !hasPublicKey) return; // Central licensing remains optional for local-first installations.
        if (!hasApiUrl || !hasPublicKey)
            throw new InvalidOperationException("Central license configuration is incomplete; both the HTTPS API URL and Ed25519 public key are required.");

        string normalizedApiUrl = apiUrl.Trim().Trim((char)0xFEFF).Trim().Trim('"').Trim((char)39).Trim();
        if (!normalizedApiUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            int firstCharacter = normalizedApiUrl.Length == 0 ? -1 : (int)normalizedApiUrl[0];
            throw new InvalidOperationException("Central license API URL must begin with the HTTPS scheme (value length: " +
                normalizedApiUrl.Length + ", first character code: " + firstCharacter + ").");
        }
        Uri parsedUrl;
        if (!Uri.TryCreate(normalizedApiUrl, UriKind.Absolute, out parsedUrl))
            throw new InvalidOperationException("Central license API URL is not a valid absolute URL.");
        if (!String.Equals(parsedUrl.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Central license API URL scheme mismatch after HTTPS prefix validation (parsed scheme: '" +
                parsedUrl.Scheme + "').");
        if (!String.IsNullOrEmpty(parsedUrl.UserInfo))
            throw new InvalidOperationException("Central license API URL must not contain embedded credentials.");

        byte[] keyBytes;
        try { keyBytes = Convert.FromBase64String(publicKeySpki); }
        catch (FormatException)
        {
            throw new InvalidOperationException("Central license Ed25519 public key is not valid base64 SPKI.");
        }
        if (keyBytes.Length != 44 || Convert.ToBase64String(keyBytes) != publicKeySpki)
            throw new InvalidOperationException("Central license Ed25519 public key must be a canonical base64-encoded 44-byte SPKI key.");

        environment["OMNIKES_LICENSE_API_URL"] = parsedUrl.AbsoluteUri.TrimEnd('/');
        environment["OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI"] = publicKeySpki;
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
