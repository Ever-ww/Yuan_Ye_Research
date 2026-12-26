using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

namespace YYRemoval
{
    // This code never consumes a browser-supplied path, registry uninstall
    // string, or an arbitrary directory from installation-manifest.json.
    internal sealed partial class Cleanup
    {
        internal readonly string App, Data, Downloads;
        internal readonly List<string> Notices = new List<string>();
        internal readonly Dictionary<string,string> Package = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        internal readonly Dictionary<string,string> Installers = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string,long> created = new Dictionary<string,long>(StringComparer.OrdinalIgnoreCase);
        private string receipt;
        internal string Orca = "unknown", Tiny = "unknown";
        internal bool Skipped, Partial;
        internal int Removed;
        internal bool Portable { get { return Package.Count > 0; } }
        internal string Root { get { return Portable ? Path.GetDirectoryName(App) : App; } }

        internal Cleanup(string app, string local, string profile)
        {
            App = Path.GetFullPath(app).TrimEnd('\\');
            Data = Path.Combine(local, "YY-Research");
            Downloads = Path.Combine(profile, "Downloads");
            using (var stream = typeof(Cleanup).Assembly.GetManifestResourceStream("yy.inventory"))
            {
                if (stream != null)
                using (var reader = new StreamReader(stream))
                {
                    string line;
                    while ((line = reader.ReadLine()) != null)
                        Package.Add(line.Substring(65), line.Substring(0,64));
                }
            }
        }

        internal static string Digest(string file)
        {
            using (var stream = File.OpenRead(file))
            using (var hash = SHA256.Create())
                return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-","").ToLowerInvariant();
        }

        // Walk every component before descent. Never follow a junction, even
        // when it is nested inside an otherwise legitimate data directory.
        internal static bool Safe(string path)
        {
            try {
                if (!Path.IsPathRooted(path) || path.StartsWith(@"\\") || path.IndexOf(':',2)>=0) return false;
                for (var item = Path.GetFullPath(path); item != null; item = Path.GetDirectoryName(item))
                    if ((File.GetAttributes(item) & FileAttributes.ReparsePoint) != 0) return false;
                return true;
            } catch (Exception) { return false; }
        }

