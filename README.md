# Yuan_Ye_Research · YY 科研工作台

用 YY 在一台 Windows 电脑上读论文、记笔记、写 LaTeX、查找科研技能，也可以接入本机 Orca 使用智能体。界面在浏览器中打开，文献、论文项目和笔记默认保存在自己的电脑上。

**[下载 Windows x64 便携包](https://github.com/Ever-ww/Yuan_Ye_Research/releases/latest/download/YY-Research-Windows-x64.zip)**　·　[发布记录与校验文件](https://github.com/Ever-ww/Yuan_Ye_Research/releases/latest)

1. 将下载的 ZIP 完整解压到一个可写的文件夹。
2. 双击文件夹中的 **`YY-Research.exe`**，浏览器会自动打开工作台。无需安装 Node.js、Python、uv 或 Git。
3. 第一次可以先试「Read → 使用示例论文」或「设置 → 入门指南 → 体验完整科研流程」，无需账号和 API Key。

请保留 EXE 旁的 `app` 文件夹。下载和更新请认准本仓库的 Releases。便携包未进行 Windows 代码签名，可用 PowerShell 的 `Get-FileHash .\YY-Research-Windows-x64.zip` 将 SHA256 与发布页的校验文件比对。

| 想做的事 | 还需要什么 |
| --- | --- |
| 阅读 PDF、编辑笔记、管理 LaTeX 源码或浏览内置技能目录 | 可直接使用 |
| 编译真实论文或示例 PDF | 在「设置 → Write」检查本机 LaTeX。缺少时可选择 TinyTeX 等发行版 |
| 使用 Agent 和各个 Bot | 在 Agent 页按提示安装、启动和连接 Orca，使用自己的智能体账号 |
| 使用在线翻译、模型或下载更多 Skills | 需要联网，按所选服务配置。模型服务可能计费，Skills 公共索引默认无需个人 GitHub Token |

## 从源码启动

在 [插件目录](frontend/src/plugins/) 添加带 `manifest.ts` 的插件即可扩展工作台。源码启动时会检查清单变化，发布便携包时需要重新打包。Read、Write、Note 和 Skills 各自按需启动独立的 Python 服务。`docs/` 是本地维护文档，Git 下载的源码不含这些文件。

Windows 用户也可以从 GitHub 的 **Code → Download ZIP** 下载源码，解压后双击根目录的 [YY-Research.cmd](YY-Research.cmd)。第一次需要联网。启动器按需准备 Node.js、uv、Python 和项目依赖，随后构建工作台。无需提前安装开发工具。网络中断后可再次双击重试。使用源码时请保留自动生成的 `.cache`、`.venv`、`.venv-note` 和 `node_modules` 目录。

浏览器会打开 [YY](http://127.0.0.1:5173/)。使用期间请保留 YY-Research 启动窗口。再次双击会复用已经运行的 YY。

**第一次使用**时可以点「开始体验」，也可以从欢迎页直接选 Agent、Read、Write、Note 或 Skills。想先了解各模块如何协作，可在「设置 → 入门指南」选择「体验完整科研流程」。这套演示使用预设内容，不调用模型。

- Read 的「使用示例论文」可以练习选段、翻译、问答、高亮和记笔记，关闭示例后清空练习。
- Write 的「打开示例论文」可以查看两份 LaTeX 源文件，手动编译后下载 PDF 或直接下载源码 ZIP。编译需要本机 LaTeX。确认导入 ZIP 后才会创建真实项目。
- 点 × 或按 Esc 暂停。进度保存在当前浏览器中，可从「设置 → 入门指南」继续、重看、选择进阶主题或关闭自动引导。「清理示例数据」仅关闭当前标签页的练习，不会删除下载的文件和真实资料。

**关闭 YY-Research 启动窗口或在该窗口按 Ctrl+C 会退出工作台，并停止本次 YY 启动且身份核验通过的 Orca 后台。** 请先保存工作并等待任务完成。关闭或刷新网页不会停止服务。YY 会保留预先运行的服务和已经打开桌面窗口的 Orca。

| Agent 检测结果 | 接下来做什么 |
| --- | --- |
| Orca 网页服务已就绪 | 自动进入 Orca，复用该浏览器中仍有效的配对 |
| 已安装，未运行 | 点击「启动 Orca 后台」，服务就绪后自动进入，无需打开桌面窗口 |
| 未安装 | 点击「下载 Orca」，下载并校验后点击「安装 Orca」，按向导完成安装 |
| 已有桌面窗口，网页服务尚未就绪 | YY 会继续检测。要改用无窗口模式，可正常退出桌面端后再启动后台 |

**看到 Connect to Orca 时，点击 Agent 顶部的「连接本机 Orca」即可。** 这会刷新 Agent 并授权当前浏览器在本机执行命令，请只在自己信任的浏览器中操作。已有有效配对时会自动重连。首次提示在进入 Orca 操作或页面空闲 8 秒后自动收起，实际连接状态以 Orca 页面为准。

需要重新配对时，从左下角「插件 → Agent → 显示配对提示」找回按钮。一键配对适用于 YY 启动的本机后台。若正在使用普通 Orca 桌面端，可在「共享此电脑 → 此电脑」创建访问链接，用原生配对框手动连接。启动、刷新和状态检测均不会申请新的授权。

## 管理插件和后台

点击左下角 **插件** 查看后台状态和监听地址，或单独启动、停止、重启服务。Orca 使用 `127.0.0.1:6768`，Read 使用 `127.0.0.1:6770`，Write 使用 `127.0.0.1:6771`，Note 使用 `127.0.0.1:6772`，Skills 使用 `127.0.0.1:6773`。后台重启时沿用原端口，未运行时地址显示「—」。端口被占用时，请先核对占用程序，释放端口后再点「启动」。

浏览器访问 YY 仍使用 `127.0.0.1:5173`。YY 负责内部服务的认证。Write 的选段翻译通过 `/api/read/translate` 使用 Read 服务，手动停止 Read 后，需先启动 Read 才能继续翻译。

- **开关**　关掉 Read、Write、Note 或 Skills 时停止对应服务并卸载界面，重新打开时启动服务。普通切换左侧工具只会隐藏面板。
- **停止**　只暂停服务，保留当前插件界面和未发送内容。点「启动」可恢复。停止对同一个 YY 的所有标签页生效。
- **重启**　单独更新一个 Python 服务，保留当前项目和论文。正在编译、写作或传输文件时请等待任务结束。若有实时连接，确认后会撤销该服务的临时配对，恢复实时功能时需再点一次插头。
- **Agent**　Orca 与论文工具共用。停用 Agent 时，若 Orca 由本次 YY 启动，可选择「仅隐藏」或「停用并停止」。结束 Orca 可能中断任务，请先保存工作。插件开关不会停止从外部接入的 Orca。

首次从旧版升级时，请先保存工作，断开实时连接，退出旧版 YY 启动窗口，再双击 `YY-Research.cmd`。仅刷新网页无法更新正在运行的工作台主服务。

换电脑或遇到「找不到程序」时，打开左下角 **设置 → Agent**。这里会检查本机 Orca 桌面版本和 Codex、Claude Code、Gemini CLI 的程序位置。展开异常项可查看原因和修复步骤。检查不会启动 Agent，也不会改写配置。

左侧栏、插件管理和连接引导由 YY 实现。Agent 直接加载 [Orca 自带网页](http://127.0.0.1:6768/web-index.html)。**本机 Orca 升级后，重启后台并刷新 YY 即可使用随新版提供的界面。** YY 无需重新打包。首次从旧版 YY 独立网页切换过来时，可能需要用 Orca 的「访问链接」重新配对一次。

## 给小编和小记发送图片与命令

在 Write 或 Note 的输入框点击回形针、粘贴截图，或把图片拖入输入区。单条消息最多 4 张，合计不超过 4 MiB，支持 PNG、JPEG、WebP 和 GIF。点击缩略图可放大，点击图片旁的 × 可移除。仅发图片时默认请助手分析图片。图片交给 Orca 当前会话处理，需使用支持图片的模型。YY 重新载入聊天时只显示图片数量。要把图存入论文或笔记，请使用各自的文件上传入口。

输入 `/` 或点斜杠按钮打开菜单。用方向键和 Enter 选中命令，填写需要的参数后再按 Enter 执行。普通文本用 Shift+Enter 换行。

| 在哪里 | 命令 | 作用 |
| --- | --- | --- |
| 两个助手 | `/new`、`/clear` | 开启新对话，保留原来的 Orca 对话 |
| 两个助手 | `/harness`、`/model`、`/effort` | 打开相应的选择器，或在命令后加当前可用的名称，例如 `/effort low` |
| 已有 Orca 会话 | `/compact`、`/plan`、`/default` | 在当前会话支持时压缩上下文、切换到计划模式或恢复默认模式。菜单也会列出智能体报告的文本命令 |
| Write | `/compile`、`/skills`、`/技能名 要求` | 编译论文、打开项目技能选择、指定当前项目已启用的技能。初稿和微调均可用 |
| Note | `/summary`、`/wiki`、`/mcp` | 总结当前笔记、整理 Wiki、打开 Note 设置 |
| Note | `/NoteDiscovery-markdown 要求`、`/日记` | 使用小记的科研笔记技能。日记命令只在开启每日总结并加载技能后可用 |
| Write、Note、Skills | `/yy-note-read 查询内容` | 按需只读检索相关笔记，并给出库内出处 |

界面操作和会话设置请单独发送。其他斜杠命令按输入原文交给当前智能体，具体支持情况取决于 Harness。YY 不会把聊天输入当作本机终端命令执行。Write 的图片可随消息排队和切换对话，带图任务和命令单独执行，不使用 Steer。原生文本命令请勿同时附带论文选区或回复引用。

## Skills 科研技能广场

从左侧打开 [Skills](http://127.0.0.1:5173/index.html?plugin=skills)。源码版共用 Read、Write 的 Python 环境，缺少依赖时运行 `npm.cmd run setup:skills`。浏览技能和管理下载无需创建 Bot。

1. **发现**　首次打开使用内置的[公共技能索引](https://github.com/Ever-ww/Yuan_Ye_Research_Skills)。默认「科研优先」，按仓库名、主题和简介中的学术关键词排序，也可切换到 Star 或最近更新。普通搜索只查本机 SQLite，无需登录 GitHub 或调用模型。可输入「文献综述」「参考文献」「LaTeX 画图」等中英文关键词，结果按相关性排列，并显示匹配词。清空搜索框后恢复浏览时的排序。默认在 Skills 服务启动时和之后每小时检查一次更新。断网时保留本地目录。
2. **阅读与翻译**　每个 GitHub 仓库显示为一个技能包，输入包内技能名也能找到它。列表有外文简介时，点击「翻译本页简介」。打开技能包后，默认阅读仓库 README。「技能清单」支持中英文检索，例如用「参考文献」找到 citation 和 BibTeX 相关技能。展开单项可查看指令和配套文件。选段或全文翻译使用 Read 的引擎，确认后发送文本，可能产生费用。可切换原文、译文和对照，或在设置中清除缓存。
3. **下载与复用**　多技能包可点「下载全部」或「选择下载」，也可从清单单独下载。支持直接导入 GitHub 地址、单个 `SKILL.md` 或 ZIP。核对指令和风险后确认下载，跳过已有版本。更新保留旧版及原开关。下载不会运行脚本或自动启用，删除前先解除所有使用关系。
4. **小技找技能**　点击按钮展开聊天。按引导在 Orca 确认创建「小技」。可描述研究需求、附图或附文本，选择 Harness、模型和思考强度。GitHub 与联网搜索依赖所选智能体可用的工具和权限。点击插头启用实时反馈。YY 的对话列表保留到宿主退出，原生聊天记录由 Orca 保存。分支和回溯会携带近期文字另开支线。

**下载前审查**　在广场或 Write 的预览中选中一项，点「让小技审查」。默认只附上该技能说明、来源和文件清单等信息，配套文本自行勾选。确认发送后才会在 Orca 新建独立支线，模型可能计费并保留记录。说明最多 16,000 字，清单最多 60 个文件名，最多附 4 份文本，每份最多 3,000 字。关闭审查不会选中、下载或启用技能，已发给模型的内容无法撤回。

**开源不代表安全。** 恶意指令和脚本可能诱导 Agent 执行命令、修改文件或外发密钥及未公开论文。请核对来源、许可证、指令、依赖、脚本和授权。小技仅作辅助判断，可能遗漏风险。YY 要求只读文本，遇审批不自动批准，Orca 已授予的权限仍然有效。

### 为不同工具启用技能

在「Skills → 已下载」展开技能包，按名称和版本查看使用方。新下载的版本默认全部关闭。关闭后 YY 不再为后续任务提供它，已有会话可能仍保留先前的内容。

要按 Bot 查看，请在 **设置** 中进入 Read（小译、小释）、Write（小编）、Note（小记）或 Skills（小技），展开对应的「Orca · 名称」卡片，查看「已启用技能」。点击「重新检测」可刷新。共享技能会检查本机副本，Orca 自有技能按可用的 Harness 区分。小编按论文项目列出，小记单独显示 Markdown 与每日总结技能。清单反映当前配置和加载状态，无法证明某轮对话实际调用过某个技能。

| 入口 | 作用范围 |
| --- | --- |
| 小译、小释、小记、小技 | 四个开关独立。小译仅参考术语和译法，说明合计最多 4,000 字。小释和小技按需查阅资料。小记的手动聊天可用，内置 Markdown 和日记技能仍沿用原规则。小技审查不会注入检索技能。 |
| 小编 · 项目 | 选择一篇论文并确认，使用 Write 的项目级选择。不同项目互不影响，切换版本请在项目中操作。 |
| Orca 或「设置 → Agent → 共享技能」 | 选择已在本机 Orca 打开的普通工作区和技能目录，核对路径后再启用。Codex 等使用 `.agents/skills`，Claude 使用 `.claude/skills`。保持原生发现和调用方式，可新开对话后尝试 `$技能名` 或 `/技能名`。 |

工作区技能可能被 Git 收录，也可能被同目录的其他客户端发现。YY 不写入用户全局技能目录，不覆盖同名原生技能。关闭时仅移除未被修改的 YY 副本。工作区离线仍可关闭，文件已变动时请备份移走该副本后再解除关联。

**遇到 GitHub 限流**　可等提示的时间过后再试，或点击「设置 GitHub Token」进入「设置 → Skills」。通过[申请 GitHub Token](https://github.com/settings/personal-access-tokens/new)创建只读公开仓库的细粒度令牌，粘贴、测试连接并保存。令牌只供本机访问 GitHub API，Windows 通过当前用户的 DPAPI 保护。云端采集使用 GitHub Actions 的临时令牌，不需要个人密钥。已配置 Token 时仍可能限流。仓库权限错误与普通 ZIP 下载受限会单独提示。

**扩大搜索范围**　点击「搜索 GitHub」后才会把搜索词发给 GitHub。对于能识别的中文科研词，还会用相应的英文查询仓库名称、简介和 README。若提示还有候选，用相同关键词再次点击即可继续，进度只在本次 Skills 服务运行期间保留。也可以点击「补充采集」，按设置中的主题和关键词扩展本机目录。

**收录范围**　专门的科研技能库保留整包。应用和混合仓库按技能名称、目录和已有简介筛选。比如 Hermes Agent 的卡片只列出科研技能，点击「下载全部」只下载清单中的技能及配套文件。仓库 README 仍可能介绍整个应用。手动导入 GitHub 地址或 ZIP 可自行选择。更新目录不会删除已下载的技能。

**索引状态**　在「设置 → Skills → 公共技能索引」查看技能包数、包内技能总数、等待检查的仓库、技能简介覆盖率、目录更新时间和下次计划采集时间。点「立即同步」获取最新已发布目录。下次本机检查时间由本地服务计算，和云端采集分开。收录和简介统计按筛选后的公共目录计算，同一技能可能被多个仓库收录。

**更新来源**　独立仓库的 [GitHub Actions](https://github.com/Ever-ww/Yuan_Ye_Research_Skills/actions/workflows/sync.yml) 每小时第 17 分钟计划运行，实际时间可能延迟。轮换 35 组查询与开源导航，每轮最多运行 30 分钟。普通和搜索请求分别预留 10% 的额度。常规请求约 60% 发现新仓库、25% 补全技能信息、15% 检查旧仓库，空余请求可以调剂。每轮仓库数随额度和处理成本变化。普通用户无需自行部署或填写 Token 即可同步。

升级 YY 后，若内置目录较新，Skills 启动时会离线更新同一来源的旧目录，保留自定义索引源和较新的本机数据。设置可改公共索引仓库、关闭自动检查，也可开启独立的本机定时补充采集。后者默认关闭，使用本机额度，错过后在当天启动 Skills 时补一次。仅同步公开元数据，技能正文和配套文件按需读取。目录收录不代表安全或质量认证。

默认数据目录为 `%LOCALAPPDATA%\YY-Research\Skills`。可在启动前用 `YY_SKILLS_DATA` 指定数据目录或用 `YY_SHARED_SKILLS_DATA` 单独指定共享技能库，变更路径不会自动搬迁文件。下载不会自动启用技能或执行脚本。静态检查只能提示常见风险，启用前请核对来源、许可证、实际指令和工具权限。

采集按批次进行。GitHub 的可见范围、搜索索引和限流会影响收录结果。可通过地址直接预览未收录的仓库。采集接口参考 GitHub 的[仓库搜索](https://docs.github.com/en/rest/search/search)、[时间范围语法](https://docs.github.com/en/search-github/getting-started-with-searching-on-github/understanding-the-search-syntax#query-for-dates)、[文件树](https://docs.github.com/en/rest/git/trees)与[请求限额](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)。

## 在 Read 记笔记

在 PDF 中选中文字，点 **记笔记**。输入想法后点 **保存笔记**，也可以按 Ctrl+Enter。点页边的笔记图标可展开、编辑或收起。打开目录中的「笔记」可查看本篇列表、刷新或跳回原文。收起气泡会保留草稿，关闭或刷新 PDF 标签前请保存。

Note 初始化时会建立 `个人笔记/Read个人笔记/`。同篇论文的不同选段追加到同一份 Markdown，包含原文、页码、时间和手写内容。同一选段再次打开可编辑原笔记。手动整理文件时请保留文件名末尾的 12 位标识和文中的 YY 注释。若其他窗口修改了笔记，重新读取、核对内容后再保存。

首次打开论文可按需启动已启用的 Note。手动停止或禁用 Note 后，先在插件管理中恢复，再回到气泡点「重新读取」。此功能使用本机 Note 服务，不需要创建 Bot。

### 让助手查笔记

小释、小编、小记和小技内置 [yy-note-read](backend/src/yy/skills/yy-note-read/SKILL.md)，无需下载。可以问小释「我在这篇论文上记了什么」，也可以给小编发 `/yy-note-read 查找当前论文的实验设计思路，列出来源`。个人记录需明确点名。小译和小技的下载前安全审查不接入这项能力。

原生 Orca 在 **设置 → Agent → 共享技能 · Orca 工作区** 中选工作区和技能目录，确认启用 `yy-note-read` 后新开对话。默认关闭。启用时仅复制技能说明，工作区中的其他客户端也可能看到该文件。独立 Orca 使用 Windows 默认笔记库，若更改了库位置，请让 Orca 使用相同的 `YY_NOTE_DATA` 或在对话中指定目录。

没有工作区时，可以点击「复制单次查阅指令」，粘贴到本机 Orca 聊天，补充问题后再发送。复制操作包含技能文件路径，不会启用工作区技能。

YY 只提供技能说明位置和笔记库路径。Agent 按需用原生工具或已连接的只读 MCP 检索，读取的内容可能进入对话并发送给所选模型。技能要求只读，实际文件权限由 Orca 和运行环境控制。

## Note 笔记

[Note 源码](backend/src/note/) 基于 [NoteDiscovery v0.36.5](https://github.com/gamosoft/NoteDiscovery/releases/tag/v0.36.5)。克隆 YY 或下载源码 ZIP 即包含 Note 前后端，可直接修改并随 YY 提交。Note 使用本地 Python 服务，无需安装 Docker。

YY 主仓库统一管理 Note 的源码和[忽略规则](.gitignore)。个人笔记、插件配置、独立 Python 环境和下载的浏览器依赖均不随源码提交。Note 目录没有独立 Git 仓库、子模块或 GitHub 工作流。原作者的版权声明和 [MIT 许可全文](#notediscovery-许可声明)收录在本页末尾。

Windows 便携包包含独立的 Note 运行环境和浏览器依赖。源码版双击 `YY-Research.cmd` 时自动准备这些依赖。使用开发服务器时，也可在根目录运行 `npm.cmd run setup:note`。安装脚本不会替换 Note 源码。

1. 启动 YY，点击左侧 **Note**。首次进入按需启动，默认使用简体中文。点击「+ 新建 → 新建笔记」，输入名称后按 Enter，编辑 Markdown 后等待显示「已保存」。
2. 希望单独看笔记时，可在 **插件 → Note → 独立打开** 进入 [NoteDiscovery](http://127.0.0.1:6772/)。两个入口共享同一份笔记。停止服务前，请先在独立窗口和其他标签页完成保存。
3. Windows 默认笔记目录为 `%LOCALAPPDATA%\YY-Research\Note`。备份时复制整个目录，包括附件与隐藏文件。可在启动前用 `YY_NOTE_DATA` 指定其他笔记目录。

首次启动会在笔记库创建 `元数据`、`论文`、`方法`、`引用`、`思路`、`个人笔记` 六个目录和 `AGENTS.md`。在 Note 中打开这份[编写指南](backend/src/note/plugins/research_guide.md)即可查看分类、字段、证据和双向链接的示例。已有文件会保留，后续以库中自己修改的指南为准。新建空白笔记会预填标题、类型、领域、标签、创建时间、状态和来源。

笔记库根目录还有两份维护文档。`index.md` 列出 Markdown 文件的相对路径、最后修改时间和字节数，表格下面可手写用途。`logs.md` 按本机检测时间追加变更记录。Note 在启动、成功保存、移动、删除及刷新笔记库时核对清单。小记或外部程序直接写入的多次改动，按下次核对时的最终状态记录。移动对应旧路径移出、新路径加入。日志不包含正文。请保留自动表格和标记，避免手工修改后自动维护暂停。旧库只给未修改的默认指南追加规则，已有同名手写文件会保留。

在 YY 中进入 Note 时，若 Write 已运行，会按项目名与 ID 在 `思路/` 下为每篇在用论文建一个子目录。同名论文分开存放，改名后继续使用原目录，移入回收站不会删除笔记。此操作不会启动 Write，也不会自动复制论文、摘要、笔记正文或聊天记录。

在工作台的 **Note** 中，左侧是「小记」，右侧是完整的笔记库。拖动分隔线调整宽度，双击恢复默认。点击小记右上角的收起按钮可扩大编辑区，任务会继续运行。浏览器会记住宽度和收起状态。

找不到聊天栏时，可直接[打开小记](http://127.0.0.1:5173/index.html?plugin=note&panel=xiaoji)，也可以在 **设置 → Note** 中显示或收起小记、恢复默认宽度。单独访问 6772 时，点击桌面左侧或手机底部的「小记」，会在新标签页打开工作台，原笔记页保持不变。

第一次使用小记时，请先启动本机 Orca 和 Note。在聊天栏或 **设置 → Note** 点击「创建小记」，核对 Bot 身份、智能体、模型、思考强度与权限。确认「连接并创建」后，YY 会尝试临时配对并在创建后撤销。若撤销失败，请点击「重试撤销临时配对」。已有同名 Bot 时点击重新检测即可。打开 Note 不会自动创建 Bot。

YY 检测到唯一可用的本机小记后，会自动给它安装 [NoteDiscovery-markdown](backend/src/note/skills/notediscovery-markdown/SKILL.md)。已有小记也会补装。在 **设置 → Note → Orca · 小记** 可查看加载状态。技能指导小记编写科研笔记、核对引文、处理反链与附件，并将 Obsidian 笔记改写为 Note 支持的格式。无需安装 Obsidian、开启每日总结或连接 MCP。碰到同名技能或人工改动时，YY 会保留原文并提示冲突。处理后点击「重新检测」。

输入框下方从左到右可选 **Harness、模型、思考强度**。默认跟随「小记」。更换 Harness 时，模型列表和思考强度会随之更新，下一条消息在当前对话中使用所选配置，Bot 的全局设置保持不变。若 Orca 未提供对应的模型列表，可使用该 Harness 的默认模型。点击标题旁的插头切换流式输出，蓝色表示开启。关闭后只显示最终回答，仍可在聊天栏处理工具审批和问题。

- **总结当前笔记** 请先打开并保存一篇笔记。小记按只读要求返回摘要，点击回答中的笔记链接可在右侧打开。
- **整理 Wiki** 点击后，小记会按提示读取 `元数据/`、`论文/`、`方法/`、`引用/` 下的笔记，提炼主题，引用原始资料，在 `Wiki/` 下维护索引、主题页和更新记录。默认排除个人笔记和项目思路。整理规则要求只更新带有 `<!-- YY:小记 Wiki -->` 标记的生成页。已有的人工记录请保留独立副本。
- **自由提问** 可直接输入问题。Enter 发送，Shift+Enter 换行。点「新对话」后，下次发送将开启新的上下文。页面刷新后可恢复当前 YY 进程中的对话。过往项目对话保留在 Orca。

首次发送在本机「小记」Bot 下开启原生支线对话，后续提问沿用该支线。「新对话」会在下次发送时开始另一条支线。YY 不会在 Orca 中登记笔记库项目。每轮任务提示都包含笔记库绝对路径，目录和写入规则由提示约定，实际工具权限由 Orca 管理。相关笔记内容可能交给所选模型处理并计费，请核对审批内容。

**小记标题栏 → MCP** 与 **设置 → Note → Note MCP** 共用连接状态。检测到唯一可用的小记后，YY 默认连接本机 `yy-note`。插头控制流式输出，旁边的 MCP 按钮蓝色表示已连接。点击可断开或重连，当前浏览器会记住手动断开的选择。

小记使用 NoteDiscovery 自带的 stdio MCP，支持检索、读取、目录、标签、最近笔记、反向链接和图谱。配置只作用于该 Bot 的主聊天和支线，下轮对话生效。只读工具使用库内相对路径，写入仍按 Orca 的原生文件权限执行。关闭 Note 后无法查询，重启后可重新检测。断开 MCP 不会删除笔记，也不会撤销原有的文件工具权限。

工具绑定当前 YY 项目的 Python 和脚本绝对路径，迁移项目目录前可先断开，再在新位置连接。遇到同名配置时 YY 会保留原配置，请在 Orca 的小记工具页核对。

### 小记自动化

在小记标题栏点击 **MCP 旁的日历**，或打开 **设置 → Note → 小记自动化**。首次进入可选择是否开启每日总结及执行时间。任务由小记当前模型执行，相关论文或聊天内容可能发送给模型提供方并产生费用。Orca 要求审批时，在对应的小记支线确认。关闭 MCP 不会停用自动化。

- **Read 新论文摘要** 检测到唯一可用的本机小记后默认开启。创建小记前或手动关闭订阅期间导入的论文会跳过。小记暂时离线时保留入库事件，恢复后补收。删除小记后停止订阅，新建小记也会保留手动关闭的选择。小记在独立支线读取新 PDF，在 `论文/` 创建笔记并注明出处。YY 核对笔记后，补全 Read 中仍为空的摘要、题名、作者和年份。异常时点「核对并重试」，已派发而结果不明的请求只核对文件。
- **每日总结** 默认关闭，预设本地时间 22:00。启用后，Orca 创建小记的原生每日计划。从启用当天开始汇总本机可读的全部 Orca 项目聊天、Bot 主聊天和支线，按当地自然日核对执行结果。未接入 Orca 的独立 CLI 日志不会纳入。小记只取必要的文本和工具结果，长消息可能节选。计划在 Orca 中运行，关闭 YY 不会撤销它。可在面板调整时间、暂停或「立即补记」。迁移项目或笔记库前先停用并核对原计划。
- **日记技能** 开启每日总结后，YY 在小记专属的 `skills/yy-agent-diary/` 注册[内置日记技能](backend/src/note/skills/yy-agent-diary/SKILL.md)，此时可发送 `/日记` 单独记录今天。关闭后同时停用计划和手动命令，仅移除 YY 创建且未被修改的技能入口，保留技能源文件和日记。再次开启无需下载。遇到同名人工技能时请先核对冲突。
- **日记文件** 输出写入 `个人笔记/Agent日记/YYYY-MM-DD · 主要事件.md`，同日再次执行更新原文件。该目录的 `index.md` 链接每天的记录，`个人笔记/日记/` 留给本人手写。
- **补记** 离线后，下一次执行会逐日补齐缺失日期，并核对前一天定时总结之后的工作。核实没有科研活动时写「无科研活动」。历史读取不完整时标为「待补全」。同日重名或遇到无标记的手写笔记时保留原文件。

源码开发者也可以单独运行 `.\.venv-note\Scripts\python.exe -I -B backend\src\note\__main__.py`，再访问上面的 NoteDiscovery 地址。这时无需启动 YY 或 Orca。独立进程和 YY 管理的进程使用同一端口，切换启动方式前请先停止原进程。

## Write 论文写作

在 **Write → 项目库** 新建论文，或导入多文件 ZIP 并确认主文件。源码右上角「…」可切换章节、上传图片和管理文件。初稿模式适合与小编讨论整篇论文，微调模式提供大幅 PDF 预览和简短指令栏。切换布局保留当前编辑状态。

- **编译**　在「设置 → Write」检测本机 TeX。新机器可安装 [MiKTeX](https://miktex.org/download) 或 [TeX Live](https://tug.org/texlive/) 后重启 YY。只编译可信模板。Ctrl+S 保存，Ctrl+Enter 编译。表格与公式工具可生成 LaTeX。
- **编译日志**　pdfLaTeX、XeLaTeX 和 LuaLaTeX 默认遇到可恢复错误时继续生成预览。看到「PDF 预览含排版错误」时，点「查看日志」核对问题。编译设置中的「遇到首个错误时停止编译」可按项目开启。源码版若使用 `.cache/TinyTeX`，在根目录运行 `npm.cmd run setup:write:ieee` 可补齐 IEEE 期刊模板常用宏包。
- **选区**　选中源码或 PDF 后，点「引用」把原文放到输入框上方，点「翻译」使用 Read 引擎弹出英译中结果。关闭气泡后 Write 不保存译文。外部服务与 Orca 可能保留记录。
- **小编**　沿用本机唯一的「小编」Bot 的默认 Harness、模型及思考强度。首次发送时，Write 用当前论文目录在 Orca 登记本地文件夹项目，默认名为「YY · 项目名」，在其中打开原生项目聊天。旧 Bot 支线留在原处，最近的问答会作为首次发送的上下文。用「＋ 新对话」和对话列表管理当前项目的聊天，初稿和微调共用当前对话。
- **写作配置**　在「设置 → Write → Orca · 小编」查看 Bot 状态、默认 Agent 和模型，修改后点「重新检测」。没有小编时可在此创建。插头与论文里的实时写作连接共用，首次连接需要确认。在论文输入区选择 Harness、模型和思考强度，当前浏览器按项目记住选择，下次发送时应用。发送时会提供项目路径、文件名、相关源码、选段、位置及要求。
- **自主编译**　告诉小编「请编译并修复这篇论文」，或在手动编译日志里点「请小编修复」。小编可直接修改、创建和删除文件，调用本机 LaTeX 并根据日志继续修复。工具权限取决于 Orca 项目会话和所选 Harness。只对可信项目使用此功能。调用模型可能产生费用。
- **工具审批与回答**　初稿和微调都在小编输入框上方显示原任务的请求。核对命令或文件再点击允许或拒绝。按问题提供的选项作答，也可在允许时输入文字，点「提交回答」。普通模式无需连接实时反馈。登录、仅限桌面复核或无法核实的请求无法在 YY 里批准。
- **实时反馈**　初稿模式下，未连接时显示转圈，任务结束后显示最终答复。点击初稿中小编旁的插头并确认连接，从下一轮起可实时查看回答、工具状态及返回摘要。展开工具可查看参数和结果，长日志会标明截断。如果上次答复未同步，原对话出现「找回答复」时可核对并取回，不会再发送一次要求。
- **微调进度**　输入框上方的转圈旁显示当前要求，悬停可看全文。下方列出本对话的排队项。微调发起的任务不订阅实时文字和工具过程，审批与问答仍可操作。切回初稿可查看最终回复和文件差异。
- **同步和撤销**　打开论文时，Write 检查磁盘变更并更新源码、文件树、日志和 PDF。小编工作期间可编辑本地草稿，同一文件有冲突时请先对比、合并。点击答复下方的文件名展开本轮逐行差异，用「查看更改」核对整轮修改。没有后续编辑时可整轮撤销。微调模式下点输入框上方的「撤回」，确认后恢复任务前的文件，保留对话和版本历史。自动保存和自动预览不产生可见版本，手动编译只记录已改变的源码，任务结束有改动才记一个版本。手动快照始终独立保存。
- **项目待恢复**　保存意外中断后，Write 会在启动时逐篇检查。标有「待恢复」的论文暂时锁定，其他论文可继续使用。点击论文名查看原因。文件被占用时，关闭相关程序后点「重试恢复」。若单个文本文件有外部修改，可点「查看差异」，核对后选择「保留当前文件」。原稿仍可从「版本历史」恢复。多文件冲突或备份无法核实时，点「稍后处理」，保留整个 Write 数据目录，尤其是 `projects` 和 `pending` 中与项目 ID 对应的目录。
- **连续输入**　按 Enter 发送并清空输入框，Shift+Enter 换行。小编工作时，Enter 将新要求加入当前对话的队列。点铅笔原位改写，点 × 取消发送。编辑中的要求到达队首时会等你保存或取消编辑。报错时，已提交的要求保留在当前对话中，输入框保持原样，不自动填回旧文字、引用或回复。停止或出错后，先核对当前任务，再点「继续队列」。
- **切换对话**　初稿和微调都能在任务运行时新建或切换对话，各自保留草稿、引用、排队项和编辑进度。原对话继续运行，点击「另一个对话正在执行 · 查看」即可返回。任务若需审批或回答，点击「去处理」。同一项目按入队顺序逐条执行，暂停或正在改写的队首会让其他对话先执行。队列只保留在当前打开的项目页面，刷新前请先等任务完成。
- **消息操作**　消息下方可复制、引用回复和查看发送时间。在提问下点击「回溯到此处」，会打开截至该提问之前的新对话，并将问题放回输入框。在小编回答下点击「创建分支」可从该回答继续，点向上箭头可把这条消息滚到顶部。两种操作都保留原对话，共用当前论文文件。恢复文件请使用「版本历史」。
- **找回回复**　等待时间较长或写作连接中断时，YY 会尝试重新读取原任务。出现「正在找回回复」时无需重复发送。Agent 明确报告执行超时时才会显示 Agent 超时。如果仍无法核实结果，请先检查原会话。历史回复中的「查看找回的原始回复」可展开查看尚未应用的修改。
- **Steer**　要把排队中的文字补充给当前任务，点该条旁的 Steer。小编会沿用本轮的文件、选区和修改范围。带独立引用的消息、正在切换 Harness 的任务以及只支持排队的智能体需分轮发送。未能确认送达时，请先核对 Orca 记录，避免重复发送。
- **管理 Skills**　在「设置 → Write」或「Write → 项目库」点击「管理 Skills」。推荐按论文写作、LaTeX 排版、科研绘图、引用管理读取广场本地目录。广场未启动时仍可手动导入 GitHub 仓库或上传 SKILL.md、ZIP。无需先创建论文，已下载版本与广场共用。
- **项目 Skills**　在论文顶部点击「Skills」，预览并打开需要的技能。有多个版本时可以切换，开关和版本只对当前论文生效。小编按当前项目的选择使用技能，再次启用无需下载。请只启用可信技能。卸载前，先在使用该版本的各个项目中关闭技能，再回到「管理 Skills」卸载。
- **备份**　导出 ZIP 用于交付当前论文，完整备份请在关闭 YY 后复制 `%LOCALAPPDATA%\YY-Research\Write`。

## Read 文献库

点击左栏 **Read** 即可整理和阅读本地 PDF，无需 Orca 或翻译账号。Windows 便携包和源码双击入口均会准备所需环境。工作台统一使用 [127.0.0.1:5173](http://127.0.0.1:5173/)。更新 Read 的 Python 代码后，可在插件管理中单独重启 Read。

- 新建文件夹后上传或拖入 PDF。单篇最多 100 MiB。单击查看详情，双击、右键或按 Enter 打开。删除后可从回收站恢复。
- 文献库固定在第一个标签，点击「＋」选择其他文献。阅读时可查找、缩放、查看目录和添加书签。
- **复制与高亮**　选中 PDF 文字并停留 250 毫秒，点击「复制」或「高亮」。高亮旁的下拉箭头可选黄、绿、蓝、粉、紫、橙六色，下一次高亮沿用最近选择。点击已有高亮可换色或取消。标注保存在本机文献库，原 PDF 不变。扫描件需要已有文字层。
- **高亮管理**　点书签旁的荧光笔，或打开「目录 → 高亮」。可按颜色筛选、搜索原文、复制或移除标注。点击色点旁的页码可换色，点击摘录跳到所在位置。取消高亮会保留对应问答。
- **创建小释**　启动本机 Orca 后台，划词后点「创建小释」直接进入表单。名称固定为「小释」，身份已预填，可调整智能体、模型、推理强度和权限。点击「创建」查看授权说明，确认「连接并创建」后才会申请一次独立的 Orca 本机配对，权限包括运行命令。YY 仅用它创建小释并尝试立即撤销。可能替换未使用的链接，首次对话可能计费。也可用已连接浏览器和[表单助手](extensions/xiaoyi-form/README.md)选择「使用原生表单」。检测到唯一可用的小释后返回原选段。
- **问一问小释**　点击入口输入问题，Enter 发送，Shift+Enter 换行。每篇论文复用相应的小释聊天，追问各占一页。点击回答上方的「重新生成」会再次发送本页问题和原选段，另加一页，保留之前的回答和输入框草稿。每次发送都可能产生模型费用。
- **论文上下文**　提问时，小释会收到选段、问题、页码、题名、文件名和本机文献库里的 PDF 路径。小释可按 Orca 现有权限使用只读工具查阅该 PDF，相关信息可能进入模型服务和 Orca 记录。小译不接收论文路径。气泡若提示重启 YY，说明运行中的 Read 仍是旧版。
- **放大阅读**　小释开始回答后，点「收起」左侧的「放大」，即可在页面中央阅读、翻页和追问。点击弹窗外侧、按 Esc 或点「还原」回到原气泡，保留当前问答和追问草稿。点「收起」会直接折叠为论文旁的问答标记。
- **调整气泡**　拖动四边或四角调整大小。收起后再打开会保留当前论文标签内的大小，双击边缘可恢复默认。点右上角的垃圾桶图标展开删除菜单，可选本条或本组全部，确认后删除本地记录。保留高亮和 Orca 聊天。
- **收起与重开**　点右上角「−」收起，点页边数字重开。识别出双栏时，左栏的问答标记靠左，右栏靠右。单栏、跨栏标题和无法确定分栏时默认靠右。
- **实时问答**　点击「问一问小释」会优先复用已有连接。首次使用会直接显示连接确认，也可选普通模式。查看历史不会申请授权。授权与小译独立，本机 Orca 运行时配对权限包括运行命令，YY 只用这条连接订阅小释的回答。停止回答时，若无法核实当前轮次，Orca 可能继续处理，请在聊天中核对。
- 启用 Read 后，打开 YY 就会在后台准备翻译引擎和模型列表。打开多篇论文时共用这份列表。新标签会沿用此浏览器上次手选的服务和模型。预加载不会发送论文或消耗翻译额度。
- 在论文右侧选择翻译服务，点 **去配置**，或打开左下角 **设置 → Read**。展开服务后，先点击官方申请或下载链接，再填入密钥、地址或模型等必要信息。可用示例测试连接，保存后立即生效。
- 翻译引擎有 LibreTranslate、DeepL、Google、微软、百度、腾讯、有道和火山。大语言模型有 Ollama、OpenAI 兼容、Claude 和 Orca。未配置的服务也会列出。发送选段到外部服务前要在当前论文标签内确认。测试和翻译均可能收费。
- 在 **设置 → Read → 对应服务 → 代理方式** 选择「直连」或「跟随系统代理」。百度、腾讯、有道、火山默认直连，其他外部 HTTP 服务默认跟随系统代理。本机地址始终直连。更改后可先测试再保存，无需重填已保存的密钥。Orca 的网络由本机 Agent 管理。
- **Orca · 小译**　启动本机 Orca 后台，Read 自动使用本机「小译」Bot 的智能体和模型。尚未创建该 Bot 时，YY 内置小译使用 Orca 的默认智能体和模型。
- **更换翻译模型**　在 Orca 左侧右键「小译」→「Bot 设置…」→「智能体」更换模型，权限选「请求批准」，推理强度选 Low。回到「设置 → Read → Orca · 小译」点「重新检测」即可查看。Read 不再单独保存智能体或模型选择。翻译目标变化后会保留选段，等你重新确认再发送。
- **创建原生小译**　在论文右侧选择「大语言模型 → Orca · 小译」。当前使用内置小译时，点击「创建 Bot」，在内嵌的 Orca 里创建本机「小译」。在「智能体」中点击模型，权限选「请求批准」，推理强度选 Low。可复制名称和身份，或加载[可选填表扩展](extensions/xiaoyi-form/README.md)自动预填和预选。由你检查后点「创建」。检测成功自动返回原论文，切换到新 Bot 前的发送授权随之失效。中途点「返回 Read」可以继续用内置小译。
- **实时连接**　使用小译时，点击「划词翻译」标题旁的插头。小释的插头在问答气泡的重新检测按钮旁。「设置 → Read → Orca 助手」也能分别控制两条连接。灰色插头表示普通模式，点击并确认后可逐步显示内容。蓝色闪电插头表示已连接，点击即可断开该 Bot 在所有论文中的实时连接。选普通模式或主动断开后，当前浏览器标签内不再主动提示连接，仍可手动连接。
- **小释设置**　从左下角「设置 → Read → Orca 助手」打开「Orca · 小释」。未创建时点「创建小释」，已有 Bot 时可查看当前 Agent、模型和论文信息的发送范围。模型、推理强度和权限在 Orca 调整。回到 Read 后可在设置中或点击气泡标题旁的刷新图标重新检测。
- **小译实时译文**　选择「Orca · 小译」或首次翻译时不弹出模式选择。已有实时连接会自动复用，否则使用普通模式。首次发送选段时在翻译栏点「允许并翻译」。需要实时译文时，主动点击插头并确认连接。每轮发送前仍核对 Low 档位。
- **授权范围**　实时译文需要独立的 Orca 本机运行时配对，权限包括运行本机命令。YY 仅用这条加密连接检查服务与订阅小译，可能替换尚未使用的配对链接。凭据只保留在进程内存中。切回普通模式会撤销对应连接。退出 YY 时会尝试撤销，若强制退出或 Orca 提前关闭，可到 Orca 的「共享此电脑」检查并撤销。重启 YY 后需重新确认。如不希望额外授权，可继续用普通模式。
- **其他流式服务**　OpenAI 兼容、Claude、Ollama 支持流式翻译。短回复、只提供最终结果的服务和普通翻译引擎可能一次显示全文。思考字段和思考标签不会进入译文，完整翻译成功后才可复制。
- **一篇论文一个聊天**　同一篇文献使用同一小译、Agent 和模型时，重开、改名、切换翻译方向或重启 YY 都会沿用原支线。新标签仍需单独确认发送。切换 Bot、Agent 或模型时隔离对话，切回后可继续原聊天。小译每轮只收到翻译要求和原文。旧版没有保存对应关系，升级后首次翻译会建立关联，已有支线保持原样。
- 第一次使用内置小译翻译时，YY 在 `%LOCALAPPDATA%\YY-Research\小译` 创建专用 Orca 文件夹工作区。请勿在该文件夹放入其他资料。Orca 保留聊天记录。发现重名或对话被改动时暂停发送。
- **论文上下文**　同一标签内使用 Ollama、OpenAI 兼容或 Claude 翻译时，会附上同一服务、模型及语向最近至多 4 轮成功的选段和译文，历史总计上限 12,000 字符。历史仅在 Read 内存中暂存，关闭论文时释放，闲置 30 分钟后失效。不会自动上传整篇 PDF。普通翻译引擎仍然只接收本次选段。
- Windows 默认数据目录为 `%LOCALAPPDATA%\YY-Research\Read`。关闭 YY 后一起备份 `library.sqlite3` 和 `files/`。设置保存在 `translation-settings/`，Windows 使用当前用户的系统加密。旧版 `translation.env` 仍然有效，清除界面配置后会恢复对应的旧设置。请单独保管这两项。退出 YY 会停止本次启动的 Read 后端。

## 在哪里开发

| 要做的事 | 入口 |
| --- | --- |
| 修改工作区、左侧导航或插件管理 | [前端宿主](frontend/src/shell/) |
| 维护 YY 公共能力 | [共享界面与类型](frontend/src/shared/)、[Python 模型与进程管理](backend/src/yy/)、[Orca 通信](backend/src/orca/) |
| 调整 Agent 的检测引导、网页嵌入或后台控制 | [Agent 插件](frontend/src/plugins/agent/) |
| 修改文献库、阅读器或翻译 | [Read 插件](frontend/src/plugins/read/)和[Python 服务](backend/src/read/) |
| 论文写作 | [Write 插件](frontend/src/plugins/write/)和[独立服务](backend/src/write/) |
| 笔记 | [YY 插件](frontend/src/plugins/note/)、[Note API](backend/src/note/backend/main.py)、[编辑器](backend/src/note/frontend/app.js)和[页面布局](backend/src/note/frontend/index.html) |
| 科研技能广场 | [Skills 插件](frontend/src/plugins/skills/)、[目录和技能服务](backend/src/skills/)、[小技](backend/src/orca/skills-agent.mjs)和[共享技能库](backend/src/yy/shared_skills.py) |
| 新增能力 | [插件目录](frontend/src/plugins/)和[清单接口](frontend/src/plugins/contract.ts) |
| 给插件增加本机 API | [后端目录说明](backend/README.md) |
| 验证插件从发现到卸载的流程 | [浏览器端到端测试](tests/e2e/workspace.test.mjs) |

项目使用根目录的一份 npm 配置。本地文档索引与历史记录位于 Git 忽略的 `docs/` 目录。新克隆可从本页和[后端说明](backend/README.md)入手。

在 Windows 开发环境使用 Node.js 24。依次运行 `npm.cmd ci`、`npm.cmd run setup:read`、`npm.cmd run setup:note` 和 `npm.cmd start` 可开启热更新。`npm.cmd test` 运行 Node 与浏览器测试，`.venv\Scripts\python.exe -m unittest discover -s tests/read -v` 验证 Read 服务。

### 打包与验收

1. 在 Windows x64 上运行 `npm.cmd run package:windows`，在 `release/` 生成便携压缩包。构建使用 Windows .NET Framework 的 C# 编译器，无需安装 Orca。可通过 `YY_PACKAGE_DIR` 指定独立输出目录。
2. 在同一终端运行 `npm.cmd run test:package`。它会解压刚生成的 ZIP，在隔离目录启动工作台，检查各插件和重复启动。
3. 验证源码首次启动时，将 `YY_SOURCE_ARCHIVE` 指向受信任的项目源码 ZIP，运行 `node --test tests/windows/source-smoke.mjs`。这项测试会联网下载运行环境和依赖，再检查离线启动。

## 开源项目与参考来源

下表区分 YY 直接使用的项目、可选工具、设计参考和技能来源。项目链接指向上游，版本和实际安装范围以 [npm 清单](package.json)、[锁文件](package-lock.json)、[Read 与 Write 依赖](backend/requirements.txt)、[Note 依赖](backend/src/note/requirements.txt)和 [Note 浏览器库清单](backend/src/note/documentation/THIRD_PARTY.md)为准。各项目及所选模型分别适用其许可和服务条款。

### 直接集成与开发工具

| 用在何处 | 项目 | YY 中的用途 |
| --- | --- | --- |
| Agent 与各插件助手 | [Orca](https://github.com/stablyai/orca) | 嵌入本机 Orca 自带网页，复用原生项目会话、Bot、工具调用、审批、流式反馈、MCP 和定时任务。早期定制网页已移除 |
| Note | [NoteDiscovery](https://github.com/gamosoft/NoteDiscovery) | 基于 v0.36.5 将编辑器、Python 服务、插件和 MCP 源码并入 [Note 目录](backend/src/note/)，在此基础上开发科研笔记功能 |
| Read 与 Write | [PDF.js](https://github.com/mozilla/pdf.js)、[pypdf](https://github.com/py-pdf/pypdf) | 两个插件均用 PDF.js 渲染页面与可选择的文字层。Read 另用 pypdf 读取页数和文献元数据 |
| Write | [CodeMirror](https://codemirror.net/)、[Lezer](https://lezer.codemirror.net/) | LaTeX 多文件编辑、语法高亮、查找和诊断 |
| 图标与内容显示 | [Lucide](https://github.com/lucide-icons/lucide)、[Feather](https://github.com/feathericons/feather)、[Marked](https://github.com/markedjs/marked)、[DOMPurify](https://github.com/cure53/DOMPurify)、[KaTeX](https://github.com/KaTeX/KaTeX) | 使用 Lucide 及其中源自 Feather 的图标，解析与清理 Markdown 回答，渲染公式和预览 LaTeX |
| Note 编辑器 | [Tailwind CSS](https://tailwindcss.com/)、[Alpine.js](https://alpinejs.dev/)、[MathJax](https://www.mathjax.org/)、[highlight.js](https://highlightjs.org/)、[Mermaid](https://mermaid.js.org/)、[vis-network](https://visjs.github.io/vis-network/docs/network/)、[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) | 界面、公式、代码、流程图、知识图谱和二维码。Note 另行固定 Marked 和 DOMPurify 的版本 |
| Python 服务 | [CPython](https://github.com/python/cpython)、[FastAPI](https://github.com/fastapi/fastapi)、[Starlette](https://github.com/Kludex/starlette)、[Uvicorn](https://www.uvicorn.org/)、[Pydantic](https://github.com/pydantic/pydantic)、[python-multipart](https://github.com/Kludex/python-multipart) | 本机接口、文件上传和分段读取、参数校验与服务进程 |
| 数据与网络 | [SQLite](https://sqlite.org/)、[HTTPX](https://www.python-httpx.org/)、[tzdata](https://pypi.org/project/tzdata/) | 文献与项目索引、翻译和 GitHub 请求、时区数据 |
| Note 独立环境 | [Python-Markdown](https://python-markdown.github.io/)、[PyYAML](https://pyyaml.org/)、[aiofiles](https://pypi.org/project/aiofiles/)、[cryptography](https://cryptography.io/)、[bcrypt](https://pypi.org/project/bcrypt/)、[ItsDangerous](https://itsdangerous.palletsprojects.com/)、[SlowAPI](https://pypi.org/project/slowapi/)、[Colorama](https://pypi.org/project/colorama/) | NoteDiscovery 声明的文本、文件、认证、限流与控制台依赖。具体功能按本机配置启用 |
| 宿主、构建与测试 | [Node.js](https://nodejs.org/)、[npm CLI](https://github.com/npm/cli)、[TypeScript](https://github.com/microsoft/TypeScript)、[Vite](https://github.com/vitejs/vite)、[sirv](https://github.com/lukeed/sirv)、[Playwright](https://github.com/microsoft/playwright) | 运行工作台、安装前端依赖、类型检查、构建、提供静态文件和浏览器测试 |
| 安装与打包 | [curl](https://curl.se/)、[uv](https://github.com/astral-sh/uv)、[pip](https://github.com/pypa/pip)、[PyInstaller](https://pyinstaller.org/) | 按需下载 Orca、准备 Python 环境、制作 Windows 便携包 |

### 按需接入的服务和写作工具

| 场景 | 项目与接入方式 |
| --- | --- |
| 智能体 | [Codex](https://github.com/openai/codex) 和 [Gemini CLI](https://github.com/google-gemini/gemini-cli) 等由本机 Orca 调用。YY 检测运行环境，用户选择可用的智能体和模型 |
| 划词翻译 | [LibreTranslate](https://github.com/LibreTranslate/LibreTranslate) 和 [Ollama](https://github.com/ollama/ollama) 通过 HTTP 接入，需自行准备服务和模型。其他翻译服务见[配置入口](frontend/src/plugins/read/provider-guides.ts) |
| 论文编译 | [LaTeX](https://www.latex-project.org/)、[TeX Live](https://tug.org/texlive/)、[TinyTeX](https://github.com/rstudio/tinytex-releases)、[MiKTeX](https://miktex.org/)、[Tectonic](https://github.com/tectonic-typesetting/tectonic)。Write 调用本机可用的 pdfLaTeX、XeLaTeX、LuaLaTeX 或 Tectonic |
| 引文与定位 | [BibTeX](https://ctan.org/pkg/bibtex)、[Biber](https://ctan.org/pkg/biber)、[SyncTeX](https://github.com/jlaurens/synctex) 用于参考文献编译和源码与 PDF 双向定位 |
| 模板与绘图 | [IEEEtran](https://ctan.org/pkg/ieeetran)、[changes](https://ctan.org/pkg/changes)、[PGF/TikZ](https://ctan.org/pkg/pgf)、[PGFPlots](https://ctan.org/pkg/pgfplots) 用于期刊模板、修订标记、绘图与编译验证。TinyTeX 的 IEEE 常用宏包见[安装脚本](scripts/setup-write-ieee.mjs) |

### 设计参考与选型调研

| 场景 | 参考项目 | 参考范围 |
| --- | --- | --- |
| Read 翻译与文献库 | [PDF Reader Translate](https://github.com/klu6163-droid/pdf-reader-translate)、[PaperPilot Web](https://github.com/wyhao2333/paperpilot-web)、[Zotero PDF Translate](https://github.com/windingwind/zotero-pdf-translate) | 选段到 Python 的请求流程、文献库与多服务选择、译文侧栏交互 |
| Read 阅读器与存储 | [EmbedPDF](https://github.com/embedpdf/embed-pdf-viewer)、[Zotero Reader](https://github.com/zotero/reader)、[Zotero Web Library](https://github.com/zotero/web-library)、[Paperless-ngx](https://github.com/paperless-ngx/paperless-ngx) | 评估 PDF 选区、多文档界面、资料库和文档接口。最终阅读器使用 PDF.js |
| Read 其他候选 | [Readest](https://github.com/readest/readest)、[Agentero](https://github.com/poco-ai/Agentero)、[paper-companion](https://github.com/zty142857/paper-companion)、[ReadPI](https://github.com/PiDesign-314/ReadPI)、[paper-hub](https://github.com/jomify/paper-hub) | 仅查阅公开项目介绍 |
| 翻译客户端 | [DeepL Python](https://github.com/DeepL/deepl-python)、[Ollama Python](https://github.com/ollama/ollama-python) | 对照翻译和模型接口。YY 通过 HTTPX 请求服务，未安装这两个 SDK |
| Write | [Overleaf](https://github.com/overleaf/overleaf) | 参考模板导入、源码与预览布局及[首错停止选项](https://docs.overleaf.com/troubleshooting-and-support/stop-on-first-error)。项目在本机编辑和编译 |
| Note 科研整理 | [research_LLM_wiki](https://github.com/jinleiphys/research_LLM_wiki)、[dailypaper-skills](https://github.com/huangkiki/dailypaper-skills) | 参考知识整理、来源追踪与定时工作流程，开发[小记科研日记](backend/src/note/skills/yy-agent-diary/SKILL.md) |
| Note 笔记语法 | [obsidian-markdown](https://github.com/obsidianmd/obsidian-skills/blob/main/plugins/obsidian/skills/obsidian-markdown/SKILL.md) | 按 NoteDiscovery 支持的语法和 YY 科研规则改写为小记默认技能 [NoteDiscovery-markdown](backend/src/note/skills/notediscovery-markdown/SKILL.md) |

另有几项只出现在上游资料中。PDF Reader Translate 的部分版本包含 [pdf2zh](https://pypi.org/project/pdf2zh/)，NoteDiscovery 的文档提到 [mcp-proxy](https://github.com/sparfenyuk/mcp-proxy)、[Homepage](https://gethomepage.dev/) 和 [Dashboard Icons](https://dashboardicons.com/icons/notediscovery)。YY 无需安装这些工具。Note 自带的配色参考见[主题文件](backend/src/note/themes/)，包括 [Dracula](https://draculatheme.com/)、[Nord](https://www.nordtheme.com/)、Cobalt2 和 Gruvbox 等。

### Write 与 Skills 可选技能仓库

公共目录的设计参考了 [Skills Atlas](https://github.com/devohmycode/skills-atlas) 的压缩索引分发、[SkillHub](https://github.com/airano-ir/skillhub) 的集中采集、[Vercel Skills](https://github.com/vercel-labs/skills) 的安装与发现、[ClawHub](https://github.com/openclaw/clawhub) 的版本管理以及 [SkillsMP](https://skillsmp.com/about) 的检索体验。[YY 采集器](https://github.com/Ever-ww/Yuan_Ye_Research_Skills) 独立读取公开仓库。工作流使用 GitHub 官方 [checkout](https://github.com/actions/checkout)、[upload-artifact](https://github.com/actions/upload-artifact)、[download-artifact](https://github.com/actions/download-artifact)。

采集器还从 [Awesome Research Skills](https://github.com/neverbiasu/awesome-research-skills)、[Awesome Academic Research Skills](https://github.com/Jason-Mar1/awesome-academic-research-skills)、[Awesome Academic Skills](https://github.com/O0000-code/awesome-academic-skills)、[Awesome Paper Research Skills](https://github.com/fengmo11/awesome-paper-research-skills) 和 [Awesome Scientific Skills](https://github.com/InternScience/Awesome-Scientific-Skills) 的公开 README 提取候选地址。收录前会复核仓库公开性、提交版本和技能文件路径。

[Write 推荐列表](frontend/src/plugins/write/skill-sources.ts)和 [Skills 初始目录](backend/src/skills/index.py)使用以下来源。用户预览并确认安装后，再按论文项目或助手启用技能。每个仓库的许可和使用条件见其上游说明。

- 文献调研、研究流程与审稿用 [Academic Research](https://github.com/Imbad0202/academic-research-skills)、[K-Dense Scientific Agent Skills](https://github.com/K-Dense-AI/scientific-agent-skills) 和 [Orchestra Research AI Research Skills](https://github.com/Orchestra-Research/AI-Research-SKILLs)。
- 论文起草与排版用 [IEEE LaTeX Writer](https://github.com/Listen-Sun/ieee-latex-writer) 和 [LaTeX Paper Writer](https://github.com/xu0106/latex-paper-writer-skill)。
- 科研绘图用 [TikZ Scientific Figures](https://github.com/PM-Shawn/tikz-scientific-figures)，文档协作和数据处理用 [Anthropic Skills](https://github.com/anthropics/skills)。

<a id="notediscovery-许可声明"></a>

## NoteDiscovery 与 Markdown 技能的许可声明

YY 引入的 [NoteDiscovery 源码](https://github.com/gamosoft/NoteDiscovery/tree/b54541fe11e31a23f5b39527c96fd122dc607bf5) 版权归 Gamosoft。小记的 NoteDiscovery-markdown 参考 Steph Ango 的 [obsidian-markdown](https://github.com/obsidianmd/obsidian-skills/blob/main/plugins/obsidian/skills/obsidian-markdown/SKILL.md)，按 YY 的笔记格式和 NoteDiscovery 实际支持的语法改写。[上游技能许可](https://github.com/obsidianmd/obsidian-skills/blob/main/LICENSE)与 NoteDiscovery 均为 MIT。分发相关源码或其实质性部分时，请保留对应版权和以下许可声明。YY 的其他模块及各第三方依赖保留各自的许可安排。

```text
MIT License

Copyright (c) 2025 Gamosoft
Copyright (c) 2026 Steph Ango (@kepano)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
