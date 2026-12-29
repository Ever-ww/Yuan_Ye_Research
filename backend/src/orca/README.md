# Agent · 本机 Orca

[快速开始](../../../README.md) · [界面源码](../../../frontend/src/plugins/agent/) · [连接和安装](#orca-连接和安装) · [接口](#agent-接口) · [后台管理](../../README.md#管理插件和后台) · [排查日志](../../LOGGING.md)

从工作台左侧进入 **Agent**。YY 负责检测、下载、启动和连接本机 Orca。打开会话、调用工具和权限审批由 Orca 处理。使用模型需要自己的智能体账号，可能产生费用。

## 安装归属与卸载

Windows 启动器和 Orca 适配层在 `%LOCALAPPDATA%\YY-Research\installation-manifest.json` 维护本机安装来源和下载凭据。下载目录中的同名文件不会自动认领。只有 YY 实际下载并核验成功的安装包，才会留下文件名、创建时间、大小和 SHA-256。安装来源仅供提示，不授予移除软件或停止已有进程的权限。请从「设置 → 存储与卸载」单独选择是否打开第三方卸载向导。详见[清理范围](../../README.md#存储与卸载)。

## 首次连接

| Agent 检测结果 | 接下来做什么 |
| --- | --- |
| Orca 网页服务已就绪 | 首次显示本机连接页。经新版 YY 提交过配对或选择直接进入工作区的浏览器会打开 Orca，复用仍有效的配对 |
| 已安装，未运行 | 点击「启动 Orca 后台」。如需同时使用窗口，可勾选「同时打开 Orca 桌面端」 |
| 未安装 | 点击「下载 Orca」，下载并校验后点击「安装 Orca」，按向导完成安装 |
| 普通桌面窗口已打开，网页服务尚未就绪 | 先等 12 秒。若下一次检测仍不可达，显示「连接本机 Orca」和「重新检测」，继续检查网页是否恢复 |

**点「连接本机 Orca」即可发起配对，无需填写配对码。** 若先打开了普通桌面端，保存工作后点「一键切换到后台」，YY 会请求桌面端正常退出、启动本机后台并接着配对。配对会刷新 Agent 并授权当前浏览器在本机执行命令，请只在自己信任的浏览器中操作。

- **已有配对**　展开「已有配对？」再点「使用已有连接」，不会申请新授权。默认只尝试本次。希望下次直接进入时，先勾选「下次直接进入工作区」。
- **手动配对**　打开[手动配对卡片](http://127.0.0.1:5173/index.html?plugin=agent&connection=manual)，粘贴 Orca 浏览器链接、访问链接或配对码，确认目标服务器后点「Connect」。点卡片右上角「返回本机连接」或按 Esc 可回到本机页。返回时会暂存本次输入，点「清空输入」、进入工作区或关闭页面后清除。清空输入不会删除 Orca 保存的服务器。
- **重新连接**　原生工作区没有顶部提示或侧栏连接按钮。如果看到带有「Clear saved server」的 Orca 原生表单，再点一次左侧已选中的 **Agent** 即可返回本机连接页，也可以在「插件 → Agent」中点「打开连接页」。点「返回工作区」可回到原页面，保留未发送的草稿。

首次下载 Orca 时，进度条从左向右填充，显示百分比、已下载量和安装包总大小。无法确认总大小时，进度条保持静止，显示已下载量和「总大小未知」。到达 100% 后单独校验数字签名，通过后才可安装。

网络中断或读取数据停滞 30 秒时，YY 会在同一次下载中自动重连，最多重试 3 次。只要持续收到数据，慢速下载可以超过 30 分钟。确认安装包未变化且服务器支持续传时，从已下载的位置继续。安装包变化或无法安全续传时从头下载。重试耗尽会清理本次临时文件，重新点击下载或重启 YY 后不复用旧断点。

点击「连接本机 Orca」后，按钮会显示等待状态和耗时，期间无需重复点击。

若希望保持普通桌面端运行，可取消切换，再用「已有配对？」或「手动配对」。启动、刷新和状态检测均不会申请新的授权。YY 只记录是否优先打开工作区，不读取跨域页面中的授权状态。链接交给原生网页后，实际连接结果以 Orca 为准。

YY 的手动配对卡片只读展示默认服务器名。网页在本地预览目标地址，提交时通过固定的 Orca Web 页面片段交接配对信息，不访问粘贴的网页地址，也不将配对码发给 YY 后端。若需更名或清除已保存的服务器，使用 Orca 的原生管理功能。

### 同时使用桌面端和网页

- **先从 YY 启动**　默认只开本机后台。勾选「同时打开 Orca 桌面端」后启动，YY 会等网页就绪并核验刚启动的实例，再让 Orca 打开窗口。「设置 → Agent → 打开 Orca 桌面端」也会复用这一流程。窗口和网页共用服务，浏览器首次配对仍需本人点击。
- **桌面端已经打开**　已配对的浏览器可选「已有配对？ → 使用已有连接」。普通桌面首次配对时，YY 会在检测到可切换的窗口后询问是否切换。切换可能中断正在运行的任务，确认前请先保存。若选择取消，可在 Orca 的「共享此电脑 → 此电脑」创建链接用于手动配对。由 YY 启动的后台即使打开了窗口也可直接配对。
- **服务暂不可用**　桌面端使用其他端口或没有启用网页时，YY 会先等待 12 秒。看到「Orca 网页服务未就绪」后，点「连接本机 Orca」可检查能否切换。请先保存工作，再点「一键切换到后台」。取消后保留桌面窗口。若网页自行恢复，YY 会回到原连接页或工作区。若 6768 被其他程序占用，请先处理占用再重新检测。YY 不会强制退出桌面端。
- **停止服务**　保留桌面窗口时，YY 不会接管或停止这个实例。如需手动停止 YY 启动的后台，先关闭桌面窗口，再到「插件 → Agent」重新检查管理状态。

[Orca 桌面与服务器使用说明](https://orca.dev/docs/remote-servers)介绍了两种入口。Orca 1.4.305 的[桌面启动代码](https://github.com/stablyai/orca/blob/v1.4.305/src/main/startup/runtime-startup/main-process-runtime-launch.ts)已启用 Web 服务。同一用户配置只运行一个实例。普通桌面进程没有固定回环绑定，[配对实现](https://github.com/stablyai/orca/blob/v1.4.305/src/main/runtime/rpc/server/pairing/pairing-offer-requests.ts)需要明确的“此电脑”范围才能确保不扩大监听。YY 不会仅凭链接地址是 127.0.0.1 就在普通桌面进程上调用 CLI 配对。

换电脑或遇到「找不到程序」时，打开左下角 **设置 → Agent**。这里会检查本机 Orca 桌面版本和 Agent 程序位置。列表先展示三项，优先显示配置异常、自定义命令和已找到的程序。点「查看全部 47 项」可滚动浏览，按名称或 Orca ID 搜索。展开异常项可查看原因和修复步骤。检查不会启动 Agent，也不会改写配置。

左侧栏、插件管理和连接引导由 YY 实现。Agent 直接加载 [Orca 自带网页](http://127.0.0.1:6768/web-index.html)。**本机 Orca 升级后，重启后台并刷新 YY 即可使用随新版提供的界面。** YY 无需重新打包。

## Agent 启动与路径

从 YY 启动或重启 Orca 后台时（包括确认切换后），[启动管理器](agent-launch.mjs)在 Windows 验证 Orca 数字签名的同时并行检查已注册的程序。验签失败时会停止启动。检测、设置页检查和直接配对都不会触发版本命令。

当前[注册表](agent-registry.mjs)与 [Orca v1.4.305 的终端 Agent 目录](https://github.com/stablyai/orca/blob/v1.4.305/src/shared/agent-launch/catalog/tui-agent-config.ts)核对过 47 个 ID、主命令、别名、依赖和平台限制。Windows 可检测其中 46 项，Claude Agent Teams 标为不支持。已在 Orca 中停用的项目跳过检测。目录数量与本机已安装数量、原生聊天支持的数量分别统计。

自定义环境变量名按 `YY_AGENT_<ID>_PATH` 生成，ID 改成大写、连字符改成下划线。下表列出部分示例。

| Agent | 验证命令 | 可选的启动环境变量 |
| --- | --- | --- |
| Codex | `codex --version` | `YY_AGENT_CODEX_PATH` |
| Claude Code | `claude --version` | `YY_AGENT_CLAUDE_PATH` |
| Gemini CLI | `gemini --version` | `YY_AGENT_GEMINI_PATH` |
| Cursor | `cursor-agent --version` | `YY_AGENT_CURSOR_PATH` |
| Qwen Code | `qwen --version` | `YY_AGENT_QWEN_CODE_PATH` |
| Qoder CLI China | `qoderclicn --version` 或 `qodercn --version` | `YY_AGENT_QODER_CN_PATH` |
| Hermes | `hermes acp --version` | `YY_AGENT_HERMES_PATH` |
| DeepSeek Harness | 检查 `dsh-tui` 或 `dst`，并验证配套的 `dsh --version` | `YY_AGENT_DSH_PATH` 指向启动程序 |

- **自定义路径**　优先使用 Orca 本机默认配置中的明确程序路径。使用默认命令时，也可在启动 YY 的环境中通过上表变量指定本机程序的完整路径，如 `D:\Tools\codex.exe`。仅探测与注册名称匹配的程序，忽略自定义命令中的额外参数。自定义解释器和脚本仍由 Orca 自行处理。若指定的绝对路径失效，需要修改或重置该配置，PATH 无法替换已写死的路径。
- **自动发现**　查找本机 PATH、用户目录下的常用安装位置、npm、pnpm、Volta、Bun、Orca 已完整安装的托管版本以及 VS Code 中的 Codex。版本探测只传入注册表指定的固定参数，不发起聊天，不检查登录或额度。最多同时运行 3 个版本检查进程，单次探测限时 4 秒，整个发现阶段限时 6.5 秒。缺少程序、命令失败或超时时保留其他结果。
- **缓存与隔离**　每次启动都将有效目录去重并加入 Orca 后台的 PATH。YY 进程和系统 PATH 保持不变。只在当前搜索范围内复用已验证的路径，文件被替换或更新后重新验证，文件消失后重新查找。缓存位于 `%LOCALAPPDATA%\YY-Research\AgentCache\paths.json`，可通过清理向导的日志与缓存选项移除。清理不会卸载 Agent。
- **新增 Agent**　在[注册表](agent-registry.mjs)增加 `cli(id, name, options)`。程序名默认取 `id`，可用 `command` 指定。用 `args` 指定固定的版本命令参数，`aliases`、`required` 和 `unsupported` 分别记录别名、依赖命令和不支持的运行环境。按需填写用户目录下的 `locations`、托管版本中的 `managed` 或自定义发现函数 `discover`。诊断页和后台启动共用这些规则。更改后运行 `node --test tests/windows/agent-*.test.mjs tests/integration/agent-diagnostics.test.mjs`。
- **同步 Orca**　升级时在 YY 根目录执行 `node scripts/check-orca-agents.mjs <Orca源码目录>`，默认使用 `.cache/orca-web/upstream`。脚本只解析版本和目录中的静态字段，差异会导致校验失败。人工核对新增命令与版本参数后再更新注册表。用户启动 YY 无需下载源码，也不会从远端加载任意命令。

## 启用工作区技能

在 [Skills](../skills/README.md#为不同工具启用技能) 下载并检查技能，然后在「设置 → Agent → 共享技能」为指定的本地工作区启用。默认关闭。确认前请核对工作区路径和技能内容，避免把不需要的技能提交到版本库。

### 让 Orca 查阅本机笔记

在 **设置 → Agent → 共享技能 · Orca 工作区** 中选工作区和技能目录，确认启用 [yy-note-read](../yy/skills/yy-note-read/SKILL.md) 后新开对话。启用时仅复制技能说明，工作区中的其他客户端也可能看到该文件。独立 Orca 使用 Windows 默认笔记库，若更改了库位置，请让 Orca 使用相同的 `YY_NOTE_DATA` 或在对话中指定目录。

没有工作区时，可以点击「复制单次查阅指令」，粘贴到本机 Orca 聊天，补充问题后再发送。复制操作包含技能文件路径，不会启用工作区技能。

YY 只提供技能说明位置和笔记库路径。Agent 按需用原生工具或已连接的只读 MCP 检索，读取的内容可能进入对话并发送给所选模型。技能要求只读，实际文件权限由 Orca 和运行环境控制。

## Agent 接口

| 本机接口 | 用途 |
| --- | --- |
| `GET /api/orca/status` | 先检查本机 Orca 公开网页，离线时再检测安装位置、运行进程和安装包 |
| `GET /api/orca/status?manage=1` | 插件管理及设置页额外核对实例身份，返回 `canStop` 和可管理时的 `instanceId`。本次启动并通过核验时另有 `ownedBySession: true` |
| `POST /api/orca/diagnostics` | 按需检查桌面端安装、版本和本机默认配置，返回 `desktop`、`profile` 和 `agents` |
| `POST /api/orca/desktop` | 激活已有桌面或后台窗口。未启动时先启动并核验本机后台，再请求打开窗口。不会自动配对 |
| `POST /api/orca/start` | 用户点击后以无窗口模式启动已验证的 Orca，等待网页就绪 |
| `POST /api/orca/pair` | 用户点击「连接本机 Orca」后请求运行时配对链接。仅允许同源、无参数、无请求体的操作，成功返回 200，禁止缓存 |
| `POST /api/orca/switch-and-pair` | 桌面切换二次确认。只接受同源空请求及最新的 `X-YY-Confirmation`，正常退出已确认的桌面实例后，启动后台并完成配对 |
| `POST /api/orca/stop` | 用户确认后只停止本项目启动且通过核验的后台，等待进程退出与端口释放 |
| `POST /api/orca/restart` | 确认原实例已停止后再执行原有启动流程，停止失败时不会继续 |
| `POST /api/orca/download` | 按 Windows 架构下载官方安装包，校验后允许安装 |
| `POST /api/orca/install` | 重新验证安装包，打开交互式安装向导 |

诊断与打开桌面端两个设置接口使用下述同源 POST 校验，成功返回 200。诊断会合并进行中的请求，完成后不缓存结果。桌面端打开期间拒绝并发启停操作，并使旧的停止确认失效。

[启动命令检查](agent-diagnostics.mjs)通过 Node.js 内置 SQLite 只读查询当前账户 `local-default` 配置中的 `agentCmdOverrides` 和 `disabledTuiAgents`。有覆盖时优先检查该命令，无覆盖时核对 PATH、常用安装目录及支持的 Orca 托管文件。结果只有名称、标识、来源类别、状态与原因，不包含完整路径、启动参数、环境变量或配对信息。缺少配置、结构不兼容或无法使用 SQLite 时返回待确认。常规状态轮询不访问配置库。

状态中的 `available` 表示本机 Orca 自带网页就绪。另有 `supported`、`installed`、`running`、`downloaded`、`operation` 和可选的 `error`。网页就绪时直接返回可用，跳过安装包检查。`operation` 取值为 `null`、`download`、`install`、`start`、`desktop`、`switch-and-pair`、`stop` 或 `restart`。

下载期间，`GET /api/orca/status` 还会提供 `downloadProgress`。其中 `phase` 为 `preparing`（准备）、`downloading`（下载）、`retrying`（重连）或 `verifying`（校验签名）。`received` 和 `total` 的单位为字节，重连时保留计数，总大小未知时 `total` 为 `null`。下载结束后移除该字段。

Windows 下载入口为根目录的 `download-orca.cmd`，由 [download.ps1](download.ps1) 读取实际数据流。分段响应使用 `Content-Range` 的完整大小。普通响应使用 `Content-Length`，缺失时尝试用强 ETag 核对同一文件的 HEAD 长度。续传重新访问官方发布地址，使用 `If-Range`，仅在标识、总大小与字节区间一致时追加。重定向地址和响应头不进入状态接口或日志。

启动器把本次启动的 PID 和进程创建时间写入当前项目的 `.cache/orca-serve.instance`。目录不可写时仅在当前 YY 进程内保留。停止和重启请求还需携带 `X-YY-Instance`，与管理面板查询到的身份匹配。Windows 在执行时再检查记录、会话、安装路径、签名、主窗口、启动参数和监听端口。遇到外部实例、过期记录或不能验证的状态，YY 不会终止进程。

当前 Windows 无窗口启动方式没有连接到可发送 Ctrl+C 的终端。确认后会直接结束目标进程，不对进程树或全部同名程序执行操作。连接可能断开，正在执行的任务可能中断。

## Orca 连接和安装

YY 用固定参数 `--serve --serve-bind 127.0.0.1 --serve-port 6768 --serve-no-pairing --serve-refuse-public` 启动无窗口服务。后端先探测网页就绪状态，因此没有桌面窗口也能识别正常运行的服务。启动不会创建新配对。若已有可用的运行时，YY 直接复用，保留其原配置。

网页不可用时，当前 Windows 会话中已打开的 Orca 主窗口会令 `running` 为真。仅有终端守护程序或崩溃报告进程时仍允许启动。若进程无权读取安装目录且没有找到其他有效安装，接口返回 503 和 `code: "access-denied"`，插件显示权限提示并保留重新检测入口。

[操作接口](service.mjs)仅接受来自本机工作台同源、带 `X-YY-Action: 1` 的 POST，不接收外部命令、路径或下载地址。下载、安装和启停操作返回 202 后由插件继续查询状态。同一操作会合并，不同操作同时提交会返回 409。启动程序和安装包都要通过 Windows 数字签名、签署方及产品名检查。具体检测和调用见 [Windows 适配层](windows.mjs)与 [PowerShell 脚本](windows.ps1)。

打开桌面端期间，状态接口的操作为 `desktop`。并发的启停、配对和重复打开会收到 409。核实普通桌面窗口时，配对预检返回 HTTP 409、`desktop-running` 和一次性 `confirmId`。此时不会关闭窗口。确认与该桌面实例绑定，限同一工作台地址使用，2 分钟内有效，新配对或其他启停操作会使其失效。

当网页不可达且有桌面窗口时，用户点击连接只触发桌面核验。服务端允许将已核实的空闲端口用于这次切换。6768 必须没有监听，或仅由同一个已核实的桌面进程监听。端口查询失败、存在多个监听或归属不明时拒绝切换。这个例外仅适用于桌面核验和确认后的正常关窗，不能用于签发配对链接。

确认后 Windows 再核对用户、会话、窗口、签名、启动参数、进程创建时间和 6768 监听归属。只发送一次正常关窗请求，最多等待 15 秒退出。遇到拒绝退出、实例变化或端口未释放，立即停止切换。正常退出后复用原启动流程，配对限定刚启动的后台。整个切换期间禁止并发启停和配对，浏览器最多等待 240 秒。若已成功启动但配对失败，可再点「连接本机 Orca」。

配对前后都会核对本机 6768 监听进程、Windows 会话、安装路径、固定回环地址的启动参数及配套程序签名。普通桌面实例不满足固定绑定条件，仍可使用原生手动配对。通过验证后执行本机 CLI 的 `pair --environment local --address 127.0.0.1 --json`，仅向发起方返回目标为 `ws://127.0.0.1:6768` 的运行时链接。配对期间再次提交或要求更改服务状态会返回 409。YY 不自动重试、不记录命令输出、不把链接写入状态接口或持久化存储。链接交给 Orca Web 后，是否连接成功由原生网页显示。

Windows 配对前检查和配对后复核各最多等待 30 秒，CLI 最多等待 12 秒，浏览器等待上限为 85 秒。若某个阶段超时，接口返回 HTTP 504 和对应的 `pair-check-timeout`、`pair-command-timeout` 或 `pair-recheck-timeout`。预检期间浏览器断开会取消后续申请，复核失败时不会交付链接。

Agent 插件直接加载 `http://127.0.0.1:6768/web-index.html`。Orca 网页负责配对、保存授权和建立 WebSocket 连接，YY 状态接口不接收配对信息。YY 不提供 Orca 静态资源或网页代理。

## 退出时的清理

自动停止仅针对本次 YY 启动或重启后收到实例标识的无窗口后台。发现现有服务或读到旧的项目记录，不会取得自动停止权限。Windows 上由独立的隐藏 Node.js 辅助进程启动 Orca。正常退出时收到清理请求，控制台突然关闭时通过进程间通信断开得知退出。两种路径合并为一次操作，停止前再次核对记录和进程身份。若刚启动尚未监听，最多等到启动后 30 秒。核验失败时保留进程。手动停止失败后不会在退出时重试。

## Bot 共享接口

小释、小编、小记和小技的工具型对话通过 [readTurn](orca-journal.cjs) 核对本轮结果及上一轮记录。Orca 的 `limited` 也可能由工具输出过长引起。YY 会按同一会话回查结构化历史，必要时向前翻页，核对轮次、提问和主助手的最终正文。只截短已结束的工具记录不影响已核实的回答。正文截断、会话不符、仍有待处理的审批或缺少验证依据时，不将该结果当作完整回答。

小译和小技的纯文本审查保留原始消息检查，不折叠或放行工具记录。实时通道只用于展示，最终结果还要单独校验。回查历史不会重新发送原请求或创建会话。

以下两个原生 Orca 能力由 [Write 的小编](../write/README.md#图片与命令) 和 [Note 的小记](../note/README.md#图片与命令) 共用。

小记的 `POST /api/note/agent/send` 和小编的 `POST /api/write/projects/{uid}/assistant` 接收可选 `images` 数组。每项包含 `name`、`mimeType`、`data`，数据使用纯 Base64。拒绝传入本机路径或任意附件句柄。[Orca 图片传输](orca-images.cjs) 在已核实的对话中分块上传，发送原生图片引用。项目恢复记录只保存回执与摘要值，原图由 Orca 管理。

对应的 `POST /api/note/agent/commands` 和 `POST /api/write/projects/{uid}/assistant/commands` 不带 `command` 时查询当前 Harness 的可用命令。执行时只接受 `compact`、`plan` 和 `default`。服务端核对已保存的会话归属和上一轮状态，浏览器不能指定原生会话 ID。[执行逻辑](orca-commands.cjs) 只通过 Orca 的会话接口操作。其余智能体文本命令沿用消息通道。
