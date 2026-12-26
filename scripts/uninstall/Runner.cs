namespace YYRemoval
{
    using System;
    using System.Diagnostics;
    using System.Collections.Generic;
    using System.IO;
    using System.Linq;
    using System.Net;
    using System.Net.NetworkInformation;
    using System.Threading;

    internal sealed class Runner
    {
        internal readonly Cleanup Store;
        internal readonly bool Linked, Custom;
        internal readonly string Digest;
        private readonly int host;
        private bool closed;
        internal bool Pending { get; private set; }

        internal Runner(Cleanup store, string digest)
        {
            Store = store;
            Digest = digest;
            Linked = Int32.TryParse(Environment.GetEnvironmentVariable("YY_WIZARD_HOST"),out host) && host>0;
            Custom = !SameProfile("LOCALAPPDATA",Environment.SpecialFolder.LocalApplicationData) ||
                !SameProfile("USERPROFILE",Environment.SpecialFolder.UserProfile) ||
                new[]{"YY_READ_DATA","YY_WRITE_DATA","YY_NOTE_DATA","YY_SHARED_SKILLS_DATA","YY_SKILLS_DATA","YY_LOG_DIR"}
                .Any(key=>!String.IsNullOrEmpty(Environment.GetEnvironmentVariable(key)));
        }

        private static bool SameProfile(string key, Environment.SpecialFolder folder)
        {
            var value=Environment.GetEnvironmentVariable(key);
            return !String.IsNullOrWhiteSpace(value) && String.Equals(Path.GetFullPath(value).TrimEnd('\\'),
                Environment.GetFolderPath(folder),StringComparison.OrdinalIgnoreCase);
        }

        internal static ProcessStartInfo PowerShell(string app,string file,string args)
        {
            var system = Environment.SystemDirectory;
            return new ProcessStartInfo(Path.Combine(system,@"WindowsPowerShell\v1.0\powershell.exe"),
                "-NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File \""+
                Path.Combine(app,"scripts",file)+"\" "+args) {
                    UseShellExecute=false, CreateNoWindow=true, WorkingDirectory=system
                };
        }

        private static int Execute(ProcessStartInfo info)
        {
            info.EnvironmentVariables.Remove("YY_WIZARD_HOST");
            info.EnvironmentVariables.Remove("YY_WIZARD_NODE");
            info.EnvironmentVariables.Remove("PSModulePath");
            info.EnvironmentVariables.Remove("NODE_OPTIONS");
            info.EnvironmentVariables.Remove("NODE_PATH");
            info.RedirectStandardInput=true;
            info.RedirectStandardOutput=true;
            info.RedirectStandardError=true;
            using (var process=Process.Start(info)) {
                process.StandardInput.Close();
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                if (!process.WaitForExit(120000)) throw new InvalidOperationException("外部程序尚未返回，请核对状态，暂时不要重复提交。");
                process.WaitForExit();
                return process.ExitCode;
            }
        }

        private int Node(string script, string mode)
        {
            var node = Store.Portable ? Path.Combine(Store.App,@"runtime\node.exe") :
                Environment.GetEnvironmentVariable("YY_WIZARD_NODE");
            if (String.IsNullOrEmpty(node)) {
                node = new[]{"x64","arm64"}.Select(arch=>Path.Combine(Store.App,
                    @".cache\node-v24.24.0-win-"+arch+@"\node.exe")).FirstOrDefault(File.Exists);
            }
            if (String.IsNullOrEmpty(node) || !Cleanup.Safe(node) ||
                !Store.Verify(@"scripts\"+script) || (Store.Portable && !Store.Verify(@"runtime\node.exe"))) return 1;
            var info = new ProcessStartInfo(node,"--no-warnings scripts/"+script+" "+mode) {
                UseShellExecute=false, CreateNoWindow=true, WorkingDirectory=Store.App
            };
            return Execute(info);
        }

        private void External(string product)
        {
            try {
                if (!Store.Verify(@"scripts\uninstall-third-party.ps1")) throw new InvalidDataException();
                var result = Execute(PowerShell(Store.App,"uninstall-third-party.ps1","-Product "+product));
                if (result==0) Store.Notices.Add(product+" 的卸载窗口已打开，请在其中确认。");
                else if (result==10) Store.Notices.Add(product+" 已打开系统或官方指引，仍需手动完成。");
                else throw new InvalidOperationException();
            } catch { Store.Notices.Add(product+" 未能打开，请通过系统或官方渠道卸载。"); }
        }

        private static bool InUse()
        {
            int port;
            Int32.TryParse(Environment.GetEnvironmentVariable("YY_PORT"),out port);
            return IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(endpoint=>
                (endpoint.Address.Equals(IPAddress.Loopback) || endpoint.Address.Equals(IPAddress.Any)) &&
                (endpoint.Port==5173 || endpoint.Port==port || (endpoint.Port>=6770 && endpoint.Port<=6773)));
        }

        private void Host(string command)
        {
            if (!Linked || closed) {
                if (InUse()) throw new InvalidOperationException("工作台或插件端口仍在使用。请从 YY 设置打开向导，或退出 YY 后再试。");
                return;
            }
            Console.WriteLine(command);
            Console.Out.Flush();
            var read = System.Threading.Tasks.Task.Run(() => Console.ReadLine());
            if (!read.Wait(60000)) {
                Pending=true;
                throw new InvalidOperationException("无法确认 YY 是否已退出。未继续清理，请先核对后台状态。");
            }
            var answer = read.Result;
            if (answer=="BUSY") throw new InvalidOperationException("插件任务尚未结束或后台正忙。请等待任务完成后再试。");
            if (answer=="LIVE") throw new InvalidOperationException("请先在 YY 断开实时连接，确认无运行中的任务后再试。");
            if (answer!="OK") throw new InvalidOperationException("无法确认 YY 的退出状态，已暂停清理。请检查后台后重开向导。");
            if (command=="STOP") {
                closed=true;
                try {
                    using (var proc=Process.GetProcessById(host)) {
                        if (!proc.WaitForExit(12000)) throw new InvalidOperationException("YY 尚未退出，请先关闭启动窗口。");
                    }
                } catch (ArgumentException) { /* already exited */ }
                for (int i=0;i<30 && InUse();i++) Thread.Sleep(100);
                if (InUse()) throw new InvalidOperationException("仍有工作区端口在使用，未删除本地文件。");
            }
        }

        // The host can finish before its Electron parent and renderers release
        // the bundled DLLs. Wait only for this copy, never stop a process.
        private void WaitForDesktop()
        {
            const string name = "YY-Research";
            if (!Store.Package.ContainsKey(@"resources\app\main.cjs") || !Store.Package.ContainsKey(name+".exe")) return;
            var executable = Path.Combine(Store.Root,name+".exe");
            var timer = Stopwatch.StartNew();
            foreach (var process in Process.GetProcessesByName(name))
            using (process) {
                try {
                    var module = process.MainModule;
                    if (module==null || !String.Equals(module.FileName,executable,StringComparison.OrdinalIgnoreCase))
                        continue;
                    if (process.WaitForExit(Math.Max(0,10000-(int)timer.ElapsedMilliseconds))) continue;
                } catch (InvalidOperationException) { continue; } // already exited
                catch (System.ComponentModel.Win32Exception) { continue; } // cannot identify this process
                throw new InvalidOperationException("桌面版仍在运行，请先退出后再卸载。");
            }
        }

        internal int Cron(bool remove)
        {
            var file = Path.Combine(Store.Data,@"Note\.yy-automations.json");
            if (Custom || !File.Exists(file)) return 0;
            if (!Cleanup.Safe(file)) return 12;
            return Node("uninstall-cron.mjs",remove ? "--remove" : "--check");
        }

        internal void Run(HashSet<string> chosen, Action<string,int> progress)
        {
            if (Custom && chosen.Any(x=>x!="app")) throw new InvalidOperationException("自定义存储路径已受保护。");
            var removeTeX = chosen.Contains("yyTinyTeX");
            if (removeTeX && !Store.HasManagedTinyTeX)
                throw new InvalidOperationException("无法核实 YY 的 TinyTeX 安装记录。请取消勾选该项。");
            if (Store.Root.StartsWith(Store.Data+"\\",StringComparison.OrdinalIgnoreCase) ||
                String.Equals(Store.Root, Store.Data, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("程序目录与数据目录重叠，请先将程序移至独立文件夹。");
            progress("正在检查任务与实时连接…",5);
            Host("CHECK");
            if (chosen.Contains("cron") || chosen.Contains("note")) {
                progress("正在核对小记的每日总结计划…",12);
                var status = Cron(false);
                if (status==10 && chosen.Contains("cron")) {
                    Pending=true;
                    status=Cron(true);
                    Pending=status==14 || status==15;
                    if (status==0) Store.Notices.Add("已核对并清除小记日记计划。");
                }
                if (status!=0)
                    throw new InvalidOperationException(status==13 ? "日记任务正在运行或即将调度，请稍后再试。" :
                        status==14 || status==15 ? "计划变更结果需在 Orca 中核对。未继续删除文件，请勿重复提交。" :
                        "请先在原工作区核实并移除小记日记计划，或取消勾选该计划和 Note 数据。");
            }
            progress("正在等待 YY 安全退出…",20);
            Host("STOP");
            var removeApp = chosen.Contains("app");
            if (removeApp) WaitForDesktop();
            if (chosen.Contains("orca")) External("Orca");
            if (chosen.Contains("tinytex")) External("TinyTeX");
            var config = chosen.Contains("settings");
            var cache = chosen.Contains("cache");
            if ((cache || config) && File.Exists(Path.Combine(Store.Data,@"Skills\catalog.sqlite3"))) {
                progress("正在清理 Skills 预览缓存或偏好…",32);
                if (Node("uninstall-catalog.mjs",config ? cache ? "--both" : "--settings" : "--cache")!=0)
                    Store.Notices.Add("无法安全清理 Skills 索引中的缓存或偏好，已保留。");
            }
            progress("正在清理勾选的文件…",40);
            Store.Local(chosen);
            var appStart = removeTeX ? 76 : 42;
            if (removeTeX)
                Store.RemoveTinyTeX(n=>progress("正在核对并卸载 YY 的 TinyTeX…",42+n*(removeApp ? 34 : 56)/100));
            if (removeApp)
                Store.Program(Digest,n=>progress("正在核对并移除程序文件…",appStart+n*(98-appStart)/100));
            progress("清理结束",100);
        }
    }
}
