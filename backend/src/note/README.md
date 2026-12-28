# Note · 科研笔记

[快速开始](../../../README.md) · [界面源码](../../../frontend/src/plugins/note/) · [小记](#小记助手) · [自动化](#小记自动化) · [接口](#note-接口) · [上游功能](#上游功能参考) · [后台管理](../../README.md#管理插件和后台) · [排查日志](../../LOGGING.md)

Note 的笔记编辑器使用 [NoteDiscovery v0.36.5](https://github.com/gamosoft/NoteDiscovery/releases/tag/v0.36.5)。Windows 便携包自带独立运行环境，源码版双击 `YY-Research.cmd` 时会自动准备依赖。无需安装 Docker 或提前准备 uv。记录笔记不需要登录 Orca。

## 新建笔记与备份

1. 启动 YY，点击左侧 **Note**。首次进入按需启动，默认使用简体中文。点击「+ 新建 → 新建笔记」，输入名称后按 Enter，编辑 Markdown 后等待显示「已保存」。
2. 希望单独看笔记时，可在 **插件 → Note → 独立打开** 进入 [NoteDiscovery](http://127.0.0.1:6772/)。两个入口共享同一份笔记。停止服务前，请先在独立窗口和其他标签页完成保存。
3. Windows 默认笔记目录为 `%LOCALAPPDATA%\YY-Research\Note`。备份时复制整个目录，包括附件与隐藏文件。可在启动前用 `YY_NOTE_DATA` 指定其他笔记目录。

## 科研笔记库

首次启动会在笔记库创建 `元数据`、`论文`、`方法`、`引用`、`思路`、`个人笔记` 六个目录和 `AGENTS.md`。在 Note 中打开这份[编写指南](plugins/research_guide.md)即可查看分类、字段、证据和双向链接的示例。已有文件会保留，后续以库中自己修改的指南为准。新建空白笔记会预填标题、类型、领域、标签、创建时间、状态和来源。

打开库根 `index.md` 的预览可查看全库 Markdown 清单。论文和引用分别按最近修改时间排列，优先展示 YAML 中的 `title` 和 `year`，没有标题时用文件名。点击标题打开原笔记，点击预览顶部的「返回总索引」或侧栏的「反向链接 → 总索引」返回。链接使用完整的库内路径，知识图谱和反向链接由 Note 解析，不向笔记正文插入内容。子目录中的 `index.md` 也会收录，隐藏路径和非 Markdown 附件不列入。

Note 在启动、保存、移动、删除和刷新笔记库时核对清单。小记整理结束或切回已打开的总索引时，已保存的索引会同步刷新。手写说明请放在自动表格之外。`logs.md` 按本机检测时间追加变更，移动记为旧路径移出、新路径加入。日志不包含笔记正文。总索引和日志自身只列入口，避免循环记录。手动改过的自动区块或未带标记的同名文件会原样保留并暂停自动维护。升级只更新已知默认版本的指南，保留原创建时间。

在 YY 中进入 Note 时，若 Write 已运行，会按项目名与 ID 在 `思路/` 下为每篇在用论文建一个子目录。同名论文分开存放，改名后继续使用原目录，移入回收站不会删除笔记。此操作不会启动 Write，也不会自动复制论文、摘要、笔记正文或聊天记录。

笔记插件通过 `.yy-research-initialized` 记录初始化状态，重启不会恢复用户已删除的顶层目录。在 `思路/` 下用隐藏的 `.yy-write-<项目ID>` 标记项目归属，迁移时请保留。单独访问 6772 不会请求 Write。若想关闭新笔记预填和项目建目录，可在 Note 自己的插件设置中停用[YY 科研笔记](plugins/research_notes.py)。

从 PDF 选段保存的笔记存入 `个人笔记/Read个人笔记/`，同一篇文献共用一份 Markdown。[在 Read 中添加、编辑和删除](../read/README.md#选段笔记)。确认删除时只移除匹配的选段笔记、引文和原样保留的自动小标题。最后一条删除后保留文件和手写段落。

## 小记助手

在工作台的 **Note** 中，左侧是「小记」，右侧是完整的笔记库。拖动分隔线调整宽度，双击恢复默认。点击小记右上角的收起按钮可扩大编辑区，任务会继续运行。浏览器会记住宽度和收起状态。

找不到聊天栏时，可直接[打开小记](http://127.0.0.1:5173/index.html?plugin=note&panel=xiaoji)，也可以在 **设置 → Note** 中显示或收起小记、恢复默认宽度。单独访问 6772 时，点击桌面左侧或手机底部的「小记」，会在新标签页打开工作台，原笔记页保持不变。

第一次使用小记时，请先启动本机 Orca 和 Note。在聊天栏或 **设置 → Note** 点击「创建小记」，核对 Bot 身份、智能体、模型、思考强度与权限。确认「连接并创建」后，YY 会尝试临时配对并在创建后撤销。若撤销失败，请点击「重试撤销临时配对」。已有同名 Bot 时点击重新检测即可。打开 Note 不会自动创建 Bot。

YY 检测到唯一可用的本机小记后，会自动给它安装 [NoteDiscovery-markdown](skills/notediscovery-markdown/SKILL.md)。已有小记也会补装。在 **设置 → Note → Orca · 小记** 可查看加载状态。技能指导小记编写科研笔记、核对引文、处理反链与附件，并将 Obsidian 笔记改写为 Note 支持的格式。无需安装 Obsidian、开启每日总结或连接 MCP。碰到同名技能或人工改动时，YY 会保留原文并提示冲突。处理后点击「重新检测」。

输入框下方从左到右可选 **Harness、模型、思考强度**。默认跟随「小记」。更换 Harness 时，模型列表和思考强度会随之更新，下一条消息在当前对话中使用所选配置，Bot 的全局设置保持不变。若 Orca 未提供对应的模型列表，可使用该 Harness 的默认模型。点击标题旁的插头切换流式输出，蓝色表示开启。关闭后只显示最终回答，仍可在聊天栏处理工具审批和问题。

- **总结当前笔记** 请先打开并保存一篇笔记。小记按只读要求返回摘要，点击回答中的笔记链接可在右侧打开。
- **整理 Wiki** 点击后，小记会按提示读取 `元数据/`、`论文/`、`方法/`、`引用/` 下的笔记，提炼主题，引用原始资料，在 `Wiki/` 下维护索引、主题页和更新记录。默认排除个人笔记和项目思路。整理规则要求只更新带有 `<!-- YY:小记 Wiki -->` 标记的生成页。已有的人工记录请保留独立副本。
- **自由提问** 可直接输入问题。Enter 发送，Shift+Enter 换行。点「新对话」后，下次发送将开启新的上下文。页面刷新后可恢复当前 YY 进程中的对话。过往项目对话保留在 Orca。

首次发送在本机「小记」Bot 下开启原生支线对话，后续提问沿用该支线。「新对话」会在下次发送时开始另一条支线。YY 不会在 Orca 中登记笔记库项目。实际工具权限由 Orca 管理。指南和相关笔记内容可能交给所选模型处理并计费，请核对审批内容。

**写入前加载指南**。小记的普通对话（包括图片）、`/NoteDiscovery-markdown`、整理 Wiki、Read 新论文整理与旧论文补引用、手动日记都会附带本轮笔记库根目录的 `AGENTS.md` 路径和完整正文。定时日记由内置脚本在执行 `plan` 时提供最新正文，无需更新计划。指南仅约定写作规则，不能扩大任务范围或授予工具权限。文件缺失、为空、编码异常或指向链接时暂停相应任务，修复文件后再重试。YY 不把指南正文存进自动化队列、诊断日志或每日总结的聊天摘录。

「总结当前笔记」和 `/yy-note-read` 属于只读任务，不主动附带指南正文。原生 Harness 命令保留原有参数。

## 图片与命令

在小记的输入框点击回形针、粘贴截图，或把图片拖入输入区。单条消息最多 4 张，合计不超过 4 MiB，支持 PNG、JPEG、WebP 和 GIF。点击缩略图可放大，点击图片旁的 × 可移除。仅发图片时默认请助手分析图片。图片交给 Orca 当前会话处理，需使用支持图片的模型。YY 重新载入聊天时只显示图片数量。要把图存入论文或笔记，请使用各自的文件上传入口。

输入 `/` 或点斜杠按钮打开菜单。用方向键和 Enter 选中命令，填写需要的参数后再按 Enter 执行。普通文本用 Shift+Enter 换行。

| 在哪里 | 命令 | 作用 |
| --- | --- | --- |
| 小记 | `/new`、`/clear` | 开启新对话，保留原来的 Orca 对话 |
| 小记 | `/harness`、`/model`、`/effort` | 打开相应的选择器，或在命令后加当前可用的名称，例如 `/effort low` |
| 已有 Orca 会话 | `/compact`、`/plan`、`/default` | 在当前会话支持时压缩上下文、切换到计划模式或恢复默认模式。菜单也会列出智能体报告的文本命令 |
| Note | `/summary`、`/wiki`、`/mcp` | 总结当前笔记、整理 Wiki、打开 Note 设置 |
| Note | `/NoteDiscovery-markdown 要求`、`/日记` | 使用小记的科研笔记技能。日记命令只在开启每日总结并加载技能后可用 |
| 小记 | `/yy-note-read 查询内容` | 按需只读检索相关笔记，并给出库内出处 |

界面操作和会话设置请单独发送。其他斜杠命令按输入原文交给当前智能体，具体支持情况取决于 Harness。YY 不会把聊天输入当作本机终端命令执行。

接入方式见 [Orca 的图片与命令接口](../orca/README.md#bot-共享接口)。

## 让助手查笔记

小释、小编、小记和小技内置 [yy-note-read](../yy/skills/yy-note-read/SKILL.md)，无需下载。可以问小释「我在这篇论文上记了什么」，也可以给小编发 `/yy-note-read 查找当前论文的实验设计思路，列出来源`。个人记录需明确点名。小译和小技的下载前安全审查不接入这项能力。

原生 Orca 工作区需要[单独启用查阅技能](../orca/README.md#让-orca-查阅本机笔记)，默认关闭。

YY 只提供技能说明位置和笔记库路径。Agent 按需用原生工具或已连接的只读 MCP 检索，读取的内容可能进入对话并发送给所选模型。技能要求只读，实际文件权限由 Orca 和运行环境控制。

### 只读 MCP

**小记标题栏 → MCP** 与 **设置 → Note → Note MCP** 共用连接状态。检测到唯一可用的小记后，YY 默认连接本机 `yy-note`。插头控制流式输出，旁边的 MCP 按钮蓝色表示已连接。点击可断开或重连，当前浏览器会记住手动断开的选择。

小记使用 NoteDiscovery 自带的 stdio MCP，支持检索、读取、目录、标签、最近笔记、反向链接和图谱。配置只作用于该 Bot 的主聊天和支线，下轮对话生效。只读工具使用库内相对路径，写入仍按 Orca 的原生文件权限执行。关闭 Note 后无法查询，重启后可重新检测。断开 MCP 不会删除笔记，也不会撤销原有的文件工具权限。

工具绑定当前 YY 项目的 Python 和脚本绝对路径，迁移项目目录前可先断开，再在新位置连接。遇到同名配置时 YY 会保留原配置，请在 Orca 的小记工具页核对。

## 小记自动化

在小记标题栏点击 **MCP 旁的日历**，或打开 **设置 → Note → 小记自动化**。首次进入可选择是否开启每日总结及执行时间。任务由小记当前模型执行，相关论文或聊天内容可能发送给模型提供方并产生费用。Orca 要求审批时，在对应的小记支线确认。关闭 MCP 不会停用自动化。

- **Read 新论文摘要** 检测到唯一可用的本机小记后默认开启。创建小记前或手动关闭订阅期间导入的论文会跳过。小记暂时离线时保留入库事件，恢复后补收。删除小记后停止订阅，新建小记也会保留手动关闭的选择。小记在独立支线读取指定 PDF，整理[论文与可引用证据](#论文与可引用证据)。
- **每日总结** 默认关闭，预设本地时间 22:00。启用后，Orca 创建小记的原生每日计划。从启用当天开始汇总本机可读的全部 Orca 项目聊天、Bot 主聊天和支线，按当地自然日核对执行结果。未接入 Orca 的独立 CLI 日志不会纳入。小记只取必要的文本和工具结果，长消息可能节选。计划在 Orca 中运行，关闭 YY 不会撤销它。可在面板调整时间、暂停或「立即补记」。迁移项目或笔记库前先停用并核对原计划。
- **日记技能** 开启每日总结后，YY 在小记专属的 `skills/yy-agent-diary/` 注册[内置日记技能](skills/yy-agent-diary/SKILL.md)，此时可发送 `/日记` 单独记录今天。关闭后同时停用计划和手动命令，仅移除 YY 创建且未被修改的技能入口，保留技能源文件和日记。再次开启无需下载。遇到同名人工技能时请先核对冲突。
- **日记文件** 输出写入 `个人笔记/Agent日记/YYYY-MM-DD · 主要事件.md`，同日再次执行更新原文件。该目录的 `index.md` 链接每天的记录，`个人笔记/日记/` 留给本人手写。
- **补记** 离线后，下一次执行会逐日补齐缺失日期，并核对前一天定时总结之后的工作。核实没有科研活动时写「无科研活动」。历史读取不完整时标为「待补全」。同日重名或遇到无标记的手写笔记时保留原文件。

### 论文与可引用证据

每篇论文有一份摘要和一份引用汇总，分别直接保存在 `论文/` 和 `引用/`，不为单篇论文新建子目录。两个文件同名，格式为 `<论文名> · <Read ID 前12位>.md`。新建时优先取 Read 的论文题名，题名为空时取去掉扩展名的 PDF 文件名。已有摘要时沿用摘要的文件名。

例如，摘要为 `论文/检索增强学习 · 0123456789ab.md`，对应的引用汇总为 `引用/检索增强学习 · 0123456789ab.md`。双向链接使用相对笔记库根目录的路径，省略 `.md`。

- 新摘要的 `## 可引用证据` 小节只放一次 `[[引用/检索增强学习 · 0123456789ab|查看全部引用]]`。
- 引用汇总的 YAML 后单独写一行 `<!-- YY:Read引用 -->`，在第一条论点前放 `[[论文/检索增强学习 · 0123456789ab|返回论文摘要]]`。

小记只摘录能在 PDF 指定页上逐字核对的英文原句或短句，每条引文都附中文解读和适用范围。同一论点合并记录，不设目标条数或上限。缺少英文原文的条目直接跳过。整篇找不到可用英文原文时，Read 显示「小记待核对」。

汇总文件顶部只写一份 YAML 元数据，包含 `type: "引用"`、完整的 `read_id`、`title`、`source`（原论文题名）、`author`、`year`、`doi`、`citekey`、`domain`、`tags`、`created` 和 `status: "待核实"`。未知书目信息留空。

各条论点在文件内从 `01` 连续编号，`09` 后接 `10`，`99` 后接 `100`。每条用二级标题和单行定位开头，后接三个独立小节。以下为虚构示例，实际引用须从对应页逐字摘录。

```markdown
## 01 · 检索邻居数
定位：PDF 第 5 页，实验设置

### 英文原文
> We used eight neighbors in all experiments.

### 中文解读
作者在所有实验中都使用了八个邻居。

### 适用范围
这句话只说明实验设置，不能证明八个邻居是最优选择。
```

写入论文前，请逐项检查以下内容。

- **英文原文** 在同一 PDF 页上连续摘录，每行以 `> ` 开头。保留拼写、大小写、标点、数值和单位，禁止改写、翻译、回译、拼接或用图表转述替代原句。
- **中文解读** 解释引文支持的论点，核对实验条件、指标、单位、数值及比较对象。标为「转引待核」的内容须追溯到原始研究。
- **适用范围** 核对样本、方法和实验设计的局限，避免把相关性写成因果关系，或把数值差异写成统计显著。

YY [检查笔记](paper-evidence.mjs)中的论文标识、PDF 页序、必填小节、重复引文和链接，Read 在本机[按页查找原句](../read/paper_quotes.py)。只有全部通过才回填引用条数。扫描件没有文字层、排版导致文字无法提取或原句未匹配时，保留文件并提示核对页码和内容。修正笔记后点击「核对并重试」可重新验证，已有引文文件不会触发重复派单。已完成的旧笔记不自动改写。中文解读和适用范围仍需人工核实。Read 保留原文摘要，小记的中文摘要与原文不同时单独保存。题名、作者和年份只补空缺。

**给旧论文补引用**　在 Read 文献库确认开启「小记自动补全」后，小记会逐篇为已有摘要且从未生成引用的论文补充引用。也可以只处理本次所选的论文。

**文件变动**　Note 和 Read 后台同时运行时，[文件监听](paper-presence.mjs)会检查「论文」「引用」两处目录，在启动、文件变动和定期复查时按文件名与完整的 `read_id` 核对关联。小记订阅关闭时也能同步。关闭后台期间发生的变动在两个服务下次同时运行时核对。删除摘要或引用后，文献库会标记待补，自动补全不会重新派单。手动确认仅补摘要时保留已有引用文件和原记录的条数，补引用时保留摘要。恢复原文件会重新显示先前记录的结果。文件监听只确认文件归属，不重新分析手工编辑的正文。

- 「批量补全」默认勾选「请小记整理论文」，单篇「补全论文信息」默认不勾选。保持勾选并点击「开始补全」才会授权小记处理本次选择。取消勾选后，本次不向小记提交任务。
- 摘要和引用都齐全的论文仍保留在列表中，显示「已齐全」和引用条数。即使全选，执行时也会直接跳过这些论文。

补引用时，小记重新阅读 PDF，只在 `引用/` 新建一份与原摘要同名的汇总文件，原论文笔记保持只读。打开原摘要的反向链接即可查看汇总。Read 只更新引用条数和任务状态。调用模型可能产生费用。

若显示「小记待核对」，先检查 Orca 中小记的论文支线、PDF 和笔记文件，再到「小记自动化」点击「核对并重试」。已派发但结果不明的请求只核对文件。若小记已明确结束且没有生成引用，手动重试可能再次调用模型。

## Note 接口

[Note 服务](service.mjs) 向 YY 注册生命周期接口及[小记](agent.mjs)。Note 在独立 Python 环境和进程中提供网页、静态资源以及同源 API，默认只监听 `127.0.0.1:6772`。YY 不代理笔记 CRUD。启动方式及存储位置见[新建笔记与备份](#新建笔记与备份)。本机运行默认免登录，外部网页不能跨源读取笔记。不要将端口转发到公网。

Note 运行时，`5173` 上的 `GET /api/note/agent` 读取当前会话。该路径下的 `GET /catalog` 检测本机小记，按 Harness 返回模型及思考强度，不返回本地目录。创建表单使用 `POST /options`、`/create` 和 `/create/disconnect`。创建及重试撤销均要求用户确认，临时配对只由服务端管理。写请求须提供相同 Origin、`X-YY-Action: 1` 和 JSON。

`POST /send` 在唯一的本机小记 Bot 下使用原生支线对话，支持 `live` 及 `selection.agent`、`selection.model`、`selection.effort`，返回 NDJSON。只有已安装、已启用且 Orca 允许新建聊天的 Harness 可供选择。已有支线依靠 Orca 的 `agent-session.switch-provider.v2` 切换。宿主不支持时会提示新建对话或更新 Orca。关闭流式后仍保留进度、审批和最终答复。

`/answer` 提交工具审批或问题回答，`/stop` 请求停止，`/new` 清空当前会话引用。发送与审批均核对支线归属。笔记库的真实路径由服务端写入任务提示，前端只能指定库内已保存笔记的相对路径。Bot 仍使用 Orca 自己的主目录，YY 不再登记文件夹项目。工具和文件操作由 Orca 执行，结束后 YY 通知编辑器更新目录。运行中不能通过插件管理重启或停用 Note。断开浏览器不取消任务，重连时读取已有状态，不重发指令。

### 技能、日程与入库事件

小记的 [自动化](automations.mjs) 通过 `GET /api/note/agent/automation` 检测本机日程，通过同路径的 `POST` 保存设置、请求补记或核对论文，写入要求 `confirm: true`。`GET /api/note/agent/automation/activity` 仅读本地进度和目录版本。浏览器不能指定运行命令、库路径、Bot ID 或任意计划。日程交给 [Orca 原生计划](diary-cron.mjs)，[日记技能](skills/yy-agent-diary/SKILL.md) 分页获取当日本机结构化聊天证据并按日期维护索引。

[小记专属技能](skill-binding.mjs) 通过 Orca 的 `bots.skillProjects.scan` 核实本机小记的自有目录。初始化、检测 Bot 和首次对话时，[Markdown 安装器](markdown-binding.mjs) 会自动准备 [NoteDiscovery-markdown](skills/notediscovery-markdown/SKILL.md)。源码目录和标识用小写，Orca 中的技能名保留大小写。副本带有库路径和基于 Bot、笔记库与正文计算的校验值。升级只更新同一小记和库的未改动副本。`GET /api/note/agent/catalog` 的 `markdown` 字段只返回状态和提示。

用户在 YY 开启每日总结时，[日记技能绑定](diary-binding.mjs) 只在小记专属目录建立指向本项目的技能入口，关闭后只移除原样入口。手动和定时调用同时受开关约束，读取历史前还要核对 Bot ID 和原生计划。文件冲突、指向库外的链接和旧计划目标变动均需先核对。

Read 在导入事务内写入 `paper_outbox`，由 YY 的 `read.paper.created` 事件通知 [论文订阅](paper-subscription.mjs)。订阅绑定唯一小记的 ID，按创建时间与上次恢复订阅时间的较晚者过滤入库事件，离线时保留既有偏好。提供方由工作台按服务生命周期注册。私有 [论文接口](../read/paper_events.py) 只通过当前后台的控制通道调用，执行前后检查库标识和论文 ID。不要通过浏览器公开应用令牌或 PDF 的绝对路径。

新论文订阅默认只处理订阅期间导入的论文。用户可在 Read 手动选择旧论文，或开启文献库右下角的[小记自动补全](../read/README.md#补全论文信息)。后者默认关闭。`GET /api/note/agent/paper-status` 核对小记和新论文订阅状态。YY 先处理导入事件，再按需从 Read 领取一篇遗漏的旧论文。每次领取都核对开关和小记身份，复用同一队列与派单记录。摘要和引用均已齐全的论文不会重复派单。自动和手动补引用的任务都带有 `citationsOnly`，核对文件后只提交论文 ID 和 `citationCount`。

[yy-note-read](../yy/skills/yy-note-read/SKILL.md) 由宿主提供给小释、小编、小记和小技，工具执行沿用 Orca。YY 不把笔记正文随请求批量注入。小译和隔离审查不附加该技能。原生工作区通过共享技能接口按用户选择安装，保存版本以支持升级后安全关闭。

Read 的选段笔记接口见[选段笔记、高亮和问答](../read/README.md#选段笔记高亮和问答)。

## 开发与维护

YY 主仓库统一管理 Note 的源码和[忽略规则](../../../.gitignore)。个人笔记、插件配置、独立 Python 环境和下载的浏览器依赖均不随源码提交。Note 目录没有独立 Git 仓库、子模块或 GitHub 工作流。原作者的版权声明和 [MIT 许可全文](../../../README.md#notediscovery-许可声明)收录在项目根目录的 README。

Note 和本地 HTML 预览使用 MathJax CHTML。安装脚本会核对本地字体，并用 [YY Vector](scripts/vector_fonts/build.py) 替换普通和粗体向量箭头，兼容已有缓存。单独导出的 HTML 通过 CDN 加载同版本 MathJax SVG 脚本，显示公式仍需联网，箭头无需另行下载字体。[字体来源及许可](../../../resources/fonts/NOTICE.md)

使用开发服务器时，先在 YY 根目录执行 `npm.cmd run setup:note`。安装脚本只准备依赖，不替换 Note 源码。

源码开发者也可以单独运行 `.\.venv-note\Scripts\python.exe -I -B backend\src\note\__main__.py`，再访问上面的 NoteDiscovery 地址。这时无需启动 YY 或 Orca。独立进程和 YY 管理的进程使用同一端口，切换启动方式前请先停止原进程。

Note 随主仓库维护。修改笔记业务逻辑请从 [API](backend/main.py)、[文件操作](backend/utils.py) 和 [搜索索引](backend/note_index.py) 入手。编辑器位于 [frontend](frontend/)，由 [独立进程](__main__.py) 直接提供。发布前端变更时更新 [VERSION](VERSION)，以刷新浏览器和 Service Worker 的版本缓存。不要把个人笔记、插件状态或虚拟环境提交到仓库。

修改 [Python 接口](backend/main.py) 后，在 YY 的插件管理中重启 Note。修改[编辑器](frontend/app.js)或[页面](frontend/index.html)后，刷新页面即可验证。

## 上游功能参考

下方介绍来自 NoteDiscovery。YY 的启动入口为 [__main__.py](__main__.py)，服务配置以 YY 的启动代码为准。

<p align="center">
  <img src="docs/logo.svg" alt="NoteDiscovery" width="120">
</p>

<h1 align="center">NoteDiscovery</h1>

<p align="center"><i>Your Self-Hosted Knowledge Base</i></p>

## What is NoteDiscovery?

NoteDiscovery is a **lightweight, self-hosted note-taking application** that puts you in complete control of your knowledge base. Write, organize, and discover your notes with a beautiful, modern interface—all running on your own server.

<p align="center">
  <img src="docs/carousel-1.jpg" alt="Editor and sidebar" width="32%">
  <img src="docs/carousel-2.jpg" alt="Full-text search" width="32%">
  <img src="docs/carousel-6.jpg" alt="Graph view of linked notes" width="32%">
</p>
<p align="center"><sub><i>Write · Find · Discover</i></sub></p>

## 🎯 Who is it for?

- **Privacy-conscious users** who want complete control over their data
- **Developers** who prefer markdown and local file storage
- **Knowledge workers** building a personal wiki or second brain
- **Teams** looking for a self-hosted alternative to commercial apps
- **Anyone** who values simplicity, speed, and ownership

---

<p align="center">
  <a href="https://www.notediscovery.com"><img src="docs/website-button.svg" alt="Official Website"></a>
  &nbsp;&nbsp;
  <a href="https://gamosoft-notediscovery-demo.hf.space"><img src="docs/demo-button.svg" alt="Try Live Demo"></a>
</p>
<p align="center">
  <a href="https://www.pikapods.com/pods?run=notediscovery"><img src="https://www.pikapods.com/static/run-button.svg" alt="Run on PikaPods"></a>
  &nbsp;&nbsp;
  <a href="https://ko-fi.com/gamosoft"><img src="https://ko-fi.com/img/githubbutton_sm.svg" alt="Buy Me a Coffee at ko-fi.com"></a>
</p>

---

## ✨ Why NoteDiscovery?

### vs. Commercial Apps (Notion, Evernote, Obsidian Sync)

| Feature | NoteDiscovery | Commercial Apps |
|---------|---------------|-----------------|
| **Cost** | 100% Free | $xxx/month/year |
| **Privacy** | Your server, your data | Their servers, their terms |
| **Speed** | Lightning fast | Depends on internet |
| **Offline** | Always works | Limited or requires sync |
| **Customization** | Full control | Limited options |
| **No Lock-in** | Plain markdown files | Proprietary formats |

### Key Benefits

- 🔒 **Total Privacy** - Your notes never leave your server
- 📴 **No CDN Required** - The app and its shared links serve every browser library locally, so they work on air-gapped networks — see [documentation/THIRD_PARTY.md](documentation/THIRD_PARTY.md)
- 🔐 **Optional Authentication** - Simple password protection for self-hosted deployments
- 💰 **Zero Cost** - No subscriptions, no hidden fees
- 🚀 **Fast & Lightweight** - Instant search and navigation
- 🎨 **Beautiful Themes** - Multiple themes, easy to customize
- 🔌 **Extensible** - Plugin system for custom features
- 📱 **Responsive** - Works on desktop, tablet, and mobile
- 📂 **Simple Storage** - Plain markdown files in folders
- 🧮 **Math Support** - LaTeX/MathJax for beautiful equations
- 📄 **HTML Export & Print** - Export notes as standalone HTML or print
- 🕸️ **Graph View** - Interactive visualization of connected notes
- ✏️ **Drawing editor** - In-app sketches as `drawing-*.png` next to your notes — see [documentation/DRAWING.md](documentation/DRAWING.md)
- ⭐ **Favorites** - Star your most-used notes for instant access
- 📑 **Outline Panel** - Navigate headings with click-to-jump TOC
- 🤖 **AI Assistant Ready** - MCP integration for Claude, Cursor & more

## 🤖 AI-Powered Note Management

<p align="center">
  <img src="https://img.shields.io/badge/MCP-Compatible-blueviolet?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IndoaXRlIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0iTTEyIDJhMTAgMTAgMCAxIDAgMTAgMTBIMTJWMnoiLz48cGF0aCBkPSJNMjEuMTggOC44MmMtLjI4LS40LS43Mi0uODItMS4xOC0uODJoLTNjLS40NiAwLS45LjQyLTEuMTguODItLjI4LjQtLjMyLjk4LS4xMiAxLjQybDEuNSAzYy4yLjQ0LjY2LjcgMS4xMi43aDEuMzZjLjQ2IDAgLjkyLS4yNiAxLjEyLS43bDEuNS0zYy4yLS40NC4xNi0xLjAyLS4xMi0xLjQyeiIvPjwvc3ZnPg==" alt="MCP Compatible">
  <img src="https://img.shields.io/badge/Works%20with-Claude-orange?style=for-the-badge" alt="Works with Claude">
  <img src="https://img.shields.io/badge/Works%20with-Cursor-blue?style=for-the-badge" alt="Works with Cursor">
</p>

NoteDiscovery includes a built-in **Model Context Protocol (MCP)** server, letting AI assistants directly interact with your notes:

| What AI Can Do | Example |
|----------------|---------|
| 🔍 **Search & Discover** | *"Find all my notes about literature reviews"* |
| 📝 **Create & Edit** | *"Create a meeting notes template for tomorrow"* |
| 📁 **Organize** | *"Move all project notes to the archive folder"* |
| 🏷️ **Tag & Categorize** | *"List all notes tagged with #urgent"* |
| 📊 **Explore Connections** | *"Show me the knowledge graph of my notes"* |
| ✍️ **Append Ideas** | *"Add this thought to my daily journal"* |

YY disables the HTTP MCP endpoint in `__main__.py`. See [MCP.md](documentation/MCP.md) for the upstream integration and tool descriptions.

## 📺 Watch the tour

<p align="center">
  <a href="https://www.youtube.com/watch?v=qur5uemWeJA">
    <img src="https://img.youtube.com/vi/qur5uemWeJA/maxresdefault.jpg" alt="Watch a short tour" width="720">
  </a>
</p>
<p align="center"><i>▶ Small walkthrough — sharing, favorites, search, backlinks, and more</i></p>

### Dashboard Integration

<a href="https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons@master/svg/notediscovery.svg" target="_blank">
  <img src="https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons@master/svg/notediscovery.svg" alt="NoteDiscovery Icon" width="64" height="64">
</a>

An official icon for NoteDiscovery is now available on [Dashboard Icons](https://dashboardicons.com/icons/notediscovery)!  
Use it in your self-hosted dashboards like Homepage, Homarr, Dashy, Heimdall, etc...

## 📚 Documentation

Want to learn more?

- 🎨 **[THEMES.md](documentation/THEMES.md)** - Theme customization and creating custom themes
- ✨ **[FEATURES.md](documentation/FEATURES.md)** - Complete feature list and keyboard shortcuts
- ✏️ **[DRAWING.md](documentation/DRAWING.md)** - Built-in drawing editor (`drawing-*.png`), save behavior, and API notes
- 🏷️ **[TAGS.md](documentation/TAGS.md)** - Organize notes with tags and combined filtering
- 📋 **[TEMPLATES.md](documentation/TEMPLATES.md)** - Create notes from reusable templates with dynamic placeholders
- 🧮 **[MATHJAX.md](documentation/MATHJAX.md)** - LaTeX/Math notation examples and syntax reference
- 📊 **[MERMAID.md](documentation/MERMAID.md)** - Diagram creation with Mermaid (flowcharts, sequence diagrams, and more)
- 🔌 **[PLUGINS.md](documentation/PLUGINS.md)** - Plugin system and available plugins
- 🧩 **[plugins/contrib/](plugins/contrib/README.md)** - Optional community plugins and how to install them
- 🌐 **[API.md](documentation/API.md)** - REST API documentation and examples
- 🤖 **[MCP.md](documentation/MCP.md)** - AI assistant integration (Claude, Cursor, and more)
- 🔐 **[AUTHENTICATION.md](documentation/AUTHENTICATION.md)** - Enable password protection for your instance
- 🔧 **[ENVIRONMENT_VARIABLES.md](documentation/ENVIRONMENT_VARIABLES.md)** - Configure settings via environment variables
- 📦 **[THIRD_PARTY.md](documentation/THIRD_PARTY.md)** - Locally hosted browser libraries, licences, and how to update them

## 🌍 Multiple Languages

NoteDiscovery supports multiple interface languages via JSON locale files in `locales/`. Open **Settings** → **Language** to choose an installed language.

**To add your own language:** See the [Contributing Guidelines](CONTRIBUTING.md#-contributing-translations) for instructions on creating translation files.

## 🤝 Contributing

**Before submitting a pull request**, especially for major changes, please:
- Read our **[Contributing Guidelines](CONTRIBUTING.md)**
- Open an issue first to discuss major features or significant changes
- Ensure your code follows the project's style and philosophy


## 🔒 Security Considerations

NoteDiscovery is designed for **self-hosted, private use**. Please keep these security considerations in mind:

### Network Security
- ⚠️ **Do NOT expose directly to the internet** without additional security measures
- Run behind a reverse proxy (nginx, Caddy) with HTTPS for production use
- Keep it on your local network or use a VPN for remote access
- YY binds Note to the loopback address `127.0.0.1:6772`.

### Authentication
- **Password protection is DISABLED by default** (default password: `admin`)
- ⚠️ **ENABLE AUTHENTICATION AND CHANGE THE DEFAULT PASSWORD** if exposing to a network!
- See **[AUTHENTICATION.md](documentation/AUTHENTICATION.md)** for complete setup instructions
- To disable auth, set `authentication.enabled: false` in `config.yaml`
- Perfect for single-user or small team deployments
- For multi-user setups, consider a reverse proxy with OAuth/SSO

### Data Privacy
- YY stores notes as plain Markdown files in the configured Note directory.
- No data is sent to external services
- Regular backups are recommended

### Best Practices
- Run on `localhost` or a private network only
- Keep your system and dependencies updated
- Review and audit any plugins you install
- Set appropriate file permissions on the notes directory.

**TL;DR**: Perfect for personal use on your local machine or home network. Enable built-in password protection if needed, or use a reverse proxy with authentication if exposing to wider networks.

## 📄 License

See the [NoteDiscovery copyright and MIT license in the YY README](../../../README.md#notediscovery-许可声明).

---

Made with ❤️ for the self-hosting community
