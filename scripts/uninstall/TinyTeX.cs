namespace YYRemoval
{
    using System;
    using System.Collections.Generic;
    using System.Globalization;
    using System.IO;
    using System.Linq;
    using System.Runtime.InteropServices;
    using System.Security.Cryptography;
    using System.Text;
    using Microsoft.Win32.SafeHandles;

    internal sealed partial class Cleanup
    {
        // Only Write creates this receipt, before publishing its verified staging
        // directory. A generic "existing" observation never authorizes removal.
        private const string ProofName = ".yy-tinytex-install.dat";
        private const string Release = "YY-TinyTeX/1\tv2026.12.04\t4637f6112755e605ff26c2144e64b3e2642148d9d294838e493ab812c047811b\t";
        private string tinyProof;
        internal bool HasManagedTinyTeX { get { return tinyProof != null; } }
        private string TinyRoot { get { return Path.Combine(Data,@"Tools\TinyTeX"); } }

        // Check the file ID recorded by Python and mark that same open object
        // for deletion. Never execute an uninstaller from the toolchain.
        [StructLayout(LayoutKind.Sequential)]
        private struct NativeInfo
        {
            internal uint Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh,
                WrittenLow, WrittenHigh, Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
            internal string Id {
                get { return (((ulong)IdHigh << 32) | IdLow).ToString(CultureInfo.InvariantCulture); }
            }
        }

        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        private static extern SafeFileHandle CreateFile(string path, uint access, FileShare share,
            IntPtr security, FileMode mode, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError=true)]
        private static extern bool GetFileInformationByHandle(SafeFileHandle file, out NativeInfo info);
        [DllImport("kernel32.dll", SetLastError=true)]
        private static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref byte data, uint size);

        private static SafeFileHandle OpenTiny(string path, bool directory, bool remove, out NativeInfo info)
        {
            const uint readAttributes=0x80, read=0x80000000, delete=0x10000;
            const uint noFollow=0x00200000, backupSemantics=0x02000000;
            var file = CreateFile(path, (directory ? readAttributes : read) | (remove ? delete : 0u),
                directory ? FileShare.ReadWrite : FileShare.Read, IntPtr.Zero, FileMode.Open,
                noFollow | backupSemantics, IntPtr.Zero);
            if (file.IsInvalid || !GetFileInformationByHandle(file,out info)) {
                file.Dispose();
                throw new IOException();
            }
            var attributes = (FileAttributes)info.Attributes;
            if ((attributes & FileAttributes.ReparsePoint)!=0 ||
                ((attributes & FileAttributes.Directory)!=0)!=directory || (!directory && info.Links!=1)) {
                file.Dispose();
                throw new InvalidDataException();
            }
            return file;
        }

        private void RemoveOpen(SafeFileHandle handle, bool directory)
        {
            byte flag=1; // FileDispositionInfo
            if (!SetFileInformationByHandle(handle,4,ref flag,1)) throw new IOException();
            if (!directory) Removed++;
        }

        private static string Hash(Stream file)
        {
            using (var hash=SHA256.Create())
                return BitConverter.ToString(hash.ComputeHash(file)).Replace("-","").ToLowerInvariant();
        }

        private static Dictionary<string,string[]> Inventory(Stream proof, string rootId, out string fingerprint)
        {
            if (proof.Length<=0 || proof.Length>32*1024*1024) throw new InvalidDataException();
            fingerprint=Hash(proof);
            proof.Position=0;
            var bytes=new BinaryReader(proof).ReadBytes((int)proof.Length);
            var data=ProtectedData.Unprotect(bytes,null,DataProtectionScope.CurrentUser);
            var records=new Dictionary<string,string[]>(StringComparer.Ordinal);
            using (var reader=new StringReader(new UTF8Encoding(false,true).GetString(data))) {
                if (reader.ReadLine()!=Release+rootId) throw new InvalidDataException();
                string line;
                while ((line=reader.ReadLine())!=null) {
                    var fields=line.Split('\t');
                    if (fields.Length!=4 || fields[3].Length==0 || fields[3]==ProofName ||
                        records.Count>=100000 || (fields[0]=="d" ? fields[2]!="-"
                            : fields[0]!="f" || fields[2].Length!=64)) throw new InvalidDataException();
                    records.Add(fields[3],fields);
                }
            }
            if (records[".tinytex"][0]!="f" || records["bin/windows/pdflatex.exe"][0]!="f")
                throw new InvalidDataException();
            return records;
        }

        private void ReadTinyProof()
        {
            tinyProof=null;
            var path=Path.Combine(TinyRoot,ProofName);
            if (!Safe(path)) return;
            try {
                NativeInfo root, file;
                using (OpenTiny(TinyRoot,true,false,out root))
                using (var handle=OpenTiny(path,false,false,out file))
                using (var stream=new FileStream(handle,FileAccess.Read)) {
                    string fingerprint;
                    Inventory(stream,root.Id,out fingerprint);
                    tinyProof=fingerprint;
                }
            } catch { /* Missing, corrupt, copied or different Windows account: manual guidance only. */ }
        }

        private sealed class Removal
        {
            internal Dictionary<string,string[]> Records;
            internal int Checked;
            internal bool Failed, Kept;
            internal Action<int> Progress;
        }

        // Look up entries from the filesystem in the inventory. Never resolve a
        // path supplied by the inventory, or descend into unrecorded directories.
        private void RemoveTinyEntries(string folder, string prefix, Removal job)
        {
            foreach (var path in Directory.GetFileSystemEntries(folder)) {
                var name=prefix+Path.GetFileName(path);
                if (name==ProofName) continue;
                string[] record;
                if (!job.Records.TryGetValue(name,out record)) { job.Kept=true; continue; }
                var directory=record[0]=="d";
                try {
                    NativeInfo info;
                    using (var handle=OpenTiny(path,directory,true,out info)) {
                        if (info.Id!=record[1]) { job.Kept=true; continue; }
                        if (directory) {
                            RemoveTinyEntries(path,name+"/",job);
                            if (!Directory.EnumerateFileSystemEntries(path).Any()) RemoveOpen(handle,true);
                        } else {
                            using (var stream=new FileStream(handle,FileAccess.Read)) {
                                if (Hash(stream)==record[2]) RemoveOpen(handle,false);
                                else job.Kept=true;
                            }
                        }
                    }
                } catch (InvalidDataException) { job.Kept=true; }
                  catch (IOException) { job.Failed=true; }
                  catch (UnauthorizedAccessException) { job.Failed=true; }
                if (++job.Checked%200==0) job.Progress(job.Checked*100/job.Records.Count);
            }
        }

        internal void RemoveTinyTeX(Action<int> progress)
        {
            try {
                var path=Path.Combine(TinyRoot,ProofName);
                if (!HasManagedTinyTeX || !Safe(path)) throw new InvalidDataException();
                NativeInfo root, file;
                var job=new Removal { Progress=progress };
                using (var directory=OpenTiny(TinyRoot,true,true,out root)) {
                    using (var handle=OpenTiny(path,false,true,out file))
                    using (var stream=new FileStream(handle,FileAccess.Read)) {
                        string fingerprint;
                        job.Records=Inventory(stream,root.Id,out fingerprint);
                        if (fingerprint!=tinyProof) throw new InvalidDataException();
                        RemoveTinyEntries(TinyRoot,"",job);
                        if (job.Failed) throw new IOException(); // Keep proof for a later retry.
                        RemoveOpen(handle,false);
                        tinyProof=null;
                    }
                    if (!Directory.EnumerateFileSystemEntries(TinyRoot).Any()) RemoveOpen(directory,true);
                    else job.Kept=true;
                }
                Skipped |= job.Kept;
                Notices.Add(job.Kept ? "已清理可核实的 TinyTeX 文件。其余内容保留在原目录，请在重新安装前核对。" :
                    "已卸载由 YY 安装的 TinyTeX。");
                progress(100);
            } catch {
                Partial=true;
                Notices.Add("TinyTeX 卸载未完成。请检查安装记录、文件占用及权限后再试。");
            }
        }
    }
}
