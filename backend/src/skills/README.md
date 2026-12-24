# Skills · 科研技能广场

[快速开始](../../../README.md) · [界面源码](../../../frontend/src/plugins/skills/) · [启用技能](#为不同工具启用技能) · [接口](#skills-接口) · [后台管理](../../README.md#管理插件和后台) · [排查日志](../../LOGGING.md)

从左侧打开 [Skills](http://127.0.0.1:5173/index.html?plugin=skills)。浏览技能和管理下载无需创建 Bot。

## 查找、预览与下载

1. **发现**　首次打开使用内置的[公共技能索引](https://github.com/Ever-ww/Yuan_Ye_Research_Skills)。默认「科研优先」，按仓库名、主题和简介中的学术关键词排序，也可切换到 Star 或最近更新。普通搜索只查本机 SQLite，无需登录 GitHub 或调用模型。可输入「文献综述」「参考文献」「LaTeX 画图」等中英文关键词，结果按相关性排列，并显示匹配词。清空搜索框后恢复浏览时的排序。默认在 Skills 服务启动时和之后每小时检查一次更新。断网时保留本地目录。
2. **阅读与翻译**　每个 GitHub 仓库显示为一个技能包，输入包内技能名也能找到它。列表有外文简介时，点击「翻译本页简介」。打开技能包后，默认阅读仓库 README。「技能清单」支持中英文检索，例如用「参考文献」找到 citation 和 BibTeX 相关技能。展开单项可查看指令和配套文件。选段或全文翻译使用 Read 的引擎，确认后发送文本，可能产生费用。可切换原文、译文和对照，或在设置中清除缓存。
3. **下载与复用**　多技能包可点「下载全部」或「选择下载」，也可从清单单独下载。支持直接导入 GitHub 地址、单个 `SKILL.md` 或 ZIP。核对指令和风险后确认下载，跳过已有版本。更新保留旧版及原开关。下载不会运行脚本或自动启用，删除前先解除所有使用关系。
4. **小技找技能**　点击按钮展开聊天。按引导在 Orca 确认创建「小技」。可描述研究需求、附图或附文本，选择 Harness、模型和思考强度。GitHub 与联网搜索依赖所选智能体可用的工具和权限。点击插头启用实时反馈。YY 的对话列表保留到宿主退出，原生聊天记录由 Orca 保存。分支和回溯会携带近期文字另开支线。

**下载前审查**　在广场或 Write 的预览中选中一项，点「让小技审查」。默认只附上该技能说明、来源和文件清单等信息，配套文本自行勾选。确认发送后才会在 Orca 新建独立支线，模型可能计费并保留记录。说明最多 16,000 字，清单最多 60 个文件名，最多附 4 份文本，每份最多 3,000 字。关闭审查不会选中、下载或启用技能，已发给模型的内容无法撤回。

**开源不代表安全。** 恶意指令和脚本可能诱导 Agent 执行命令、修改文件或外发密钥及未公开论文。请核对来源、许可证、指令、依赖、脚本和授权。小技仅作辅助判断，可能遗漏风险。YY 要求只读文本，遇审批不自动批准，Orca 已授予的权限仍然有效。

## 使用条件与移除申请

在技能详情、下载或已安装预览里展开「使用条件」，可查看常见许可证摘要及上游来源。若 GitHub 返回 Other 或无明确标识，公共索引按固定提交核对仓库根目录的许可文件，缺失时查看 README、SKILL.md 和 package.json 的明确声明。条款冲突、自定义条款和证据缺失会提示核对。未识别、待核对及非商用等受限项目不在公共目录分发仓库或技能简介，点开后仍可按需阅读原仓库。

卡片展示仓库层面的许可。下载预览、安装和已缓存的技能按最近目录的许可文件及该技能声明核对，同层冲突会标记待核对。需要时可沿来源链接查看对应版本原文。旧版目录兼容导入，已有文件证据只在同一提交内复用。GitHub 返回的仓库许可仅供初步判断，尤其要核实子目录、模型、数据和图片的单独条款。

下载或导入子技能时，保留技能本身的文件，并把上级目录中常用命名的 LICENSE、LICENCE、COPYING、NOTICE、COPYRIGHT 和 AUTHORS 文本分别放入 `YY-LICENSES/root/` 与 `YY-LICENSES/level-N/`。上级声明参与大小、文件数、版本和内容校验。非标准路径的条款请到原仓库核对。已有版本不会被改写，更新时可重新预览安装。

权利人可通过「申请移除索引」或[公共目录反馈入口](https://github.com/Ever-ww/Yuan_Ye_Research_Skills/issues/new?title=Index%20removal)提供仓库地址和受影响条目。维护者核实后可将仓库加入排除清单。处理结果在目录再次发布和本机同步后生效，不会移除个人已有的安装或历史版本。

## 为不同工具启用技能

在「Skills → 已下载」展开技能包，按名称和版本查看使用方。新下载的版本默认全部关闭。关闭后 YY 不再为后续任务提供它，已有会话可能仍保留先前的内容。

要按 Bot 查看，请在 **设置** 中进入 Read（小译、小释）、Write（小编）、Note（小记）或 Skills（小技），展开对应的「Orca · 名称」卡片，查看「已启用技能」。点击「重新检测」可刷新。共享技能会检查本机副本，Orca 自有技能按可用的 Harness 区分。小编按论文项目列出，小记单独显示 Markdown 与每日总结技能。清单反映当前配置和加载状态，无法证明某轮对话实际调用过某个技能。

| 入口 | 作用范围 |
| --- | --- |
| 小译、小释、小记、小技 | 四个开关独立。小译仅参考术语和译法，说明合计最多 4,000 字。小释和小技按需查阅资料。小记的手动聊天可用，内置 Markdown 和日记技能仍沿用原规则。小技审查不会注入检索技能。 |
| 小编 · 项目 | 选择一篇论文并确认，使用 Write 的项目级选择。不同项目互不影响，切换版本请在项目中操作。 |
| Orca 或「设置 → Agent → 共享技能」 | 选择已在本机 Orca 打开的普通工作区和技能目录，核对路径后再启用。Codex 等使用 `.agents/skills`，Claude 使用 `.claude/skills`。保持原生发现和调用方式，可新开对话后尝试 `$技能名` 或 `/技能名`。 |

工作区技能可能被 Git 收录，也可能被同目录的其他客户端发现。YY 不写入用户全局技能目录，不覆盖同名原生技能。关闭时仅移除未被修改的 YY 副本。工作区离线仍可关闭，文件已变动时请备份移走该副本后再解除关联。

小技支持用 `/yy-note-read 查询内容` [只读检索笔记](../note/README.md#让助手查笔记)。下载前审查不接入此技能。

## GitHub 限流与搜索

**遇到 GitHub 限流**　可等提示的时间过后再试，或点击「设置 GitHub Token」进入「设置 → Skills」。通过[申请 GitHub Token](https://github.com/settings/personal-access-tokens/new)创建只读公开仓库的细粒度令牌，粘贴、测试连接并保存。令牌只供本机访问 GitHub API，Windows 通过当前用户的 DPAPI 保护。云端采集使用 GitHub Actions 的临时令牌，不需要个人密钥。已配置 Token 时仍可能限流。仓库权限错误与普通 ZIP 下载受限会单独提示。

**扩大搜索范围**　点击「搜索 GitHub」后才会把搜索词发给 GitHub。对于能识别的中文科研词，还会用相应的英文查询仓库名称、简介和 README。若提示还有候选，用相同关键词再次点击即可继续，进度只在本次 Skills 服务运行期间保留。也可以点击「补充采集」，按设置中的主题和关键词扩展本机目录。

**收录范围**　专门的科研技能库保留整包。应用和混合仓库按技能名称、目录和已有简介筛选。比如 Hermes Agent 的卡片只列出科研技能，点击「下载全部」只下载清单中的技能及配套文件。仓库 README 仍可能介绍整个应用。手动导入 GitHub 地址或 ZIP 可自行选择。更新目录不会删除已下载的技能。

## 公共索引与本机数据

**索引状态**　在「设置 → Skills → 公共技能索引」查看技能包数、包内技能总数、等待检查的仓库、技能简介覆盖率、目录更新时间和下次计划采集时间。点「立即同步」获取最新已发布目录。下次本机检查时间由本地服务计算，和云端采集分开。收录和简介统计按筛选后的公共目录计算，同一技能可能被多个仓库收录。

**更新来源**　独立仓库的 [GitHub Actions](https://github.com/Ever-ww/Yuan_Ye_Research_Skills/actions/workflows/sync.yml) 每小时第 17 分钟计划运行，实际时间可能延迟。轮换 35 组查询与开源导航，每轮最多运行 30 分钟。普通和搜索请求分别预留 10% 的额度。常规请求约 60% 发现新仓库、25% 补全技能信息、15% 检查旧仓库，空余请求可以调剂。每轮仓库数随额度和处理成本变化。普通用户无需自行部署或填写 Token 即可同步。

升级 YY 后，若内置目录较新，Skills 启动时会离线更新同一来源的旧目录，保留自定义索引源和较新的本机数据。设置可改公共索引仓库、关闭自动检查，也可开启独立的本机定时补充采集。后者默认关闭，使用本机额度，错过后在当天启动 Skills 时补一次。仅同步公开元数据，技能正文和配套文件按需读取。目录收录不代表安全或质量认证。

默认数据目录为 `%LOCALAPPDATA%\YY-Research\Skills`。可在启动前用 `YY_SKILLS_DATA` 指定数据目录或用 `YY_SHARED_SKILLS_DATA` 单独指定共享技能库，变更路径不会自动搬迁文件。下载不会自动启用技能或执行脚本。静态检查只能提示常见风险，启用前请核对来源、许可证、实际指令和工具权限。

采集按批次进行。GitHub 的可见范围、搜索索引和限流会影响收录结果。可通过地址直接预览未收录的仓库。采集接口参考 GitHub 的[仓库搜索](https://docs.github.com/en/rest/search/search)、[时间范围语法](https://docs.github.com/en/search-github/getting-started-with-searching-on-github/understanding-the-search-syntax#query-for-dates)、[文件树](https://docs.github.com/en/rest/git/trees)与[请求限额](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)。

## Skills 接口

[Skills 代理](../skills-proxy.mjs) 在 YY 内转发同源请求。独立的 [Python 进程](api.py) 在 `127.0.0.1:6773` 验证进程令牌。源码版用 `npm.cmd run setup:skills` 准备环境，打包入口使用 `--skills`。浏览器统一访问 5173。

| 路由前缀 | 职责 |
| --- | --- |
| `/api/skills/catalog` | 本地搜索和分页、按 ID 加载版本固定的 README、技能说明及文件。SQLite 数据存入 `catalog.sqlite3` |
| `/api/skills/catalog/{id}?preview=readme`、`?preview=skill` | 分别请求仓库说明或所选的 SKILL.md。共享目录无文件树时使用 [GitHub Contents API](https://docs.github.com/en/rest/repos/contents)，按提交、路径和 Git 文件摘要缓存正文 |
| `/api/skills/catalog/{id}/files?commit=…`、`/file?path=…&commit=…` | 用户选择查看配套文件后获取清单和内容，校验所属技能与提交版本 |
| `/api/skills/sync` | GET 查询状态。POST 传 `{"shared":true}` 更新公共索引，传 `{}` 按本机主题补充采集，传 `query` 或 `repos` 检索新关键词或指定公开仓库。通过 `/sync/cancel` 取消 |
| `/api/skills/settings`、`/test`、`/cache/clear` | 读取和修改配置、测试 GitHub、清理文档缓存。Windows 通过当前用户的 DPAPI 保护 Token，只给官方 API 请求添加凭据 |
| `/api/skills/library` | 预览 GitHub 与上传来源、查看文件、按已预览版本确认下载、检查更新、按版本显示使用方和删除保护 |
| `/api/skills/library/binding` | POST 传 `consumer`、`name`、`version`、`enabled`。小记、小译、小释、小技分别使用 note、translate、explain、finder。按 `bindings` 中的标识显示开关状态。 |
| `/api/skills/library/orca` | GET 列出已核实的本机工作区和离线关联。POST 只收目标 ID、技能名、版本及开关，开启时重新核实。论文项目使用 Write 的项目接口 |
| `/api/skills/agent/review` | 确认后在新的小技支线审查当前技能及用户勾选的少量文本。拒收带工具的回复，不复用聊天历史或手动检索技能，不自动批准、重发或安装 |
| `/api/skills/agent` | YY 宿主的[小技适配](../orca/skills-agent.mjs)，复用 Orca 支线、审批和工具。模型回复中的仓库仅列为候选，下载由用户另行操作 |

### 目录同步与缓存

[公共目录](snapshot.py)首次载入 [bundled](bundled/) 的数据，默认仓库来自 `source.txt`，可用 `YY_SKILLS_CATALOG_REPO` 覆盖默认值。用户设置的 `catalogRepo` 优先。开启 `catalogAuto` 后，服务启动时检查一次，之后每小时检查一次，限流期间按可重试时间推迟。客户端检查 main 分支的 `data/manifest.json`，仅当内容变化且版本有效时下载 `data/catalog.json.gz`。校验压缩长度、SHA-256、解压大小、路径、时间和条目数量，在一次 SQLite 事务内替换。摘要只能校验数据一致性，请只使用可信的索引仓库。列表搜索不请求 GitHub。首次预览按指定提交请求公开文件，使用个人 Token 时先核对仓库可见性。校验文件名、大小、内容摘要和 UTF-8 编码后缓存正文。

未缓存完整文件树时，成员配套文件按 [GitHub Git Trees API](https://docs.github.com/en/rest/git/trees) 逐层定位到技能目录，只递归读取该目录。先按最近的 `SKILL.md` 划分文件归属，再将该成员的清单单独缓存。仓库根目录技能、目录超过八层的技能和下载预检沿用全仓校验。清除文档缓存同时清除按需读取的配套文件清单。

清单仍兼容 schema 1。可选的 `packages`、`described` 与目录内容复核，`pending` 来源于采集队列。`checkedAt`、`nextRunAt`、`runStatus` 可在目录内容未变时独立前进。设置接口中的 `catalogNextCheck` 是本机下次检查时间。缺少采集状态的旧清单仍可载入，未知数据留空。补全名称和简介时沿用本机分类函数，保留已读取的配套文件和更完整的本地信息。

GitHub REST 限流通过 HTTP 429 的 `retryAt`、`tokenRequired` 和 `Retry-After` 返回。后台任务通过 `nextRetry` 和 `tokenRequired` 通知前端。匿名 REST 调用受限时可直达 Token 设置。补充采集保留原有开关 `autoSync` 和本机时间 `syncTime`。

### 技能库与工作区

[路径规则](../skill-paths.mjs)统一提供数据位置。预览会话短期驻留内存，确认安装时重新校验版本与文件内容。GitHub 文件树固定到提交，较小仓库优先读取该提交的 ZIP，按清单校验后仅保存选中技能。共享库会核对旧版 Write 项目引用，小记只在手动聊天时使用已启用且通过校验的技能。Read 的翻译请求仍通过 `/api/read`，译文缓存位于当前浏览器。

[共享技能](../shared-skills.mjs)按 Bot 和版本核验 SQLite 记录及文件摘要。小译仅使用技能说明节选，小释和小技按需读取，Orca 保留工具权限管理。小技审查的静态提示无法代替权限隔离。已授予的权限仍然生效。共享目录由 YY 注入，各插件通过公开 HTTP 接口或共享基础设施交互。

[Orca 适配](library_orca.py)通过[工作区发现](../orca/skill-projects.mjs)获取可用项目，排除远程、隐藏、Bot 专属、Write 和库目录。启用仅在所选目录创建原生技能副本。关闭核对全部文件，保留同名原生技能和本机修改。原生工作区作用域由同目录客户端共享。
