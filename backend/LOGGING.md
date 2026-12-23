# YY 后端日志排查

在 Windows 文件资源管理器的地址栏输入 **`%LOCALAPPDATA%\YY-Research\Logs`**。按修改时间排序，先找出故障时段内对应模块的文件。默认自动记录到本机，日志不会上传。

## 定位一次请求

1. 记下发生问题的时间、模块和操作。在浏览器按 F12，打开「网络」，复现一次问题，点开对应请求。
2. 在「响应标头」中复制 `X-YY-Request-Id`。YY 为每次 API 请求生成一个随机编号。该编号可关联工作台、Python 服务与同一请求产生的业务事件。
3. 用编辑器在日志目录搜索编号，或在 PowerShell 执行下面的命令。只复制编号，不要复制请求头、完整 URL 或请求正文。

```powershell
$folder = Join-Path $env:LOCALAPPDATA 'YY-Research\Logs'
$requestId = Read-Host '请输入 X-YY-Request-Id'
if ($requestId -cnotmatch '^[0-9a-f]{32}$') { throw '请检查请求编号' }
Get-ChildItem -LiteralPath $folder -File -Filter '*.jsonl*' |
    Select-String -SimpleMatch $requestId -Encoding UTF8 |
    ForEach-Object { $_.Line | ConvertFrom-Json } |
    Sort-Object ts |
    Format-List *
```

若启动失败或请求中途断开，浏览器可能收不到编号。先按时间查 `worker`、`service`、`proxy` 和 `workspace` 相关事件。日志里的 `ts` 是 UTC 时间。下面的命令按本机时区显示最近 30 分钟日志文件中的警告和错误。

```powershell
$folder = Join-Path $env:LOCALAPPDATA 'YY-Research\Logs'
$since = (Get-Date).AddMinutes(-30)
Get-ChildItem -LiteralPath $folder -File -Filter '*.jsonl*' |
    Where-Object { $_.LastWriteTime -ge $since } |
    Select-String -Pattern '"level"\s*:\s*"(warn|error)"' -Encoding UTF8 |
    ForEach-Object { $_.Line | ConvertFrom-Json } |
    Where-Object { [DateTimeOffset]::Parse($_.ts).LocalDateTime -ge $since } |
    Sort-Object ts |
    Format-Table @{Name='时间';Expression={[DateTimeOffset]::Parse($_.ts).LocalDateTime}},service,event,status,reason,requestId -AutoSize
```

## 对照事件判断故障位置

每个 `.jsonl` 文件每行一条 JSON。文件名中的数字是写入日志的进程号，重启后可能变化。Windows 的 Python 启动进程与实际工作进程有时使用不同的 PID，跨进程先按请求编号核对。定时任务与后台作业可能有独立编号，进程级事件也可能没有请求编号。

| 文件 | 优先查看的事件 |
| --- | --- |
| `host-*.jsonl` | `workspace.ready`、`workspace.listening`、`workspace.listen.error`、`workspace.reused`、`uninstall.open.error` 和退出结果 |
| `orca-host-*.jsonl` | Agent 的 `operation.*`、`desktop.*`、`status.error`、`pair.*`。只覆盖 YY 的接入和管理操作，Orca 客户端内部事件由 Orca 管理 |
| `<模块>-host-*.jsonl` | `service.change.*`、`worker.bind.error`、`worker.exit`、`proxy.timeout`、`proxy.connection.error`、`http.aborted`。小记、小技还会记录任务、MCP 或审查事件及相应的 Orca 调用 |
| `read-<PID>.jsonl` | `paper.parse.*`、`provider.request.*`、`provider.rejected`、`provider.auth`、`provider.quota`、`orca.ask.*` 和 `orca.translate.*` |
| `write-<PID>.jsonl` | `tinytex.install.*`、`tinytex.download.retry`、`tinytex.cleanup.error`、`compile.result`、`tex.exit`、`tex.timeout`、`assistant.turn.*`、`assistant.interrupted`、`assistant.recovery.*` 和 `assistant.outcome` |
| `note-<PID>.jsonl` | `vault.startup.*`、`vault.register.*`、`selection.save.*` 和 `selection.load.*`。Read 论文摘要联动还可查 `note-host-*.jsonl` 的 `paper.sync.*` 和 `paper.queue.error` |
| `skills-<PID>.jsonl` | `catalog.sync.*`、`catalog.throttled`、`github.timeout`、`library.preview` 和 `library.install.*` |

