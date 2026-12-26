namespace YYRemoval
{
    using System;
    using System.Collections.Generic;
    using System.Drawing;
    using System.IO;
    using System.Linq;
    using System.Threading;
    using System.Threading.Tasks;
    using System.Windows.Forms;

    public sealed class Wizard : Form
    {
        private readonly Runner runner;
        private readonly Dictionary<string,CheckBox> options = new Dictionary<string,CheckBox>();
        private readonly TableLayoutPanel list = new TableLayoutPanel();
        private readonly Label status = new Label();
        private readonly ProgressBar progress = new ProgressBar();
        private readonly Button confirm = new Button(), cancel = new Button();
        private readonly Color blue = Color.FromArgb(47,82,199), ink = Color.FromArgb(22,26,32);
        private bool loading=true, working;

        public static void Open(string app, string digest)
        {
            bool acquired;
            using (var gate = new Mutex(true,@"Local\YY-Research-Maintenance",out acquired)) {
                if (!acquired) {
                    MessageBox.Show("另一个清理窗口已经打开。请先完成或关闭它。","YY-Research");
                    return;
                }
                try {
                    var store = new Cleanup(app,Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
                    if (store.Portable != (digest.Length==64) || !Cleanup.Safe(app)) throw new InvalidDataException();
                    Application.EnableVisualStyles();
                    using (var window=new Wizard(new Runner(store,digest))) window.ShowDialog();
                } finally { gate.ReleaseMutex(); }
            }
        }

        private void Row(Control control)
        {
            var index = list.RowCount++;
            list.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            list.Controls.Add(control,0,index);
        }

        private void Heading(string label, bool danger=false)
        {
            Row(new Label { Text=label, AutoSize=true, Font=new Font(Font,FontStyle.Bold),
                ForeColor=danger ? Color.Firebrick : blue, Margin=new Padding(0,14,0,5) });
        }

        private CheckBox Option(string key,string label,bool initial=false)
        {
            var box=new CheckBox { Text=label, AutoSize=true, Checked=initial,
                UseMnemonic=false, Margin=new Padding(1,5,0,5), Cursor=Cursors.Hand };
            box.CheckedChanged+=(s,e)=>UpdateButton();
            options.Add(key,box);
            Row(box);
            return box;
        }

        private void UpdateButton()
        {
            confirm.Enabled = !loading && !working && options.Values.Any(box=>box.Checked && box.Enabled);
            var uninstall = options.Any(pair=>(pair.Key=="app" || pair.Key=="yyTinyTeX") &&
                pair.Value.Checked && pair.Value.Enabled);
            confirm.Text = uninstall ? "确认卸载…" : "确认清理…";
        }

        internal Wizard(Runner job)
        {
            runner=job;
            var store=job.Store;
            Text=store.Portable ? "卸载 YY-Research" : "清理 YY-Research 本机数据";
            Font=new Font("Microsoft YaHei UI",10);
            AutoScaleMode=AutoScaleMode.Dpi;
            StartPosition=FormStartPosition.CenterScreen;
            BackColor=Color.White;
            ForeColor=ink;
            ShowIcon=false;
            MinimumSize=new Size(540,410);
            ClientSize=new Size(670,736);
            Height=Math.Min(Height,Screen.FromPoint(Cursor.Position).WorkingArea.Height-24);
            var frame = new TableLayoutPanel { Dock=DockStyle.Fill, ColumnCount=1, RowCount=6, Padding=new Padding(24,16,24,16) };
            frame.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));
            for(int n=0;n<6;n++) frame.RowStyles.Add(n==2 ? new RowStyle(SizeType.Percent,100) : new RowStyle(SizeType.AutoSize));
            Controls.Add(frame);
            frame.Controls.Add(new Label {Text=store.Portable ? "选择要卸载的内容" : "选择要清理的内容",
                Font=new Font(Font.FontFamily,15,FontStyle.Bold), AutoSize=true, Margin=new Padding(0,0,0,4)},0,0);
            var hint = store.Portable ? "默认保留科研资料和独立软件。清理前请保存工作，等待所有 Agent 任务结束。" :
                "源码版保留项目目录、开发环境和项目缓存。清理前请保存工作并结束所有任务。";
            frame.Controls.Add(new Label {Text=hint, AutoSize=true, Dock=DockStyle.Fill, ForeColor=Color.DimGray,
                Margin=new Padding(0,2,0,8)},0,1);
            var scroll=new Panel {Dock=DockStyle.Fill,AutoScroll=true};
            frame.Controls.Add(scroll,0,2);
            list.AutoSize=true;
            list.AutoSizeMode=AutoSizeMode.GrowAndShrink;
            list.Dock=DockStyle.Top;
            list.ColumnCount=1;
            list.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));
            scroll.Controls.Add(list);
            Heading("程序与本机缓存");
            if (store.Portable) Option("app","YY 程序、内置插件和运行环境",true);
            Row(new Label {Text=store.Root, AutoSize=true,MaximumSize=new Size(465,0),UseMnemonic=false,ForeColor=Color.DimGray});
            if (!job.Custom) {
                Option("cache","YY 诊断日志、Agent 路径缓存和 Skills 文档缓存（保留索引）",true);
                Option("installer","仅清理 YY 下载并核实的 Orca 安装包").Enabled=false;
                Option("cron","小记每日总结计划及该计划的运行记录").Enabled=false;
                Heading("独立软件 · 默认保留");
                Option("orca","打开 Orca 卸载向导");
                Option("yyTinyTeX","卸载由 YY 安装的 TinyTeX").Enabled=false;
                Option("tinytex","仅查看 TinyTeX 系统或官方卸载指引（手动处理）");
                Heading("本机配置");
                Option("settings","删除翻译和期刊评级配置、密钥、GitHub Token 和技能广场偏好");
                Option("skills","删除共享 Skills 库，保留已复制到项目中的文件");
                Heading("科研资料 · 删除后无法恢复",true);
                Option("read","Read 文献、PDF、书签、标注和问答");
                Option("write","Write 项目、源码、本地对话和全部历史版本");
                Option("note","Note 整个笔记库，含附件、日记和 Read 归档笔记");
                Row(new Label {Text=store.Data, ForeColor=Color.DimGray, AutoSize=true,UseMnemonic=false,
                    MaximumSize=new Size(465,0),Margin=new Padding(0,5,0,8)});
            }
            progress.Dock=DockStyle.Fill;
            progress.Height=5;
            progress.Visible=false;
            frame.Controls.Add(progress,0,3);
            status.AutoSize=true;
            status.Dock=DockStyle.Fill;
            status.Margin=new Padding(0,8,0,8);
            status.ForeColor=Color.DimGray;
            status.Text="正在核对安装记录…";
            frame.Controls.Add(status,0,4);
            var actions=new FlowLayoutPanel {FlowDirection=FlowDirection.RightToLeft,Dock=DockStyle.Fill,AutoSize=true,WrapContents=false};
            frame.Controls.Add(actions,0,5);
            foreach(var item in new[]{confirm,cancel}) {
                item.Size=new Size(114,36);
                item.FlatStyle=FlatStyle.Flat;
                item.FlatAppearance.BorderColor=Color.LightGray;
                item.Cursor=Cursors.Hand;
                actions.Controls.Add(item);
            }
            confirm.BackColor=ink;
            confirm.ForeColor=Color.White;
            cancel.Text="取消";
            cancel.Click+=(s,e)=>Close();
            CancelButton=cancel;
            confirm.Click+=Start;
            UpdateButton();
            FormClosing+=(s,e)=>{ if (working) e.Cancel=true; };
            Shown+=Prepare;
        }

        private async void Prepare(object sender,EventArgs e)
        {
            if (runner.Linked) { Console.WriteLine("OPEN"); Console.Out.Flush(); }
            if (runner.Custom) {
                status.Text="检测到自定义数据或日志目录。为避免清错用户资料，保留全部本机数据和独立软件。";
            } else {
                int cron;
                var store=runner.Store;
                try { cron=await Task.Run(()=>{store.ReadReceipt(); return runner.Cron(false);}); }
                catch { cron=11; }
                if (IsDisposed || Disposing) return;
                var setup=options["installer"];
                setup.Enabled=setup.Checked=store.Installers.Count>0;
                setup.Text+=setup.Enabled ? " · "+store.Installers.Count+" 个" : " · 未找到可清理项";
                options["orca"].Text+=store.Orca=="yy" ? " · YY 引导安装" : store.Orca=="existing" ? " · 已有安装" : " · 来源未确认";
                var tex=options["yyTinyTeX"];
                tex.Enabled=store.HasManagedTinyTeX;
                tex.Text+=tex.Enabled ? " · 仅移除核实的文件" : " · 未找到可核实的安装";
                options["cron"].Enabled=options["cron"].Checked=cron==10;
                if (cron!=10) options["cron"].Text+=cron==0 ? " · 未关联" : " · 未核实，保留";
                if (cron!=0 && cron!=10) options["note"].Enabled=false;
                status.Text=cron!=0 && cron!=10 ? "日记计划状态不明或正在运行，已保护 Note。请在原工作区检查计划。" :
                    "默认保留 Bot、Orca 聊天和浏览器偏好。清理安装包不会移除 Orca。";
            }
            loading=false;
            UpdateButton();
        }

        private async void Start(object sender, EventArgs e)
        {
            if (working || loading) return;
            var selected = new HashSet<string>(options.Where(p=>p.Value.Checked && p.Value.Enabled).Select(p=>p.Key));
            if (selected.Count==0) return;
            if (selected.Contains("note") && options["cron"].Enabled && !selected.Contains("cron")) {
                status.Text="请先处理小记每日总结计划，避免删除笔记库后计划继续运行。";
                return;
            }
            var summary=String.Join("\n",selected.Select(key=>"• "+options[key].Text));
            if (selected.Contains("yyTinyTeX"))
                summary+="\n\n将卸载以下目录中已核实的 YY 工具链，保留其他文件和其他 TeX 环境。\n"+
                    Path.Combine(runner.Store.Data,@"Tools\TinyTeX");
            if (MessageBox.Show(this,"请确认已保存工作，Orca 中的独立任务也已结束。"+(runner.Linked ? "本次将退出 YY。" : "")+
                "\n\n"+summary+"\n\n继续处理以上项目吗？",Text,MessageBoxButtons.YesNo,
                MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)!=DialogResult.Yes) return;
            if (selected.Overlaps(new[]{"read","write","note","skills","settings"}) &&
                MessageBox.Show(this,"所选本机资料、配置或技能将永久删除，不进入回收站。请核对目录并确认已有备份。\n\n"+
                    runner.Store.Data+"\n\n确定永久删除所选内容吗？","再次确认删除",MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)!=DialogResult.Yes) return;
            working=true;
            list.Enabled=cancel.Enabled=confirm.Enabled=false;
            progress.Visible=true;
            try {
                await Task.Run(()=>runner.Run(selected,(message,n)=> BeginInvoke(new Action(()=>{
                    status.Text=message; progress.Value=n;
                }))));
                var store=runner.Store;
                if (store.Skipped) store.Notices.Add("保留了额外文件、已修改的文件、链接或被占用的目录。");
                if (store.Partial) store.Notices.Add("部分文件无法清理，请检查占用或权限。");
                MessageBox.Show(this,"已移除 "+store.Removed+" 个文件。\n"+String.Join("\n",store.Notices),
                    store.Partial ? "部分清理完成" : "处理完成", MessageBoxButtons.OK,
                    store.Partial ? MessageBoxIcon.Warning : MessageBoxIcon.Information);
                working=false;
                Close();
            } catch (Exception ex) {
                working=false;
                progress.Visible=false;
                cancel.Enabled=true;
                list.Enabled=!runner.Pending;
                status.Text=ex is InvalidOperationException ? ex.Message : "处理未完成，请核对本机服务和文件状态后再试。";
                if (runner.Store.Notices.Count>0) status.Text+=String.Join(" ",runner.Store.Notices);
                if (!runner.Pending) UpdateButton();
            }
        }
    }
}
