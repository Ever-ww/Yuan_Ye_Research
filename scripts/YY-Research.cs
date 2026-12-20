using System;
using System.Diagnostics;
using System.IO;
using System.Text;

internal static class Launcher
{
    private static int Main()
    {
        var app = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "app");
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            Console.Title = "YY-Research";
            using (var server = Process.Start(new ProcessStartInfo
            {
                FileName = Path.Combine(app, "runtime", "node.exe"),
                WorkingDirectory = app,
                Arguments = "scripts\\launch-yy.mjs",
                UseShellExecute = false
            }))
            {
                server.WaitForExit();
                if (server.ExitCode == 0) return 0;
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("无法启动 YY。请完整解压后再打开。 " + error.Message);
        }
        if (Environment.GetEnvironmentVariable("YY_NO_OPEN") != "1" && !Console.IsInputRedirected)
        {
            Console.WriteLine("按任意键退出。");
            Console.ReadKey(true);
        }
        return 1;
    }
}
