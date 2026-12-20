// Compiled once at setup with the absolute path of the Node runtime running setup.
// The SDK needs an executable and real stdio handles on Windows. Never use a shell.
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;

internal static class ClaudeCageLauncher {
    private const string Node = @"__T3HOST_NODE_PATH__";

    private static Thread Pump(Stream source, Stream target, bool close) {
        var thread = new Thread(() => {
            var buffer = new byte[16384];
            try {
                int count;
                while ((count = source.Read(buffer, 0, buffer.Length)) > 0) {
                    target.Write(buffer, 0, count);
                    target.Flush();
                }
            } catch (IOException) {
                // Pipe closed by the SDK or the bridge.
            } catch (ObjectDisposedException) {
                // The child was reaped while the last read was outstanding.
            } finally {
                if (close) try { target.Dispose(); } catch (IOException) {}
            }
        });
        thread.IsBackground = true;
        thread.Start();
        return thread;
    }

    private static int Main() {
        try {
            // Preserve Node's original argument quoting, including embedded JSON.
            string raw = Environment.CommandLine.TrimStart();
            int end = raw.StartsWith("\"") ? raw.IndexOf('"', 1) : raw.IndexOfAny(new [] {' ', '\t'});
            string args = end < 0 ? "" : raw.Substring(end + 1).TrimStart();
            string entry = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "claude-bridge.cjs");
            var start = new ProcessStartInfo(Node, "--no-warnings \"" + entry + "\" " + args) {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            start.EnvironmentVariables.Clear();
            foreach (string key in new [] {
                "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
                "HOMEDRIVE", "HOMEPATH", "USERNAME", "PROGRAMDATA", "T3CODE_THREAD_ID"
            }) {
                string value = Environment.GetEnvironmentVariable(key);
                if (!String.IsNullOrEmpty(value)) start.EnvironmentVariables[key] = value;
            }
            using (var child = Process.Start(start)) {
                var stdout = Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput(), false);
                var stderr = Pump(child.StandardError.BaseStream, Console.OpenStandardError(), false);
                Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream, true);
                child.WaitForExit();
                stdout.Join();
                stderr.Join();
                return child.ExitCode;
            }
        } catch (Exception) {
            Console.Error.WriteLine("T3Host: Claude Cage launcher unavailable. Run setup again.");
            return 1;
        }
    }
}