- **服务没起来**　核对端口、`worker.spawn`、`worker.ready` 和 `worker.exit`。启动握手失败时不会转发给占用端口的其它程序。
- **请求慢或中断**　`durationMs` 是本层总耗时。Python 的 `headersMs`、`firstByteMs` 是从请求开始到发出响应头、首个非空响应体的毫秒数。`chunks` 是数据块数量，`complete` 表示响应是否发完。首块可能是进度提示。宿主和服务耗时有重叠，不能直接相加。
- **HTTP 200 但任务没完成**　流式接口可以先返回响应头，再在业务层报告失败。继续查看同一编号的业务事件、`ok`、`reason`、`exitCode` 和恢复记录。Read、Write 的 `orca.verify.*` 记录调用前的环境核验，`orca.command.*` 记录调用本身。代理断开时请先核对原任务，避免重复发送。
- **需要定位代码**　异常可包含 `errorType`、系统错误码、受控分类和 `frames`。栈帧只保留定位信息，使用相同版本的代码核对行号。

## 日志级别与保存

默认级别为 `info`。需要追踪复现步骤时，先保存工作，退出已运行的 YY，再从程序目录用 PowerShell 启动新实例。复用已运行的 YY 不会改变它的环境变量。

```powershell
$env:YY_LOG_LEVEL = 'debug'
# 可选，改用独立的本机可写目录
$env:YY_LOG_DIR = Join-Path $env:LOCALAPPDATA 'YY-Research\DebugLogs'
.\YY-Research.exe
```

源码版最后一行用 `.\YY-Research.cmd`。排查后退出 YY 并关闭这个终端，正常双击启动即可恢复默认设置。

| 级别 | 用途 |
| --- | --- |
| `debug` | 增加请求开始、常规探测、代理响应头、部分 Orca RPC 调用耗时等 |
| `info` | 默认记录主要请求、业务结果、耗时、告警及错误 |
| `warn` | 只看异常状态、受限、部分取消和失败 |
| `error` | 只看严重错误 |
| `off` | 关闭 YY 诊断文件写入，已有文件仍保留 |

单文件约 5 MiB 后轮转，同名保留最多 3 个历史文件，后缀依次为 `.1`、`.2`、`.3`。按模块和进程类型分别清理 14 天以上的旧文件，并按每组约 50 MiB 的预算清理较早的文件。清理在服务写入、启动或轮转时进行。目录只读、磁盘空间不足、队列积压或进程被强制结束时，部分记录可能缺失。日志写入失败不阻断正常请求。

## 反馈问题前

只分享对应时间、版本、操作步骤和必要的事件行。YY 的诊断文件使用字段白名单，排除论文或笔记原文、消息内容、请求正文、文件路径、命令参数、查询串、配对链接、密钥及异常原文。时间、请求编号、工具类型、操作种类和耗时仍可能反映使用习惯，分享前请复查。Orca 自身、控制台、LaTeX 编译日志和第三方工具的输出各有自己的规则。

开发时由 [宿主日志模块](src/yy/diagnostics.mjs) 和 [Python 日志模块](src/yy/diagnostics.py) 写入。新增事件请用常量名称、枚举和数值指标，勿透传错误消息、用户输入或整个对象。验证时可运行 `node --test tests/integration/diagnostics.test.mjs` 与 `.venv\Scripts\python.exe -B -m unittest discover -s tests/yy`。
