# YY 开发与后台管理

YY 的本机 API 按能力放在 `backend/src/<能力名>/`。[workspace.mjs](src/workspace.mjs) 将接口接入开发、预览及[便携启动服务](../scripts/launch-yy.mjs)。默认只监听 `127.0.0.1:5173`。按[项目说明](../README.md)启动即可。

[Agent](src/orca/README.md) · [Read](src/read/README.md) · [Write](src/write/README.md) · [Note](src/note/README.md) · [Skills](src/skills/README.md) · [排查日志](LOGGING.md)

各模块的使用、配置、存储位置与接口都在上方的模块文档中。本页介绍工作台共用的启动方式、插件管理、开发和打包。

## 启动与入门

Windows 用户可以从 GitHub 的 **Code → Download ZIP** 下载源码，解压后双击根目录的 [YY-Research-Desktop.cmd](../YY-Research-Desktop.cmd) 打开桌面端。首次运行需要联网，启动器会自动准备 Electron、Node.js、uv、Python 和项目依赖并构建工作台。网络中断后可再次双击重试。请保留自动生成的 `.cache`、`.venv`、`.venv-note` 和 `node_modules` 目录。

也可双击 [YY-Research.cmd](../YY-Research.cmd) 在浏览器打开 [YY](http://127.0.0.1:5173/)，无需 Electron。先开桌面端或先开网页版都会复用同一个工作台。若先开网页版，请保留 YY-Research 启动窗口。

**第一次使用**时可以点「开始体验」，也可以从欢迎页直接选 Agent、Read、Write、Note 或 Skills。想先了解各模块如何协作，可在「设置 → 入门指南」选择「体验完整科研流程」。这套演示使用预设内容，不调用模型。

点 × 或按 Esc 暂停。进度保存在当前浏览器中，可从「设置 → 入门指南」继续、重看、选择进阶主题或关闭自动引导。「清理示例数据」仅关闭当前标签页的练习，不会删除下载的文件和真实资料。

桌面窗口点 × 默认询问，可记住「收起到托盘」或「退出并停止后台」的选择。退出前请先保存工作并等待任务完成。若只使用网页版，关闭 YY-Research 启动窗口或在该窗口按 Ctrl+C 可退出工作台。关闭或刷新网页不会停止服务。

## 管理插件和后台

点击左下角 **插件** 查看后台状态和监听地址，或单独启动、停止、重启服务。Orca 使用 `127.0.0.1:6768`，Read 使用 `127.0.0.1:6770`，Write 使用 `127.0.0.1:6771`，Note 使用 `127.0.0.1:6772`，Skills 使用 `127.0.0.1:6773`。后台重启时沿用原端口，未运行时地址显示「—」。端口被占用时，请先核对占用程序，释放端口后再点「启动」。

浏览器访问 YY 仍使用 `127.0.0.1:5173`。YY 负责内部服务的认证。Write 的选段翻译通过 `/api/read/translate` 使用 Read 服务，手动停止 Read 后，需先启动 Read 才能继续翻译。

- **开关**　关掉 Read、Write、Note 或 Skills 时停止对应服务并卸载界面，重新打开时启动服务。普通切换左侧工具只会隐藏面板。
- **停止**　只暂停服务，保留当前插件界面和未发送内容。点「启动」可恢复。停止对同一个 YY 的所有标签页生效。
- **重启**　单独更新一个 Python 服务，保留当前项目和论文。正在编译、写作或传输文件时请等待任务结束。若有实时连接，确认后会撤销该服务的临时配对，恢复实时功能时需再点一次插头。
- **Agent**　Orca 与论文工具共用。停用 Agent 时，若 Orca 由本次 YY 启动，可选择「仅隐藏」或「停用并停止」。结束 Orca 可能中断任务，请先保存工作。插件开关不会停止从外部接入的 Orca。

升级时，请先保存工作、断开实时连接，从旧版桌面端退出 YY。若旧后台由网页版启动，请在原启动窗口按 Ctrl+C 停止，再双击新版的 `YY-Research.exe` 或 `YY-Research-Desktop.cmd`。仅刷新网页无法更新正在运行的工作台主服务。

## 本机管理接口

| 本机接口 | 用途 |
| --- | --- |
| `GET /api/yy/health` | 启动器识别已有 YY 工作台 |
| `GET /api/yy/services/{read或write或note或skills}` | 只读查询状态、忙碌标记与实时连接，不启动 Python 进程。状态和操作响应仅在 `running` 时包含 `address`，值为当前 Python 进程的 `127.0.0.1:端口`，不返回令牌或进程编号 |
| `POST /api/yy/services/{read或write或note或skills}` | 同源 JSON 操作，要求 `X-YY-Action: 1`。传 `action` 为 `start`、`stop` 或 `restart`，用户明确确认断开实时连接后才带 `confirmLive: true`。冲突返回 409，已停止的业务路由返回 503，显式启动后恢复 |

## YY 退出时的清理

无论当前工作台由哪个入口启动，桌面端都通过本机同一用户的私有 IPC 核对实例并请求退出。插件忙碌、有实时连接或无法确认状态时，退出前仍会提示。浏览器没有关闭工作台的 HTTP 接口，再次打开网页版只会连接已有服务。

选择「退出并停止后台」后，启动器停止接收请求，调用本机服务的 `shutdown()`，停止当前工作台管理的全部后台。已连接的网页也会断开。YY 会保留独立运行的 Orca 和已打开桌面窗口的 Orca。

Orca 后台的停止条件和异常退出处理见 [Agent 后台清理](src/orca/README.md#退出时的清理)。

新增后台服务时，把请求处理函数加入 [工作台服务清单](src/workspace.mjs)，为它提供幂等的异步 `shutdown()`，只清理自己创建的资源。工作台等待所有清理操作完成，单项失败不阻止其他清理。需要处理启动器突然结束的独立进程还要在启动时安排断开检测。

## YY 公共能力

Read 和 Write 各自提供业务接口，插件之间通过 YY 的同源 HTTP 接口协作。公共模块不导入具体插件。[边界测试](../tests/integration/plugin-boundaries.test.mjs)检查前端和 Node.js 导入，并在禁用另一个插件包的进程里分别加载 Python 服务。

| 位置 | 职责 |
| --- | --- |
| [前端公共组件](../frontend/src/shared/) | Bot 创建表单、Orca 目标说明、Markdown 排版和翻译服务摘要类型。插件提供 Bot 身份、请求函数和手动创建流程。 |
| [YY Python 包](src/yy/) | 服务生命周期、Bot 请求校验、可见文本提取、本机 Orca 校验、子进程通信与对话回执。每个服务独立持有任务、会话和授权状态。 |
| [Orca 客户端](src/orca/bot.cjs) | 建立连接、查询创建选项、提交任务、处理实时事件和核验回复。Read 决定小译和小释的目标及上下文，Write 管理小编与论文目录的对应关系。 |

## 开发入口

在 [插件目录](../frontend/src/plugins/) 添加带 `manifest.ts` 的插件即可扩展工作台。源码启动时会检查清单变化，发布便携包时需要重新打包。Read、Write、Note 和 Skills 各自按需启动独立的 Python 服务。`docs/` 是本地维护文档，Git 下载的源码不含这些文件。

| 要做的事 | 入口 |
| --- | --- |
| 修改工作区、左侧导航或插件管理 | [前端宿主](../frontend/src/shell/) |
| 维护 YY 公共能力 | [共享界面与类型](../frontend/src/shared/)、[Python 模型与进程管理](src/yy/)、[Orca 通信](src/orca/) |
| 调整 Agent 的检测引导、网页嵌入或后台控制 | [Agent 插件](../frontend/src/plugins/agent/) |
| 修改文献库、阅读器或翻译 | [Read 插件](../frontend/src/plugins/read/)和[Python 服务](src/read/) |
| 论文写作 | [Write 插件](../frontend/src/plugins/write/)和[独立服务](src/write/) |
| 笔记 | [YY 插件](../frontend/src/plugins/note/)、[Note API](src/note/backend/main.py)、[编辑器](src/note/frontend/app.js)和[页面布局](src/note/frontend/index.html) |
| 科研技能广场 | [Skills 插件](../frontend/src/plugins/skills/)、[目录和技能服务](src/skills/)、[小技](src/orca/skills-agent.mjs)和[共享技能库](src/yy/shared_skills.py) |
| 新增能力 | [插件目录](../frontend/src/plugins/)和[清单接口](../frontend/src/plugins/contract.ts) |
| 给插件增加本机 API | [工作台服务清单](src/workspace.mjs) |
| 验证插件从发现到卸载的流程 | [浏览器端到端测试](../tests/e2e/workspace.test.mjs) |

项目使用根目录的一份 npm 配置。以下命令都在项目根目录执行。本地文档索引和历史记录位于 Git 忽略的 `docs/` 目录。

### 启动开发服务器

先保存工作并退出已打开的工作台，避免占用 5173。如果已用源码启动器准备好环境，在装有 Node.js 24 的 PowerShell 中运行 `npm.cmd start` 即可开启热更新。

如需手动准备开发环境，请先确保当前终端可调用 Node.js 24 和 uv 或 Python 3.10–3.12，再依次执行以下命令。

```powershell
npm.cmd ci
npm.cmd run setup:read
npm.cmd run setup:note
npm.cmd start
```

Read、Write 和 Skills 使用同一个 Python 虚拟环境，Note 使用独立环境。测试 Node 与浏览器功能可用 `npm.cmd test`。验证 Read 服务可用 `.venv\Scripts\python.exe -m unittest discover -s tests/read -v`。

## 存储与卸载

先保存未提交的编辑和草稿，确认独立 Orca 会话的任务已结束。删除任何资料前，请在 YY 退出后备份 `%LOCALAPPDATA%\YY-Research`。多份便携版和源码版默认共用这里的数据，勾选删除会影响其他副本。

- **当前工作台仍在运行**　从「设置 → 存储与卸载」打开向导。确认时会先检查插件任务和实时连接。忙碌、连接未断开或退出状态未知时暂停。退出沿用 YY 现有流程，只停止本次 YY 启动并管理的后台。YY 无法核实用户单独运行的 Orca 会话是否空闲。
- **工作台已退出**　便携版双击同目录 `Uninstall.exe`，源码版双击 `Uninstall-YY.cmd`。独立入口不强制关闭占用 5173 或插件端口的进程。请保留完整程序目录直至清理结束。

| 选择项 | 默认行为 |
| --- | --- |
| 便携版程序 | 只删除当前包内置清单中内容匹配的文件、已识别的 Orca 进程记录和卸载器。用户添加、修改的文件及目录链接保留。源码版不清理程序、虚拟环境或项目缓存。 |
| 日志与缓存 | 清理默认日志、Agent 启动路径缓存和 Skills 的可再生文档缓存。保留已安装的 Agent、公共索引、下载库、设置及同步进度。 |
| Orca 安装包 | 仅清理 YY 记录且文件名、创建时间、大小和 SHA-256 都匹配的下载文件。旧包缺少记录时保留。 |
| 每日总结 | 仅勾选能核实的小记每日总结计划，移除时会同时移除该计划的运行记录。若计划仍在运行、离线或归属不明，保留计划并保护笔记库。留下计划时请注意它仍可能执行。 |
| Orca | 默认保留。单独选择后尝试打开 Orca 自带卸载程序或 Windows 应用设置，由用户另行确认。不会自动删除 Bot、聊天或其他工作区。 |
| TinyTeX | 默认保留。单独勾选「卸载由 YY 安装的 TinyTeX」并确认后，向导在工作台退出后核对当前 Windows 账户的安装清单，只清理 `%LOCALAPPDATA%\YY-Research\Tools\TinyTeX` 内身份和内容匹配的文件。用户新增、修改的文件和链接保留。v0.1.7 的安装没有专属清单，和手动安装的版本一样，只提供系统或官方指引。 |
| 用户配置与共享 Skills | 默认保留。可单独清除 Read 翻译和期刊评级配置（含 easyScholar 密钥）、Skills 的 GitHub Token 和偏好，或移除共享技能库。浏览器偏好、外部环境变量和已复制到项目的文件保留。 |
| Read、Write、Note | 三项独立选择，默认保留。永久删除前二次确认。删除 Read 不会删除归档在 Note 的选段笔记。删除 Note 包括附件、日记和归档笔记。 |

向导只处理默认存储布局。自定义目录需用户单独核对。YY 不扫描或移除用户创建的快捷方式。若有未处理的项目，请按向导提示核对，不要直接删除整个数据目录。

`GET /api/yy/uninstall` 查询本机支持状态。同源空 `POST` 需要 `X-YY-Action: 1`，只能打开本机窗口。网页不能提供命令、文件路径或删除选项。工作台通过本机子进程管道接受检查和退出请求。[向导代码](../scripts/uninstall/)与[打开入口](src/yy/uninstall.mjs)分开维护。

## 打包与验收

**Windows x64 便携包** 包含默认桌面入口 `YY-Research.exe` 和浏览器入口 `YY-Research-Web.exe`。两种入口共用[工作台启动器](../scripts/launch-yy.mjs)、插件、数据目录与卸载向导。详见[桌面版说明](../desktop/README.md)。

1. 在 Windows x64 上运行 `npm.cmd run package:windows`，在 `release/` 生成可运行目录、`YY-Research-Windows-x64.zip` 和 `SHA256SUMS.txt`。构建使用 Windows .NET Framework 的 C# 编译器，无需安装 Orca。可通过 `YY_PACKAGE_DIR` 指定独立输出目录。
2. 在同一终端分别运行 `npm.cmd run test:desktop:package` 及 `npm.cmd run test:package`，使用同一份包检查双入口、各插件、重复启动、校验文件和卸载清单。
3. 验证源码首次启动时，将 `YY_SOURCE_ARCHIVE` 指向受信任的项目源码 ZIP，运行 `node --test tests/windows/source-smoke.mjs`。这项测试会联网下载运行环境和依赖，再检查离线启动。

### 便携包许可验收

Windows 发行版支持 Windows 10 和 11。解压后先看包根目录的 [版权说明](../COPYRIGHT.md) 和 [第三方许可索引](../THIRD_PARTY.md)。打包前及解压验收都执行 [声明检查](../scripts/license-audit.mjs)，包含前端依赖、Note 浏览器库内嵌组件、Python 运行时、certifi 源码和随包技能目录。升级依赖应先核对实际包内版本、上游声明与源码要求，再更新资源和摘要。不得为通过检查直接跳过异常。

- Python 运行时的整理规则见 [说明](../resources/licenses/runtime/NOTICE.md)。更换解释器时请核对 Expat、libmpdec 版本和 Microsoft 分发条款。程序不会从系统工具目录收集 UCRT 或 API Set 用于分发。
- [前端嵌套许可](../resources/licenses/frontend/frontend-LICENSES.txt) 和 [Note 补充声明](../resources/licenses/note/THIRD_PARTY_BUNDLED.txt) 覆盖已核对的内嵌组件。自动验证可以发现文件缺失和已登记内容的变更，不能代替新增依赖的人工审查。

### 字体与许可

版本、版权及许可见[字体声明](../resources/fonts/NOTICE.md)。便携包在 `app/dist/fonts/` 保留同一份说明与许可。浏览器调用用户本机的系统字体，构建不复制 Windows 字库。

- `npm.cmd run build` 在生成前端后执行 `npm.cmd run check:fonts`。它核对 PDF.js 的 14 个标准字体、KaTeX 的 60 个字体文件以及配套声明。Read 和 Write 统一使用[随项目提供的 Liberation Sans 2.1.5](../resources/fonts/liberation-sans/README.md)。
- Windows 打包在压缩前、验收在解压后再次核对，覆盖 Note 的 21 个 MathJax 字体和两个 YY Vector 字体。文件缺失、内容被替换、未登记的字体文件或静态内嵌字体会中止流程。
- 更换字体时先核实上游授权、来源、字体名和版本，保留原始版权及许可，逐项复核并更新[校验值](../resources/fonts/checksums.json)。用 `node --test "tests/fonts/*.test.mjs"` 检查 PDF 渲染及发布拦截，再按上面的步骤验收便携包。校验值用于核对已审核的文件，无法自动判断新字体的授权范围。