        internal bool Verify(string relative)
        {
            if (!Portable) return Safe(Path.Combine(App, relative));
            string hash;
            var file = Path.Combine(App, relative);
            return Package.TryGetValue(@"app\" + relative, out hash) && Safe(file) && Digest(file)==hash;
        }

        private static long Created(string path)
        {
            return (File.GetCreationTimeUtc(path).Ticks-621355968000000000L)/10000L;
        }

        internal void ReadReceipt()
        {
            ReadTinyProof();
            var path = Path.Combine(Data,"installation-manifest.json");
            if (!Safe(path) || !File.Exists(path)) return;
            try {
                if (new FileInfo(path).Length > 65536) return;
                receipt = File.ReadAllText(path);
                var obj = new JavaScriptSerializer().DeserializeObject(receipt) as Dictionary<string,object>;
                if (obj==null || !Object.Equals(obj["version"],1)) return;
                var orca = ((Dictionary<string,object>)obj["orca"])["source"] as string;
                var tiny = ((Dictionary<string,object>)obj["tinytex"])["source"] as string;
                if (!(new[]{"existing","yy","unknown"}).Contains(orca) ||
                    !(new[]{"existing","unknown"}).Contains(tiny)) return;
                foreach (Dictionary<string,object> record in (object[])obj["installers"])
                {
                    var name = (string)record["fileName"];
                    var hash = (string)record["sha256"];
                    if (!Regex.IsMatch(name, @"\A(?:YY-[0-9]{1,5}-[0-9]{1,5}-)?orca-windows-setup(?:-arm64)?\.exe\z") ||
                        !Regex.IsMatch(hash, @"\A[0-9a-f]{64}\z")) throw new InvalidDataException();
                    var installer = Path.Combine(Downloads,name);
                    if (!record.ContainsKey("createdMs")) continue;
                    long time = Convert.ToInt64(record["createdMs"]);
                    if (time>0 && Safe(installer) && File.Exists(installer) && Created(installer)==time &&
                        new FileInfo(installer).Length==Convert.ToInt64(record["size"]) && Digest(installer)==hash) {
                        Installers.Add(installer,hash);
                        created.Add(installer,time);
                    }
                }
                Orca = orca;
                Tiny = tiny;
            } catch (Exception) { Installers.Clear(); }
        }

        private void Erase(string path, string expected)
        {
            if (!File.Exists(path)) return;
            try {
                if (!Safe(path) || (expected!=null && Digest(path)!=expected)) { Skipped=true; return; }
                File.Delete(path);
                Removed++;
            } catch (Exception) { Partial=true; }
        }

        private void Empty(string path)
        {
            try {
                if (Directory.Exists(path) && Safe(path) && !Directory.EnumerateFileSystemEntries(path).Any())
                    Directory.Delete(path,false);
            } catch (Exception) { Partial=true; }
        }

        private void Contents(string root, string pattern = null)
        {
            if (!Directory.Exists(root)) return;
            if (!Safe(root)) { Skipped=true; return; }
            try {
                foreach (var entry in Directory.GetFileSystemEntries(root)) {
                    if (!Safe(entry)) { Skipped=true; continue; }
                    if (pattern != null && !Regex.IsMatch(Path.GetFileName(entry),pattern)) continue;
                    if (File.Exists(entry)) Erase(entry,null);
                    else if (pattern==null) Contents(entry);
                }
                Empty(root);
            } catch (Exception) { Partial=true; }
        }

        private void ClearInstallers()
        {
            if (Installers.Count==0) return;
            var path=Path.Combine(Data,"installation-manifest.json");
            var removed=new HashSet<string>();
            try {
                if (!Safe(path) || File.ReadAllText(path)!=receipt) { Skipped=true; return; }
                foreach (var item in Installers) {
                    if (!Safe(item.Key) || Created(item.Key)!=created[item.Key]) { Skipped=true; continue; }
                    var before = Removed;
                    Erase(item.Key,item.Value);
                    if (Removed>before) removed.Add(Path.GetFileName(item.Key));
                }
                if (removed.Count==0) return;
                var json = new JavaScriptSerializer();
                var content = (Dictionary<string,object>)json.DeserializeObject(receipt);
                content["installers"]=((object[])content["installers"]).Cast<Dictionary<string,object>>()
                    .Where(x=>!removed.Contains((string)x["fileName"])).ToArray();
                var temp = path+"."+Guid.NewGuid().ToString("N")+".tmp";
                using (var fs=new FileStream(temp,FileMode.CreateNew,FileAccess.Write))
                using (var writer=new StreamWriter(fs)) writer.Write(json.Serialize(content));
                if (Safe(path) && File.ReadAllText(path)==receipt) File.Replace(temp,path,null);
                else { Erase(temp,null); Skipped=true; }
            } catch { Partial=true; }
        }

        internal void Local(HashSet<string> chosen)
        {
            if (chosen.Contains("installer")) ClearInstallers();
            if (chosen.Contains("cache")) {
                Contents(Path.Combine(Data,"Logs"),@"\A(?:host|(?:orca|read|write|skills|note)(?:-host)?)-[0-9]+\.jsonl(?:\.[1-3])?\z");
                Contents(Path.Combine(Data,"AgentCache"),@"\Apaths\.json\z");
            }
            if (chosen.Contains("settings")) {
                Contents(Path.Combine(Data,@"Read\translation-settings"),@"\A[a-z0-9_-]+\.dat\z");
                Erase(Path.Combine(Data,@"Read\translation.env"),null);
                Erase(Path.Combine(Data,@"Read\easyscholar.dat"),null);
                Erase(Path.Combine(Data,@"Skills\github.dat"),null);
            }
            if (chosen.Contains("skills")) Contents(Path.Combine(Data,@"Skills\library"));
            if (chosen.Contains("read")) {
                Contents(Path.Combine(Data,@"Read\files"));
                Contents(Path.Combine(Data,"Read"),@"\Alibrary\.sqlite3(?:-wal|-shm|-journal)?\z");
            }
            if (chosen.Contains("write")) {
                foreach (var folder in new[]{"projects","pending","private"})
                    Contents(Path.Combine(Data,"Write",folder));
                Contents(Path.Combine(Data,"Write"),@"\Awrite(?:r)?\.sqlite3(?:-wal|-shm|-journal)?\z");
            }
            if (chosen.Contains("note")) Contents(Path.Combine(Data,"Note"));
        }

        internal void Program(string selfHash, Action<int> progress)
        {
            if (!Portable || !Safe(Root) || Path.GetFileName(App)!="app" ||
                !Package.ContainsKey("YY-Research.exe") || !Package.ContainsKey(@"app\scripts\launch-yy.mjs"))
                throw new InvalidDataException();
            var dirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var count = 0;
            var prefix = Root.TrimEnd('\\')+"\\";
            // Only unmodified files from this build. Never recursively delete
            // the extracted directory, including when unzipped on the desktop.
            foreach (var item in Package) {
                var path = Path.GetFullPath(Path.Combine(Root,item.Key));
                if (!path.StartsWith(prefix,StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
                if (item.Key!=@"app\scripts\uninstall.ps1") Erase(path,item.Value);
                for (var parent=Path.GetDirectoryName(path); parent!=Root && parent!=null; parent=Path.GetDirectoryName(parent))
                    dirs.Add(parent);
                if (++count % 50==0) progress(count * 100 / Package.Count);
            }
            var instance=Path.Combine(App,@".cache\orca-serve.instance");
            if (Safe(instance) && File.Exists(instance) && new FileInfo(instance).Length<=50 &&
                Regex.IsMatch(File.ReadAllText(instance),@"\A[0-9]{1,10}-[0-9]{17,19}\z")) {
                Erase(instance,null);
                Empty(Path.GetDirectoryName(instance));
            }
            if (!Partial) {
                Erase(Path.Combine(App,@"scripts\uninstall.ps1"),Package[@"app\scripts\uninstall.ps1"]);
                Erase(Path.Combine(Root,"Uninstall.exe"),selfHash);
            }
            foreach (var path in dirs.OrderByDescending(d=>d.Length)) Empty(path);
            Empty(Root);
            if (Directory.Exists(Root)) Skipped=true;
        }
    }
}
