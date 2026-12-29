![YY-Research 本地 AI 科研工作台，包含 Agent、Read、Write、Note 和 Skills 五个模块](assets/yy-research-banner.png)

# Yuan_Ye_Research · YY 科研工作台<br><sub>人生不止眼前的苟且，还有草原和田野！！！</sub>

YY 是在 Windows 本机运行的科研工作台。可以在桌面窗口或浏览器中读论文、写 LaTeX、整理笔记和查找科研技能。文献、项目和笔记默认保存在这台电脑上。

## 快速开始

**[下载 Windows x64 桌面版 ZIP](https://github.com/Ever-ww/Yuan_Ye_Research/releases/latest/download/YY-Research-Windows-x64.zip)**　·　[发布记录与校验文件](https://github.com/Ever-ww/Yuan_Ye_Research/releases/latest)

1. 将 ZIP 完整解压到新的可写文件夹，保留同目录的所有文件。升级前请先保存工作并退出旧版 YY。
2. 双击 **`YY-Research.exe`** 打开桌面工作台。无需安装 Node.js、Python、uv 或 Git。
3. 从「设置 → 入门指南 → 体验完整科研流程」开始。演示使用预设内容，无需账号或 API Key。

首次使用 Agent 请在桌面窗口内点击「连接本机 Orca」。[桌面版说明](desktop/README.md) · [排查日志](backend/LOGGING.md)

**浏览器入口**　同包的 `YY-Research-Web.exe` 可在桌面端启动前或启动后打开[网页工作台](http://127.0.0.1:5173/)。两端共用同一工作台和本机科研资料，分别保存配对和界面偏好。若先开网页版，请保留启动窗口。关闭或刷新网页不会停止后台。

**关闭桌面窗口**　点 × 默认会询问。「收起到托盘」可让任务继续运行。无论哪端先启动，选择「退出并停止后台」都会停止当前工作台管理的全部服务，已连接的网页也会断开。独立运行的 Orca 会保留。勾选「记住我的选择」后，可在托盘右键菜单的「关闭窗口时」中更改。后台忙碌时仍会提示。保存工作后也可按 `Ctrl+Q` 请求退出。

便携包暂未签名。如需校验，请在 PowerShell 运行 `Get-FileHash .\YY-Research-Windows-x64.zip`，将结果与发布页的 `SHA256SUMS.txt` 比对。

**卸载与清理**　保存工作并结束任务后，在 **设置 → 存储与卸载** 打开本机向导。也可以退出 YY 后双击便携包的 `Uninstall.exe`。默认保留论文、笔记、共享 Skills、用户配置、Orca 和 TinyTeX。需要移除 Write 安装的工具链时，单独勾选「卸载由 YY 安装的 TinyTeX」。没有可核实的安装记录时，请查看手动卸载指引。若使用了小记每日总结，建议在 Orca 在线时从设置进入，核对是否一并移除计划和运行记录。详见[清理范围与备份](backend/README.md#存储与卸载)。

**从源码启动**　[下载源码 ZIP](https://github.com/Ever-ww/Yuan_Ye_Research/archive/refs/heads/main.zip)，解压后双击 [`YY-Research-Desktop.cmd`](YY-Research-Desktop.cmd) 打开桌面版，或用 [`YY-Research.cmd`](YY-Research.cmd) 打开网页版。首次启动会联网准备运行环境和依赖，网络中断后可再次双击重试。退出后可双击 [`Uninstall-YY.cmd`](Uninstall-YY.cmd) 清理本机数据，保留源码和开发环境。[开发、打包与后台管理](backend/README.md)

**模块指南**　[Agent](backend/src/orca/README.md) · [Read](backend/src/read/README.md) · [Write](backend/src/write/README.md) · [Note](backend/src/note/README.md) · [Skills](backend/src/skills/README.md)

**科研技能广场**　打开 Skills 即可搜索[公共科研技能索引](https://github.com/Ever-ww/Yuan_Ye_Research_Skills)，无需部署采集器或填写个人 Token。想了解目录如何更新，可查看[收录规则](https://github.com/Ever-ww/Yuan_Ye_Research_Skills#收录规则)和[最近采集记录](https://github.com/Ever-ww/Yuan_Ye_Research_Skills/actions/workflows/sync.yml)。

**论文信息**　Read 在本机识别 PDF 首页的摘要、年份和发表来源。可在文献详情点「补全论文信息」，也可在「批量补全」中选择一篇或多篇。批量补全默认勾选「请小记整理论文」，点击「开始补全」才会把论文交给小记，可能产生模型费用。需要持续处理历史论文时，可单独开启文献库右下角的「小记自动补全」（默认关闭）。已有小记摘要的论文只补引用，摘要和引用齐全的论文仍显示在列表中，执行时自动跳过。详见[补全论文信息](backend/src/read/README.md#补全论文信息)。

**可引用证据**　每篇论文的全部引用汇总到 Note「引用」目录下的一份 Markdown，与「论文」目录下的摘要同名。点击「查看全部引用」，可逐条查看英文原文、PDF 页码、中文解读和适用范围。Read 在本机按页核对英文原句，全部匹配后显示引用条数，保留原文摘要。没有可核对的英文原文时显示「小记待核对」。旧论文可在「补全论文信息」中勾选「请小记整理论文」，通过原笔记的反向链接查看新增汇总。定稿前请[对照原文核实证据](backend/src/note/README.md#论文与可引用证据)。

**笔记总索引**　在 Note 打开根目录 `index.md` 的预览，可按标题查看论文摘要、引用和其他笔记。论文和引用优先显示题名与年份，点击标题即可打开，点击「返回总索引」回到清单。小记完成整理后，已保存的总索引会自动刷新。

**删除与恢复**　将 Read 论文移入回收站会保留笔记。再次导入同名、内容完全一致的已整理论文，会从回收站恢复原记录，沿用笔记和标注。同名的修订稿按新论文处理。删除 Note 中已生成的摘要或引用文件后，Read 会提示缺失项。恢复原文件即可重新关联，也可在「补全论文信息」中确认只补缺失部分。自动补全会跳过主动删除的笔记。

**期刊评级**　在「设置 → Read → 文献库 → easyScholar · 期刊评级」中[申请 API Key](https://www.easyscholar.cc/console/user/open)，粘贴 SecretKey，测试连接并保存。选中文献即可在详情中查询评级。列表默认显示有数据的 IF、JCR、中科院分区和 CCF。设置中可搜索 19 所高校和 26 个期刊、会议指标，已勾选的扩展项也会保留。「同步指标」可补充接口能识别的目录，更多高校和自定义数据集将在后续版本中陆续支持。自动查询默认关闭。详见[查询与缓存](backend/src/read/README.md#期刊评级)。

**论文编译**　Write 优先使用已安装的 LaTeX。Windows 上若没有编译器，可在初稿或微调模式的 PDF 预览区点击「一键安装 TinyTeX」，或点「编译」按提示安装并继续。便携包不内置 TeX，首次下载需要联网，请预留 2 GB 空间。详见[编译与选区](backend/src/write/README.md#编译与选区)。

使用智能体时，在 Agent 页面按提示安装并连接 Orca。YY 对照 Orca v1.4.305 注册了 47 项 Agent，每次启动后台时自动查找其中适用于 Windows 的程序并复用已验证的路径。可在「设置 → Agent」展开完整清单。详见[Agent 启动与路径](backend/src/orca/README.md#agent-启动与路径)。

## 免责声明与使用提示

- **科研准确性**　YY 按现状提供，不保证 AI 生成的摘要、译文、引用或代码准确。请对照原文核查引文，复现实验结果，并遵守所在机构和投稿渠道的 AI 使用与披露要求。
- **数据与费用**　使用在线翻译或模型时，服务商可能收到论文、笔记或对话内容并收取费用。处理未公开或受保密约束的材料前，请确认有权发送，并核对服务商的数据处理和计费规则。
- **自动化范围**　检测到唯一可用的「小记」后，YY 默认会让它为新导入的 Read 论文生成摘要和引用笔记。每日总结默认关闭，开启后会汇总本机可读的 Orca 项目和 Bot 对话。退出 YY 后，Orca 仍会保留定时任务。两项功能可在「设置 → Note → 小记自动化」分别关闭。
- **文件与权限**　智能体可在授权范围内执行命令、修改或删除文件。请先备份重要资料，按需授权，仔细核对操作对象。请勿分享 Orca 配对链接或 API 密钥。
- **第三方技能**　Skills 广场收录和「小技」审查均不保证技能安全。启用前请自行检查来源、许可证、指令和脚本，避免恶意指令导致数据泄露或文件损坏。

## 开源项目与参考来源

项目链接指向上游。版本和实际安装范围以 [npm 清单](package.json)、[锁文件](package-lock.json)、[Read、Write 与 Skills 依赖](backend/requirements.txt)、[Note 依赖](backend/src/note/requirements.txt)和 [Note 浏览器库清单](backend/src/note/documentation/THIRD_PARTY.md)为准。各项目及所选模型分别适用其许可和服务条款。

<details>
<summary>直接集成与开发工具</summary>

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
| Windows 桌面版 | [Electron](https://github.com/electron/electron)、[resedit](https://github.com/jet2jet/resedit-js)、[pe-library](https://github.com/jet2jet/pe-library-js) | 桌面窗口、托盘与打包时的程序图标和版本信息 |
| 安装与打包 | [curl](https://curl.se/)、[uv](https://github.com/astral-sh/uv)、[pip](https://github.com/pypa/pip)、[PyInstaller](https://pyinstaller.org/) | 准备 Python 环境、制作 Windows 便携包。早期 Orca 下载使用 curl，现由 [Windows 下载脚本](backend/src/orca/download.ps1)显示进度并在断线时自动重连 |

</details>

<details>
<summary>按需接入的服务和写作工具</summary>

| 场景 | 项目与接入方式 |
| --- | --- |
| 智能体 | [Codex](https://github.com/openai/codex) 和 [Gemini CLI](https://github.com/google-gemini/gemini-cli) 等由本机 Orca 调用。YY 检测运行环境，用户选择可用的智能体和模型 |
| 划词翻译 | [LibreTranslate](https://github.com/LibreTranslate/LibreTranslate) 和 [Ollama](https://github.com/ollama/ollama) 通过 HTTP 接入，需自行准备服务和模型。其他翻译服务见[配置入口](frontend/src/plugins/read/provider-guides.ts) |
| 期刊评级 | Read 使用个人密钥向 [easyScholar](https://www.easyscholar.cc/console/user/open) 查询期刊或会议评级。按 DOI 识别发表来源时调用 [Crossref REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) |
| 论文编译 | [LaTeX](https://www.latex-project.org/)、[TeX Live](https://tug.org/texlive/)、[TinyTeX](https://github.com/rstudio/tinytex-releases)、[MiKTeX](https://miktex.org/)、[Tectonic](https://github.com/tectonic-typesetting/tectonic)。Write 调用本机可用的 pdfLaTeX、XeLaTeX、LuaLaTeX 或 Tectonic |
| 引文与定位 | [BibTeX](https://ctan.org/pkg/bibtex)、[Biber](https://ctan.org/pkg/biber)、[SyncTeX](https://github.com/jlaurens/synctex) 用于参考文献编译和源码与 PDF 双向定位 |
| 模板与绘图 | [IEEEtran](https://ctan.org/pkg/ieeetran)、[changes](https://ctan.org/pkg/changes)、[PGF/TikZ](https://ctan.org/pkg/pgf)、[PGFPlots](https://ctan.org/pkg/pgfplots) 用于期刊模板、修订标记、绘图与编译验证。TinyTeX 的 IEEE 常用宏包见[安装脚本](scripts/setup-write-ieee.mjs) |

</details>

<details>
<summary>设计参考与选型调研</summary>

| 场景 | 参考项目 | 参考范围 |
| --- | --- | --- |
| Read 期刊评级 | [Zotero Style](https://github.com/MuiseDestiny/zotero-style)、[同名数据集示例](https://github.com/MuiseDestiny/zotero-style/issues/904)与[请求频率讨论](https://github.com/MuiseDestiny/zotero-style/issues/1446)、[Green Frog](https://github.com/redleafnew/zotero-updateifsE/issues/38) 与[自定义目录示例](https://github.com/redleafnew/zotero-updateifsE/issues/72)、[RankLens](https://github.com/xlnn/RankLens)、[MyScholar](https://greasyfork.org/zh-CN/scripts/591001)、[easyScholar 公开目录](https://www.easyscholar.cc/document/detail) | 发表来源识别、评级字段与别名、查询限速与缓存 |
| Read 翻译与文献库 | [PDF Reader Translate](https://github.com/klu6163-droid/pdf-reader-translate)、[PaperPilot Web](https://github.com/wyhao2333/paperpilot-web)、[Zotero PDF Translate](https://github.com/windingwind/zotero-pdf-translate) | 选段到 Python 的请求流程、文献库与多服务选择、译文侧栏交互 |
| Read 阅读器与存储 | [EmbedPDF](https://github.com/embedpdf/embed-pdf-viewer)、[Zotero Reader](https://github.com/zotero/reader)、[Zotero Web Library](https://github.com/zotero/web-library)、[Paperless-ngx](https://github.com/paperless-ngx/paperless-ngx) | 评估 PDF 选区、多文档界面、资料库和文档接口。最终阅读器使用 PDF.js |
| Read 其他候选 | [Readest](https://github.com/readest/readest)、[Agentero](https://github.com/poco-ai/Agentero)、[paper-companion](https://github.com/zty142857/paper-companion)、[ReadPI](https://github.com/PiDesign-314/ReadPI)、[paper-hub](https://github.com/jomify/paper-hub) | 仅查阅公开项目介绍 |
| 翻译客户端 | [DeepL Python](https://github.com/DeepL/deepl-python)、[Ollama Python](https://github.com/ollama/ollama-python) | 对照翻译和模型接口。YY 通过 HTTPX 请求服务，未安装这两个 SDK |
| Write | [Overleaf](https://github.com/overleaf/overleaf) | 参考模板导入、源码与预览布局及[首错停止选项](https://docs.overleaf.com/troubleshooting-and-support/stop-on-first-error)。项目在本机编辑和编译 |
| Note 科研整理 | [research_LLM_wiki](https://github.com/jinleiphys/research_LLM_wiki)、[dailypaper-skills](https://github.com/huangkiki/dailypaper-skills) | 参考知识整理、来源追踪与定时工作流程，开发[小记科研日记](backend/src/note/skills/yy-agent-diary/SKILL.md) |
| Note 笔记语法 | [obsidian-markdown](https://github.com/obsidianmd/obsidian-skills/blob/main/plugins/obsidian/skills/obsidian-markdown/SKILL.md) | 按 NoteDiscovery 支持的语法和 YY 科研规则改写为小记默认技能 [NoteDiscovery-markdown](backend/src/note/skills/notediscovery-markdown/SKILL.md) |

另有几项只出现在上游资料中。PDF Reader Translate 的部分版本包含 [pdf2zh](https://pypi.org/project/pdf2zh/)，NoteDiscovery 的文档提到 [mcp-proxy](https://github.com/sparfenyuk/mcp-proxy)、[Homepage](https://gethomepage.dev/) 和 [Dashboard Icons](https://dashboardicons.com/icons/notediscovery)。YY 无需安装这些工具。Note 自带的配色参考见[主题文件](backend/src/note/themes/)，包括 [Dracula](https://draculatheme.com/)、[Nord](https://www.nordtheme.com/)、Cobalt2 和 Gruvbox 等。

</details>

<details>
<summary>Write 与 Skills 可选技能仓库</summary>

公共目录的设计参考了 [Skills Atlas](https://github.com/devohmycode/skills-atlas) 的压缩索引分发、[SkillHub](https://github.com/airano-ir/skillhub) 的集中采集、[Vercel Skills](https://github.com/vercel-labs/skills) 的安装与发现、[ClawHub](https://github.com/openclaw/clawhub) 的版本管理以及 [SkillsMP](https://skillsmp.com/about) 的检索体验。[YY 采集器](https://github.com/Ever-ww/Yuan_Ye_Research_Skills) 独立读取公开仓库。工作流使用 GitHub 官方 [checkout](https://github.com/actions/checkout)、[upload-artifact](https://github.com/actions/upload-artifact)、[download-artifact](https://github.com/actions/download-artifact)。

采集器还从 [Awesome Research Skills](https://github.com/neverbiasu/awesome-research-skills)、[Awesome Academic Research Skills](https://github.com/Jason-Mar1/awesome-academic-research-skills)、[Awesome Academic Skills](https://github.com/O0000-code/awesome-academic-skills)、[Awesome Paper Research Skills](https://github.com/fengmo11/awesome-paper-research-skills) 和 [Awesome Scientific Skills](https://github.com/InternScience/Awesome-Scientific-Skills) 的公开 README 提取候选地址。收录前会复核仓库公开性、提交版本和技能文件路径。

[Write 推荐列表](frontend/src/plugins/write/skill-sources.ts)和 [Skills 初始目录](backend/src/skills/index.py)涉及以下来源。用户预览并确认安装后，再按论文项目或助手启用技能。每个仓库的许可和使用条件见其上游说明。

- 文献调研、研究流程与审稿用 [Academic Research](https://github.com/Imbad0202/academic-research-skills)、[K-Dense Scientific Agent Skills](https://github.com/K-Dense-AI/scientific-agent-skills) 和 [Orchestra Research AI Research Skills](https://github.com/Orchestra-Research/AI-Research-SKILLs)。
- 论文起草与排版用 [IEEE LaTeX Writer](https://github.com/Listen-Sun/ieee-latex-writer) 和 [LaTeX Paper Writer](https://github.com/xu0106/latex-paper-writer-skill)。
- 科研绘图用 [TikZ Scientific Figures](https://github.com/PM-Shawn/tikz-scientific-figures)，文档协作和数据处理用 [Anthropic Skills](https://github.com/anthropics/skills)。

</details>

<a id="notediscovery-许可声明"></a>

### NoteDiscovery 与 Markdown 技能的许可声明

YY 引入的 [NoteDiscovery 源码](https://github.com/gamosoft/NoteDiscovery/tree/b54541fe11e31a23f5b39527c96fd122dc607bf5) 版权归 Gamosoft。小记的 NoteDiscovery-markdown 参考 Steph Ango 的 [obsidian-markdown](https://github.com/obsidianmd/obsidian-skills/blob/main/plugins/obsidian/skills/obsidian-markdown/SKILL.md)，按 YY 的笔记格式和 NoteDiscovery 实际支持的语法改写。[上游技能许可](https://github.com/obsidianmd/obsidian-skills/blob/main/LICENSE)与 NoteDiscovery 均为 MIT。分发相关源码或其实质性部分时，请保留对应版权和以下许可声明。YY 的其他模块及各第三方依赖保留各自的许可安排。

<details>
<summary>MIT 许可全文</summary>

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

</details>
