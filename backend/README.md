# YY 后端

YY 的本机 API 按能力放在 `backend/src/<能力名>/`。[workspace.mjs](src/workspace.mjs) 将接口接入开发、预览及[便携启动服务](../scripts/launch-yy.mjs)。默认只监听 `127.0.0.1:5173`。按[项目说明](../README.md)启动即可。

| 本机接口 | 用途 |
| --- | --- |
| `GET /api/yy/health` | 启动器识别已有 YY 工作台 |
| `GET /api/yy/services/{read或write或note或skills}` | 只读查询状态、忙碌标记与实时连接，不启动 Python 进程。状态和操作响应仅在 `running` 时包含 `address`，值为当前 Python 进程的 `127.0.0.1:端口`，不返回令牌或进程编号 |
| `POST /api/yy/services/{read或write或note或skills}` | 同源 JSON 操作，要求 `X-YY-Action: 1`。传 `action` 为 `start`、`stop` 或 `restart`，用户明确确认断开实时连接后才带 `confirmLive: true`。冲突返回 409，已停止的业务路由返回 503，显式启动后恢复 |
| `GET /api/orca/status` | 先检查本机 Orca 公开网页，离线时再检测安装位置、运行进程和安装包 |
| `GET /api/orca/status?manage=1` | 插件管理及设置页额外核对实例身份，返回 `canStop` 和可管理时的 `instanceId`。本次启动并通过核验时另有 `ownedBySession: true` |
| `POST /api/orca/diagnostics` | 按需检查桌面端安装、版本和本机默认配置，返回 `desktop`、`profile` 和 `agents` |
| `POST /api/orca/desktop` | 请求打开经校验的 Orca 桌面程序，不传入自定义参数或改写配置 |
| `POST /api/orca/start` | 用户点击后以无窗口模式启动已验证的 Orca，等待网页就绪 |
| `POST /api/orca/pair` | 用户点击「连接本机 Orca」后请求运行时配对链接。仅允许同源、无参数、无请求体的操作，成功返回 200，禁止缓存 |
| `POST /api/orca/stop` | 用户确认后只停止本项目启动且通过核验的后台，等待进程退出与端口释放 |
| `POST /api/orca/restart` | 确认原实例已停止后再执行原有启动流程，停止失败时不会继续 |
| `POST /api/orca/download` | 按 Windows 架构下载官方安装包，校验后允许安装 |
| `POST /api/orca/install` | 重新验证安装包，打开交互式安装向导 |

两个设置接口使用下述同源 POST 校验，成功返回 200。诊断会合并进行中的请求，完成后不缓存结果。桌面端打开期间拒绝并发启停操作，并使旧的停止确认失效。

