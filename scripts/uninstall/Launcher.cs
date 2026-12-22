using System;
using System.IO;
using System.Diagnostics;
using System.Windows.Forms;
namespace YYRemoval
{
    internal static class Launcher
    {
        [STAThread]
        static void Main()
        {
            try {
                var app = Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"app");
                var packaged = new Cleanup(app, Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
                if (!packaged.Verify(@"scripts\uninstall.ps1"))
                    throw new InvalidDataException();
                var start = Runner.PowerShell(app,"uninstall.ps1","");
                start.EnvironmentVariables.Remove("PSModulePath");
                start.EnvironmentVariables.Remove("YY_WIZARD_HOST");
                start.EnvironmentVariables.Remove("YY_WIZARD_NODE");
                using (var child=Process.Start(start)) { }
            } catch {
                MessageBox.Show("无法加载卸载向导。请从原版压缩包恢复缺失或已更改的程序文件。","YY-Research");
            }
        }
    }
}