[Note 服务](src/note/service.mjs) 向 YY 注册生命周期接口及[小记](src/note/agent.mjs)。Note 在独立 Python 环境和进程中提供网页、静态资源以及同源 API，默认只监听 `127.0.0.1:6772`。YY 不代理笔记 CRUD。启动方式及存储位置见 [Note 使用说明](../README.md#note-笔记)。本机运行默认免登录，外部网页不能跨源读取笔记。不要将端口转发到公网。

Note 运行时，`5173` 上的 `GET /api/note/agent` 读取当前会话。该路径下的 `GET /catalog` 检测本机小记，按 Harness 返回模型及思考强度，不返回本地目录。创建表单使用 `POST /options`、`/create` 和 `/create/disconnect`。创建及重试撤销均要求用户确认，临时配对只由服务端管理。写请求须提供相同 Origin、`X-YY-Action: 1` 和 JSON。

`POST /send` 在唯一的本机小记 Bot 下使用原生支线对话，支持 `live` 及 `selection.agent`、`selection.model`、`selection.effort`，返回 NDJSON。只有已安装、已启用且 Orca 允许新建聊天的 Harness 可供选择。已有支线依靠 Orca 的 `agent-session.switch-provider.v2` 切换。宿主不支持时会提示新建对话或更新 Orca。关闭流式后仍保留进度、审批和最终答复。

`/answer` 提交工具审批或问题回答，`/stop` 请求停止，`/new` 清空当前会话引用。发送与审批均核对支线归属。笔记库的真实路径由服务端写入任务提示，前端只能指定库内已保存笔记的相对路径。Bot 仍使用 Orca 自己的主目录，YY 不再登记文件夹项目。工具和文件操作由 Orca 执行，结束后 YY 通知编辑器更新目录。运行中不能通过插件管理重启或停用 Note。断开浏览器不取消任务，重连时读取已有状态，不重发指令。

小记的 `POST /api/note/agent/send` 和小编的 `POST /api/write/projects/{uid}/assistant` 接收可选 `images` 数组。每项包含 `name`、`mimeType`、`data`，数据使用纯 Base64。拒绝传入本机路径或任意附件句柄。[Orca 图片传输](src/orca/orca-images.cjs) 在已核实的对话中分块上传，发送原生图片引用。项目恢复记录只保存回执与摘要值，原图由 Orca 管理。

对应的 `POST /api/note/agent/commands` 和 `POST /api/write/projects/{uid}/assistant/commands` 不带 `command` 时查询当前 Harness 的可用命令。执行时只接受 `compact`、`plan` 和 `default`。服务端核对已保存的会话归属和上一轮状态，浏览器不能指定原生会话 ID。[执行逻辑](src/orca/orca-commands.cjs) 只通过 Orca 的会话接口操作。其余智能体文本命令沿用消息通道。

小记的 [自动化](src/note/automations.mjs) 通过 `GET /api/note/agent/automation` 检测本机日程，通过同路径的 `POST` 保存设置、请求补记或核对论文，写入要求 `confirm: true`。`GET /api/note/agent/automation/activity` 仅读本地进度和目录版本。浏览器不能指定运行命令、库路径、Bot ID 或任意计划。日程交给 [Orca 原生计划](src/note/diary-cron.mjs)，[日记技能](src/note/skills/yy-agent-diary/SKILL.md) 分页获取当日本机结构化聊天证据并按日期维护索引。

[小记专属技能](src/note/skill-binding.mjs) 通过 Orca 的 `bots.skillProjects.scan` 核实本机小记的自有目录。初始化、检测 Bot 和首次对话时，[Markdown 安装器](src/note/markdown-binding.mjs) 会自动准备 [NoteDiscovery-markdown](src/note/skills/notediscovery-markdown/SKILL.md)。源码目录和标识用小写，Orca 中的技能名保留大小写。副本带有库路径和基于 Bot、笔记库与正文计算的校验值。升级只更新同一小记和库的未改动副本。`GET /api/note/agent/catalog` 的 `markdown` 字段只返回状态和提示。

用户在 YY 开启每日总结时，[日记技能绑定](src/note/diary-binding.mjs) 只在小记专属目录建立指向本项目的技能入口，关闭后只移除原样入口。手动和定时调用同时受开关约束，读取历史前还要核对 Bot ID 和原生计划。文件冲突、指向库外的链接和旧计划目标变动均需先核对。

Read 在导入事务内写入 `paper_outbox`，由 YY 的 `read.paper.created` 事件通知 [论文订阅](src/note/paper-subscription.mjs)。订阅绑定唯一小记的 ID，按创建时间与上次恢复订阅时间的较晚者过滤入库事件，离线时保留既有偏好。提供方由工作台按服务生命周期注册。私有 [论文接口](src/read/paper_events.py) 只通过当前后台的控制通道调用，执行前后检查库标识和论文 ID。不要通过浏览器公开应用令牌或 PDF 的绝对路径。

Note 随主仓库维护。修改笔记业务逻辑请从 [API](src/note/backend/main.py)、[文件操作](src/note/backend/utils.py) 和 [搜索索引](src/note/backend/note_index.py) 入手。编辑器位于 [frontend](src/note/frontend/)，由 [独立进程](src/note/__main__.py) 直接提供。发布前端变更时更新 [VERSION](src/note/VERSION)，以刷新浏览器和 Service Worker 的版本缓存。不要把个人笔记、插件状态或虚拟环境提交到仓库。

[启动命令检查](src/orca/agent-diagnostics.mjs)通过 Node.js 内置 SQLite 只读查询当前账户 `local-default` 配置中 Codex、Claude Code、Gemini CLI 的 `agentCmdOverrides`。有覆盖时优先检查该命令，无覆盖时核对 PATH、常用安装目录及支持的 Orca 托管文件。结果只有名称、标识、来源类别、状态与原因，不包含完整路径、启动参数、环境变量或配对信息。缺少配置、结构不兼容或无法使用 SQLite 时返回待确认。常规状态轮询不访问配置库。

状态中的 `available` 表示本机 Orca 自带网页就绪。另有 `supported`、`installed`、`running`、`downloaded`、`operation` 和可选的 `error`。网页就绪时直接返回可用，跳过安装包检查。`operation` 取值为 `null`、`download`、`install`、`start`、`stop` 或 `restart`。

启动器把本次启动的 PID 和进程创建时间写入当前项目的 `.cache/orca-serve.instance`。目录不可写时仅在当前 YY 进程内保留。停止和重启请求还需携带 `X-YY-Instance`，与管理面板查询到的身份匹配。Windows 在执行时再检查记录、会话、安装路径、签名、主窗口、启动参数和监听端口。遇到外部实例、过期记录或不能验证的状态，YY 不会终止进程。

当前 Windows 无窗口启动方式没有连接到可发送 Ctrl+C 的终端。确认后会直接结束目标进程，不对进程树或全部同名程序执行操作。连接可能断开，正在执行的任务可能中断。

## YY 退出时的清理

关闭 YY 启动窗口或按 Ctrl+C 时，启动器停止接收请求，并调用本机服务的 `shutdown()`。浏览器不发送退出请求。关闭标签页或刷新页面不影响服务。启动器的第二次调用如果只是打开已有工作台，就不会接管该工作台的后台。

自动停止仅针对本次 YY 启动或重启后收到实例标识的无窗口后台。发现现有服务或读到旧的项目记录，不会取得自动停止权限。Windows 上由独立的隐藏 Node.js 辅助进程启动 Orca。正常退出时收到清理请求，控制台突然关闭时通过进程间通信断开得知退出。两种路径合并为一次操作，停止前再次核对记录和进程身份。若刚启动尚未监听，最多等到启动后 30 秒。核验失败时保留进程。手动停止失败后不会在退出时重试。

新增后台服务时，把请求处理函数加入 [工作台服务清单](src/workspace.mjs)，为它提供幂等的异步 `shutdown()`，只清理自己创建的资源。工作台等待所有清理操作完成，单项失败不阻止其他清理。需要处理启动器突然结束的独立进程还要在启动时安排断开检测。

## Orca 连接和安装

YY 用固定参数 `--serve --serve-bind 127.0.0.1 --serve-port 6768 --serve-no-pairing --serve-refuse-public` 启动无窗口服务。后端先探测网页就绪状态，因此没有桌面窗口也能识别正常运行的服务。启动不会创建新配对。若已有可用的运行时，YY 直接复用，保留其原配置。

网页不可用时，当前 Windows 会话中已打开的 Orca 主窗口会令 `running` 为真。仅有终端守护程序或崩溃报告进程时仍允许启动。若进程无权读取安装目录且没有找到其他有效安装，接口返回 503 和 `code: "access-denied"`，插件显示权限提示并保留重新检测入口。

[操作接口](src/orca/service.mjs)仅接受来自本机工作台同源、带 `X-YY-Action: 1` 的 POST，不接收外部命令、路径或下载地址。下载、安装和启停操作返回 202 后由插件继续查询状态。同一操作会合并，不同操作同时提交会返回 409。启动程序和安装包都要通过 Windows 数字签名、签署方及产品名检查。具体检测和调用见 [Windows 适配层](src/orca/windows.mjs)与 [PowerShell 脚本](src/orca/windows.ps1)。

配对前后都会核对本机 6768 监听进程、Windows 会话、安装路径、固定回环地址的启动参数及配套程序签名。普通桌面实例不满足固定绑定条件，仍可使用原生手动配对。通过验证后执行本机 CLI 的 `pair --environment local --address 127.0.0.1 --json`，仅向发起方返回目标为 `ws://127.0.0.1:6768` 的运行时链接。配对期间再次提交或要求更改服务状态会返回 409。YY 不自动重试、不记录命令输出、不把链接写入状态接口或持久化存储。链接交给 Orca Web 后，是否连接成功由原生网页显示。

Agent 插件直接加载 `http://127.0.0.1:6768/web-index.html`。Orca 网页负责配对、保存授权和建立 WebSocket 连接，YY 状态接口不接收配对信息。YY 不提供 Orca 静态资源或网页代理。

## YY 公共能力

Read 和 Write 各自提供业务接口，插件之间通过 YY 的同源 HTTP 接口协作。公共模块不导入具体插件。[边界测试](../tests/integration/plugin-boundaries.test.mjs)检查前端和 Node.js 导入，并在禁用另一个插件包的进程里分别加载 Python 服务。

| 位置 | 职责 |
| --- | --- |
| [前端公共组件](../frontend/src/shared/) | Bot 创建表单、Orca 目标说明、Markdown 排版和翻译服务摘要类型。插件提供 Bot 身份、请求函数和手动创建流程。 |
| [YY Python 包](src/yy/) | 服务生命周期、Bot 请求校验、可见文本提取、本机 Orca 校验、子进程通信与对话回执。每个服务独立持有任务、会话和授权状态。 |
| [Orca 客户端](src/orca/bot.cjs) | 建立连接、查询创建选项、提交任务、处理实时事件和核验回复。Read 决定小译和小释的目标及上下文，Write 管理小编与论文目录的对应关系。 |

## Skills 接口

[Skills 代理](src/skills-proxy.mjs) 在 YY 内转发同源请求。独立的 [Python 进程](src/skills/api.py) 在 `127.0.0.1:6773` 验证进程令牌。源码版用 `npm.cmd run setup:skills` 准备环境，打包入口使用 `--skills`。浏览器统一访问 5173。

| 路由前缀 | 职责 |
| --- | --- |
| `/api/skills/catalog` | 本地搜索和分页、按 ID 加载版本固定的 README、技能说明及文件。SQLite 数据存入 `catalog.sqlite3` |
| `/api/skills/catalog/{id}?preview=readme`、`?preview=skill` | 分别请求仓库说明或所选的 SKILL.md。共享目录无文件树时使用 [GitHub Contents API](https://docs.github.com/en/rest/repos/contents)，按提交、路径和 Git 文件摘要缓存正文 |
| `/api/skills/catalog/{id}/files?commit=…`、`/file?path=…&commit=…` | 用户选择查看配套文件后获取清单和内容，校验所属技能与提交版本 |
| `/api/skills/sync` | GET 查询状态。POST 传 `{"shared":true}` 更新公共索引，传 `{}` 按本机主题补充采集，传 `query` 或 `repos` 检索新关键词或指定公开仓库。通过 `/sync/cancel` 取消 |
| `/api/skills/settings`、`/test`、`/cache/clear` | 读取和修改配置、测试 GitHub、清理文档缓存。Windows 通过当前用户的 DPAPI 保护 Token，只给官方 API 请求添加凭据 |
| `/api/skills/library` | 预览 GitHub 与上传来源、查看文件、按已预览版本确认下载、检查更新、按版本显示使用方和删除保护 |
| `/api/skills/library/binding` | POST 传 `consumer`、`name`、`version`、`enabled`。小记、小译、小释、小技分别使用 note、translate、explain、finder。原 /note 路由保持兼容 |
| `/api/skills/library/orca` | GET 列出已核实的本机工作区和离线关联。POST 只收目标 ID、技能名、版本及开关，开启时重新核实。论文项目使用 Write 的项目接口 |
| `/api/skills/agent/review` | 确认后在新的小技支线审查当前技能及用户勾选的少量文本。拒收带工具的回复，不复用聊天历史或手动检索技能，不自动批准、重发或安装 |
| `/api/skills/agent` | YY 宿主的[小技适配](src/orca/skills-agent.mjs)，复用 Orca 支线、审批和工具。模型回复中的仓库仅列为候选，下载由用户另行操作 |

[公共目录](src/skills/snapshot.py)首次载入 [bundled](src/skills/bundled/) 的数据，默认仓库来自 `source.txt`，可用 `YY_SKILLS_CATALOG_REPO` 覆盖默认值。用户设置的 `catalogRepo` 优先。开启 `catalogAuto` 后，服务启动时检查一次，之后每小时检查一次，限流期间按可重试时间推迟。客户端检查 main 分支的 `data/manifest.json`，仅当内容变化且版本有效时下载 `data/catalog.json.gz`。校验压缩长度、SHA-256、解压大小、路径、时间和条目数量，在一次 SQLite 事务内替换。摘要只能校验数据一致性，请只使用可信的索引仓库。列表搜索不请求 GitHub。首次预览按指定提交请求公开文件，使用个人 Token 时先核对仓库可见性。校验文件名、大小、内容摘要和 UTF-8 编码后缓存正文。

未缓存完整文件树时，成员配套文件按 [GitHub Git Trees API](https://docs.github.com/en/rest/git/trees) 逐层定位到技能目录，只递归读取该目录。先按最近的 `SKILL.md` 划分文件归属，再将该成员的清单单独缓存。仓库根目录技能、目录超过八层的技能和下载预检沿用全仓校验。清除文档缓存同时清除按需读取的配套文件清单。

清单仍兼容 schema 1。可选的 `packages`、`described` 与目录内容复核，`pending` 来源于采集队列。`checkedAt`、`nextRunAt`、`runStatus` 可在目录内容未变时独立前进。设置接口中的 `catalogNextCheck` 是本机下次检查时间。缺少采集状态的旧清单仍可载入，未知数据留空。补全名称和简介时沿用本机分类函数，保留已读取的配套文件和更完整的本地信息。

GitHub REST 限流通过 HTTP 429 的 `retryAt`、`tokenRequired` 和 `Retry-After` 返回。后台任务通过 `nextRetry` 和 `tokenRequired` 通知前端。匿名 REST 调用受限时可直达 Token 设置。补充采集保留原有开关 `autoSync` 和本机时间 `syncTime`。

[路径规则](src/skill-paths.mjs)统一提供数据位置。预览会话短期驻留内存，确认安装时重新校验版本与文件内容。GitHub 文件树固定到提交，较小仓库优先读取该提交的 ZIP，按清单校验后仅保存选中技能。共享库会核对旧版 Write 项目引用，小记只在手动聊天时使用已启用且通过校验的技能。Read 的翻译请求仍通过 `/api/read`，译文缓存位于当前浏览器。

[共享技能](src/shared-skills.mjs)按 Bot 和版本核验 SQLite 记录及文件摘要。小译仅使用技能说明节选，小释和小技按需读取，Orca 保留工具权限管理。小技审查的静态提示无法代替权限隔离。已授予的权限仍然生效。共享目录由 YY 注入，各插件通过公开 HTTP 接口或共享基础设施交互。

[Orca 适配](src/skills/library_orca.py)通过[工作区发现](src/orca/skill-projects.mjs)获取可用项目，排除远程、隐藏、Bot 专属、Write 和库目录。启用仅在所选目录创建原生技能副本。关闭核对全部文件，保留同名原生技能和本机修改。原生工作区作用域由同目录客户端共享。

## Write 接口

[Write 代理](src/write-proxy.mjs) 与 [Read 代理](src/read-proxy.mjs) 复用 [Python 进程管理](src/python-proxy.mjs)。源码版运行 `npm.cmd run setup:write` 准备通用依赖。[进程入口](src/worker_server.py) 为 Read 和 Write 分别绑定 `127.0.0.1:6770` 和 `127.0.0.1:6771`。每次启动都生成独立令牌，仅在当前子进程就绪后转发请求。绑定失败时报告对应端口，保留占用程序，不再尝试其他地址。便携包使用同一运行时，传入 `--write` 启动独立写作进程。浏览器使用工作台的 5173 端口。

并行测试可用 `YY_READ_PORT` 和 `YY_WRITE_PORT` 指定隔离的本机端口，显式传 `0` 让系统为测试实例选择空闲端口。日常使用保留默认值。

| 入口 | 职责 |
| --- | --- |
| [项目和文件](src/write/projects.py) | `/api/write/projects` 下管理论文、模板、主文件、版本、差异、恢复与导出。写入校验当前 revision。 |
| [编译](src/write/compiler.py) | `/api/write/compilers` 检测本机引擎。各项目的编译结果、日志、PDF 与定位单独维护。 |
| [写作助手](src/write/assistant.py) | 检测唯一的本机小编，按项目、Bot 和对话分别绑定 Orca 原生项目聊天。支持确认创建、实时连接、原生工具、交互审批与提问。未连接时仍能手工编辑和编译。 |
| [Write 技能](src/write/skills.py) | 公开 GitHub 和本地文件共用[本机技能库](src/yy/skill_library.py)。每篇论文独立选择版本及启停，已启用技能位于项目内的 `.agents/skills`。 |

`GET /api/write/assistant` 返回小编和本机支持的 Harness、模型、思考强度。发送时通过 `selection` 指定 `agent` 和可选的 `model`、`effort`。只修改项目会话，跨 Harness 切换需要 Orca 支持 `agent-session.switch-provider.v2`。不支持时保留原对话并提示用户。不会更新 Bot 全局默认值或权限。

当 `conversations` 为真时，使用 `GET /api/write/projects/{uid}/conversations?botId=…` 列出本项目对话，向相同路径 POST `{botId}` 新建。查询 `messages` 或发送 `assistant` 时携带 `conversationId`。原有会话使用 `default`。项目私有库保存标题、问答和 Orca 支线映射，导出论文时不包含这些数据。浏览器不能指定原生支线 ID。

当 `messageActions` 为真时，用户消息和小编回答分别带稳定 ID、UTC 时间或空值。向 `conversations` 提交 `{botId, conversationId, messageId, action}` 可从回答创建分支（`branch`），或回到提问前（`rewind`）。两个操作均保留原对话，不改动论文版本。发送 `replyTo` 时仅接受当前对话内消息 ID，服务端解析内容。

当 `turnRecovery` 为真时，断流可以用原请求体 POST 到 `/api/write/projects/{uid}/assistant/recover`。此路径只允许接回已有任务，按项目、对话、Bot、原始请求指纹及回执校验，永不发起新的模型请求。已提交的结果直接读取历史。写作服务区分等待窗口、传输故障和明确的 Agent 终态。对没有原始版本信息的旧回执，可向 `assistant/recover-previous` 提交 `{botId, conversationId}` 只读找回问答，原始回复不写入论文。

当 `previousReply` 为真时，项目下的 `GET assistant/previous?botId=…&conversationId=…` 仅读取未同步回执是否存在。用户选择「找回答复」后才请求 `assistant/recover-previous`，复核当前项目、聊天及回执，再补写对话记录。没有可信版本范围时不生成 Diff 或回退入口。

Write 的 NDJSON 在普通模式仅传输心跳、必要状态、最终答复或错误。只有已连接实时写作的初稿任务（`mode=draft`）按本轮范围传输 `delta` 和 `tool`。重连后 `snapshot: true` 的文本覆盖临时预览，工具按 `id` 更新，状态为 `running`、`done` 或 `error`。工具摘要做脱敏和长度限制，不进入问答历史。Orca 将中间工具日志标为截短时，Write 通过原生项目历史核实最终正文。

微调任务（`mode=refine`）不传入实时设备，保留心跳、审批、问答、找回答复和最终历史。前端入队时固定模式、Bot 和对话，按项目串行派发。上一项同步完成后再读取下一项的 `revision`。浏览器切换对话不会切换运行中任务的归属，服务端继续限制每个项目同时只有一项写入任务。

任务结果与历史的 `changes` 记录每个文件的增删统计。项目下的 `GET diff?fromRevision=…&toRevision=…` 可加 `summary=true` 只取统计，或用 `path` 与 `kind` 取得单个文件的全部差异。版本范围严格绑定本项目，统计与正文从同一对版本计算。

当 `nativeWorkspace` 为真时，首次发送按服务端项目 ID 解析绝对路径，在 Orca 复用或登记本机 folder，核对工作区和聊天归属。新映射与旧 Bot 支线分开。权限审批、工具、模型执行归 Orca。写作请求可带 `engine` 和手动修复时的 `repairId`，回复文本仅用于展示。任务内由小编使用文件工具及本机编译器自主修复。停止与连接异常均须核实实际结果，无法核实的记录只在用户确认后通过 `POST assistant/finish` 结束。

收到带有 `prompt` 的 `blockedOn` 时，前端在当前小编对话展示审批或问题。用户确认后调用 `POST /api/write/projects/{uid}/assistant/respond`，提交 `turnId`、`promptId` 与 `optionId` 或 `answers`。只有原任务进程持有原生标识，提交前再次核实项目、会话、任务、卡片版本及选项。重连只恢复当前卡片，不重放用户决定。无法确认结果时不重试。实时反馈连接只负责流式展示，审批和回答不依赖它。

项目的 `GET sync?revision=…` 检查工作目录，返回 `project`、`taskActive`、`taskUncertain`、`buildKey` 和版本变动时的 `files`。短期日志标识只在当前进程有效。监测主文件目录或项目根部的 `.yy-build` 及同名输出，拒绝链接及不完整 PDF，失败时保留上一次有效预览。手动编译默认 `manual=true`，自动预览传 false。工作目录、已验证的压缩基线与 SQLite 逆向变更共同支持快照、差异和恢复。外部工具运行时拒绝并行写入，浏览器保留草稿。任务只在最终有差异时发布版本。回答的 `before` 可指向隐藏草稿，按 `before` 和 `revision` 请求 diff 或恢复，避免覆盖任务开始前的未编译修改。

本机技能库由「设置 → Write」和「项目库」共用。通过 `GET /api/write/skills` 获取全部已安装版本。在此路径下用 `POST /github` 或 `POST /upload` 读取清单，`POST /preview` 预览，`POST /install` 按预览版本保存，不创建项目或启用技能。全局和各项目的预览令牌各自独立。确认卸载后调用 `POST /remove`，按名称和版本清理库记录和核验过的停用副本。若仍启用、回收站仍引用或文件校验失败，返回 409。

项目页通过 `GET /api/write/projects/{uid}/skills` 获取当前项目的选择。在此路径下用 `POST /reuse` 离线选用库中版本，切换时传入预期旧版本 `replace` 并保留原启停状态。`POST /manage` 的 `enable` 和 `disable` 只切换该项目。项目级导入接口为旧客户端保留。

`YY_WRITE_DATA` 默认指向 `%LOCALAPPDATA%\YY-Research\Write`。当前论文在 `projects/<id>`，其余索引、逆向差分、私有数据等应随整个目录一起备份。避免绕过服务直接覆盖文件。测试可使用空目录和 `YY_WRITE_ORCA_DISABLED=1`。

[Write 选段翻译](../frontend/src/plugins/write/translation-api.ts)每次打开或重试都通过 YY 网关请求 `GET /api/read/providers?cached=true`。只有选中需重新检测的小译时才请求 `GET /api/read/providers`。外发授权限定在本项目标签内，服务配置或模型变化时重新确认。`POST /api/read/translate` 只提交选段、语向、服务、模型和配置版本。Read 后台提供翻译服务，手动停止后不影响小编、项目编辑与编译。

保存中断时，Write 按项目核对 `pending/<id>` 的记录。无法恢复的项目在 `GET /api/write/projects` 中带有 `recoveryPending: true` 和 `recoveryDetail`。该项目的常规操作以及涉及它的整组删除、还原和清空暂停。其他项目照常使用。共享数据库或数据根目录故障仍会报告。

- 向 `/api/write/projects/{uid}/recovery/retry` POST `{revision}`，仅重试该项目，保留原有校验。回收站内的重试不会还原删除状态。
- 若列表提供 `recoveryCanCompare`，可 GET 同一项目的 `recovery/preview` 查看保存前备份与当前文件的差异。仅支持可验证的单文本文件替换，且其他文件未变。向 `recovery/keep` POST 预览返回的 `{revision,token}` 表示确认保留磁盘内容。再次核验通过后，原稿和磁盘内容均可从版本历史访问。确认前发生变化会拒绝提交，请重新查看差异。

## 选段笔记和只读查阅

Read 通过 YY 同源接口 `GET /api/note/read-notes/{paperId}` 请求单篇笔记的 `{items,path}`。同址 POST 使用 JSON 和 `X-YY-Action: 1`，携带选段 `id`、`page`、`rects`、`quote`、`text`、`title` 和 `filename`。编辑时带上最近读到的 `previousText`，冲突返回 409。论文和选段 ID 都为 32 位小写十六进制。该接口允许 Note 从闲置状态按需启动，手动停服后返回 503。

[Note 代理](src/note/service.mjs)只转发上述两个操作。科研笔记插件在库内校验路径和文件，按论文生成 Markdown，保存后更新索引和日志。相关实现见 [read_notes.py](src/note/backend/read_notes.py)。Read 与 Note 不互相导入。

[yy-note-read](src/yy/skills/yy-note-read/SKILL.md) 由宿主提供给小释、小编、小记和小技，工具执行沿用 Orca。YY 不把笔记正文随请求批量注入。小译和隔离审查不附加该技能。原生工作区通过共享技能接口按用户选择安装，保存版本以支持升级后安全关闭。

## Read 接口

在根目录运行 `npm.cmd run setup:read` 准备虚拟环境。[本机代理](src/read-proxy.mjs) 在第一次请求时启动 [Python 服务](src/read/)，生成一次性的进程令牌，仅在回环接口之间使用。关闭 YY 后子进程退出。Windows 发布包使用 `app/runtime/yy-read/yy-read.exe`。源码模式缺少 Python 时返回 503，不阻止其他模块使用。

浏览器只访问当前 YY 来源。POST 和 PATCH 需要同源 Origin 和 `X-YY-Action: 1`。错误返回 `{detail}`。用户配置的供应商密钥不返回给浏览器。数据位置与翻译接入见[主说明](../README.md#read-文献库)。

| 路由 | 用途 |
| --- | --- |
| `GET /api/read/items` | 取得当前索引，包括稳定 ID、目录关系、收藏、回收状态、最近阅读和书签 |
| `POST /api/read/folders` | 以 `{name,parentId}` 创建文件夹，根目录的 parentId 使用 null |
| `POST /api/read/files?parentId=…` | multipart 的 file 字段存一份 PDF，根目录省略参数 |
| `PATCH /api/read/items/{id}` | 可改 name、parentId、favorite、bookmarks 或设置 recent 为 true。删除和恢复单独传 deleted |
| `GET /api/read/items/{id}/pdf` | 返回 PDF，支持 Range |
| `GET /api/read/items/{id}/annotations` | 查询当前文献的高亮和已完成问答，按选段分组 |
| `POST /api/read/items/{id}/annotations/highlight` | 传 `{anchor,highlighted,color?}`，可选 yellow、green、blue、pink、purple、orange。省略时沿用已有颜色，新标注默认黄色。返回更新后选段或 null，取消高亮保留问答 |
| `POST /api/read/items/{id}/annotations/ask` | 传 `{anchor,question,revision}`，NDJSON 返回新增正文 `{delta}`、最终 `{group}` 或失败帧 `{detail,status}`。空增量为心跳。重新生成也用该接口，按新轮次追加已完成的回答 |
| `POST /api/read/items/{id}/annotations/delete` | 传 `{id,answerId}` 删除一条，省略 answerId 删除这组选段的问答，保留高亮 |
| `GET /api/read/xiaoshi` | 后台检测小释，返回 state、hint、revision、agent、model、paperContext。paperContext 为 true 表示支持附带当前论文信息。显式刷新加 `?refresh=true` |
| `GET /api/read/xiaoshi/options` | 只读查询本机智能体、已发布的模型目录、推理档位、权限模式和临时配对清理状态 |
| `POST /api/read/xiaoshi/create` | 用户点「连接并创建」后，传 `{confirm:true,purpose,agent?,model?,effort?,permissionMode?}`。只创建本机「小释」。返回 state、pendingDisconnect |
| `POST /api/read/xiaoshi/create/disconnect` | 传 `{confirm:true}` 重试撤销此次创建留下的配对，不能指定目标设备 |
| `GET /api/read/xiaoshi/live` | 仅读取小释独立的实时配对状态 |
| `POST /api/read/xiaoshi/live` | 用户确认后传 `{connect:true}`，断开传 `{connect:false}`。不共用小译配对 |
| `GET /api/read/providers` | 12 项服务的类别、配置状态、外发标记、模型和配置版本 revision |
| `GET /api/read/providers?cached=true` | 快速读取本机配置和已有小译状态，无需等待 Orca 检测。小译的 `needsProbe` 提示前端是否需要在后台更新 |
| `GET /api/read/settings` | 表单默认值、配置来源、hasKey、proxyMode 和 defaultProxyMode，不含密钥 |
| `POST /api/read/providers/{id}/discover` | 检测支持此操作的服务的可用模型。小译通过重新检测同步 Orca 配置 |
| `POST /api/read/providers/{id}/test` | 用固定英文样例测试，可能计费，不保存 |
| `POST /api/read/providers/{id}/save` | 校验并保存。按需传 url、appId、key、region、agent、models 数组、proxyMode 和 revision。省略 key 保留旧密钥，更换地址或腾讯接入方式须重新输入 |
| `POST /api/read/providers/{id}/clear` | 传 revision，清除选定服务的本机覆盖项，恢复启动时的默认配置 |
| `POST /api/read/translate` | 传 provider、revision、model、source、target 和 text，LLM 另传成对的 paperId 与 contextId。响应 `{text}`。最长 5000 个字符，通常 35 秒超时，Orca 为 65 秒 |
| `POST /api/read/translate?stream=true` | 同样的请求体。LLM 返回 NDJSON，每行 `{delta}` 为新增译文，最终 `{text}` 为核对后的完整译文，`{detail,status}` 表示出错。普通引擎仍返回 JSON |
| `POST /api/read/translation-context/close` | 传 paperId 和 contextId，释放 HTTP 模型的标签历史。幂等，保留论文关联的 Orca 聊天 |
| `GET /api/read/orca/live` | 查询 Read 进程中的小译实时配对状态。仅返回 `connected` 与可选的 `pendingDisconnect`，不发起配对 |
| `POST /api/read/orca/live` | 仅接受 `{"connect":true}` 或 `{"connect":false}`。由用户确认连接或主动断开，不能传入目标地址、设备、会话或密钥 |

[选段记录](src/read/annotations.py)使用 `library.sqlite3` 的 `paper_annotations` 和 `paper_answers`。anchor 包含 32 位十六进制 id、原文 text 和 rects，每个矩形按 1 起始页码 page 及页内比例 x、y、w、h 定位。正文最多 20,000 字符，问题最多 5,000 字符。仅成功答完才保存本地问答。回收站保留记录。删除 YY 问答不修改 Orca。

[小释](src/read/orca_translate.py)只用唯一匹配的本机原生 Bot，按论文和目标隔离聊天，保留 Orca 设置。仅主动提问、追问或重答时，服务用文献 ID 读取最新文件名、PDF 题名、总页数和文献库副本的真实路径，附上选段页码、原文与问题。客户端不能指定文件路径。发送前复核文献仍有效且路径未被重定向。小释可按现有权限查阅该 PDF，实际调用取决于智能体和工具。实时通道与小译分别授权、撤销。停止时仅对核验过的轮次尝试取消，其余情况保留回执供下次核对，避免误停其他操作。

[配置与存储](src/read/provider_config.py)按服务单独写入当前数据目录的 `translation-settings/`。Windows 使用当前用户的 DPAPI，其他系统以 0600 文件权限存放。界面保存优先于进程环境变量及旧版 `translation.env`。请勿将配置目录打包或提交到仓库。

HTTP 服务可在 `discover`、`test` 和 `save` 中传 `proxyMode`。`direct` 禁用 HTTPX 的环境代理，`system` 跟随系统或进程代理。省略时保留当前偏好。旧配置自动使用服务默认值，百度、腾讯、有道、火山为 `direct`，其他服务为 `system`。本机回环地址始终直连。仅 `save` 落盘，翻译使用保存的设置。Orca 通过本机程序执行，不接收此参数。

[翻译调度](src/read/translation.py)按服务构造请求。paperId 必须对应可读文献，contextId 是每次打开论文时生成的随机标识，两者都是 32 位小写十六进制字符串。缺省时保持单次翻译。两项 ID 均不出本机。普通引擎与连接测试不携带历史。

[模型上下文](src/read/translation_context.py)按文献、标签、服务版本、模型与语向隔离，每组请求串行。最多 64 组，每组最多保留 4 轮、12,000 字符，闲置 30 分钟后不再复用。只记入完整成功的问答。Ollama、OpenAI 兼容和 Claude 的系统指令及每轮用户消息都说明语向与翻译限制，末行以 JSON 封装原文。

[小译适配](src/read/orca_translate.py)核验本机 Orca 后台及签名。`GET /api/read/providers` 和 `GET /api/read/settings` 返回 `botMode`、`botHint` 和只读的 `agent` 与 `models[0]`。原生模式使用「小译」Bot 的智能体和模型，未指定模型时按该智能体在 Orca 的默认配置解析。`default` 表示交由运行时决定。没有本机小译时，内置模式沿用 Orca 默认配置。

`POST /api/read/providers/orca/save` 传 `{revision}` 或 `{}` 重新检测。传入 `agent` 或 `models` 会被拒绝。旧版 Read 的 Orca 偏好文件留在原处，不再读取。翻译请求中的 `model` 仅用于核对目标。发送前若检测到目标变化或聊天使用了与指定模型不一致的模型，Read 暂停发送。`test` 发送固定例文。测试可用 `YY_READ_ORCA_DISABLED=1` 禁止真实检测。

[小释直接表单](../frontend/src/plugins/read/bot-setup.ts)仅在确认后请求独立的临时本机配对。服务重新检查同名 Bot、智能体及所选参数。专用连接发送一次固定的 `bots.create`，完成后尝试立即撤销。结果不明时先复查，不自动重发。与浏览器、实时翻译和实时问答的配对独立。

[原生创建窗口](../frontend/src/plugins/read/bot-setup.ts)用于小译及用户主动选择的原生小释表单。跨窗口消息只用于可选的表单辅助，不作为创建凭据。由用户在 Orca 中确认。`POST /api/read/providers/orca/save` 传 `{}` 请求实时检测小译，不写配置。

[本机聊天适配](src/read/orca-bot.cjs)使用 Orca 的运行时客户端。仅在收到翻译或测试请求后建立聊天，优先使用本机唯一可用的「小译」Bot，否则使用内置小译的专用目录。`agent.send` 只发送一行中文翻译要求、空行及原文。连续选择同一段时用结构化会话回执验证本轮回复，聊天里不附加编号或身份说明。

Read 在 `library.sqlite3` 的 `paper_chats` 表中按文献 ID 和实际 Bot、Agent、模型的组合摘要关联聊天。表中另存会话 ID、上轮摘要及待确认回执 ID 和提示摘要，不保存原文、译文或配对凭据。标签、语言、临时配置版本和关闭操作不影响关联。重新划词时丢弃过期预览，已提交的请求继续核验，下一轮等待上轮结束。中断后先复查上次回执，无法核验时停止发送，不自动换支线。设置页例文不绑定论文。

原生小译要求明确选择「请求批准」(`ask`)。适配程序每次发送前读取当前会话的 `agentSession.options`，若未使用 Low，仅对明确支持 Low 的模型通过 `agentSession.setOption` 更新这份会话并确认结果，失败时不发送。不会写入全局配置或修改已有 Bot。

普通模式使用 `agent.read` 检查消息快照，可能只看到首字和最终回复。用户确认连接后，[实时通道](src/orca/orca-live.cjs)通过本机运行时申请独立配对，仅接受 `ws://127.0.0.1:6768`。配对具有运行命令的权限，未申请桌面控制。YY 使用 Orca 安装包的加密、鉴权和响应解析模块检查运行时，每轮根据 `agent.send` 回执在专用连接上订阅 `agentSession.subscribe`，完成或中止时关闭该连接。普通模式、检测与测试不发起配对。退出前先由 Read 尝试撤销本次设备，再关闭受管 Orca。异常退出后请在 Orca 核查授权。

[实时正文处理](src/orca/orca-live-text.cjs)核对会话、轮次、提交指纹和提示，按事件顺序处理快照、重置和增量。相同游标与版本可以带来新的 `textAppend`，偏移按未裁剪字符串的 UTF-16 长度计算。完成仍须通过 `agent.wait` 及 `agent.read` 校验。断流时只等待同一请求，不会重新发送。已核对 Orca 1.4.305 的内部协议，升级时请复测。

[流式响应处理](src/read/http_stream.py)读取 OpenAI 兼容和 Claude 的 SSE、Ollama 的 NDJSON 或兼容网关的普通 JSON。只读取正文字段，过滤跨分片的思考标签。只有成功完成后才写入论文上下文。中断不重发。模型端的 Low 档位与阅读器隐藏推理输出分别控制。

请求正文只经标准输入传入适配程序，不写入命令行。Orca 会保存聊天记录。取消后已发出的消息仍可能执行。YY 不自动配对、不审批工具请求、不重发超时消息。提示词约束不能替代 Orca 权限控制。
