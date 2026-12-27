# Read · 文献库

[快速开始](../../../README.md) · [界面源码](../../../frontend/src/plugins/read/) · [记笔记](#选段笔记) · [小释](#问一问小释) · [翻译](#划词翻译) · [接口](#read-接口) · [后台管理](../../README.md#管理插件和后台) · [排查日志](../../LOGGING.md)

点击左栏 **Read** 即可整理和阅读本地 PDF，无需 Orca 或翻译账号。Windows 便携包和源码双击入口均会准备所需环境。工作台统一使用 [127.0.0.1:5173](http://127.0.0.1:5173/)。更新 Read 的 Python 代码后，可在插件管理中单独重启 Read。

入门引导的第一步会切换到文献库。点「下一步」自动打开示例论文，可以练习选段、翻译、问答、高亮和记笔记。示例使用预设译文和问答，练习标注只在当前示例中保留。

退出引导时关闭示例，回到原先的论文和阅读位置。若主动切换到其他论文，则保留当前选择。可从「设置 → 入门指南」继续练习。

## 导入、阅读与高亮

- 新建文件夹后上传或拖入 PDF。单篇最多 100 MiB。单击查看详情，双击、右键或按 Enter 打开。删除后可从回收站恢复。
- 文献库固定在第一个标签，点击「＋」选择其他文献。阅读时可查找、缩放、查看目录和添加书签。
- **复制与高亮**　选中 PDF 文字并停留 250 毫秒，点击「复制」或「高亮」。高亮旁的下拉箭头可选黄、绿、蓝、粉、紫、橙六色，下一次高亮沿用最近选择。点击已有高亮可换色或取消。标注保存在本机文献库，原 PDF 不变。扫描件需要已有文字层。
- **高亮管理**　点书签旁的荧光笔，或打开「目录 → 高亮」。可按颜色筛选、搜索原文、复制或移除标注。点击色点旁的页码可换色，点击摘录跳到所在位置。取消高亮会保留对应问答。

## 补全论文信息

文献库右下角的「小记自动补全」默认关闭。首次开启会检查 Note，可直接进入「创建小记」或「小记自动化」。先确认 Note 已启用「Read 新论文摘要」，再回 Read 确认开启。小记会把论文内容发给模型，可能计费。

开关面向整个文献库，保存到当前库的 SQLite，并绑定本次确认的小记。开启前会分别显示待整理和只缺引用的篇数。小记先处理新导入的 PDF，再逐篇整理遗漏的历史论文，给已有摘要但缺少引用的论文单独补引用。会跳过回收站、不可安全读取的文件、已排队、处理中、待核对和已经齐全的记录。关闭后不再追加历史任务，已提交的任务和新论文订阅不受影响。更换小记后需要重新确认。

通过 `GET /api/read/auto-summary` 查看状态，`POST` 提交 `{"enabled":true,"confirm":true,"includeCitations":true}` 开启，提交 `{"enabled":false,"confirm":true}` 关闭。若之前只授权自动整理未处理的论文，开关会提示「仅摘要」，接口返回 `needsCitationConsent: true`。点击「同时补充引用」确认后才会再次调用模型补引用。

导入时，Read 从本地 PDF 首页的文字层提取原摘要、年份和期刊或会议名。首次在文献详情查看未解析的旧论文时也会尝试。已有信息保持不变。扫描件、跨页摘要、预印本或来源有歧义时，部分字段可能留空。

单篇用右侧详情或更多菜单的「补全论文信息」。工具栏「批量补全」可选一篇或多篇，默认全选，可取消全选后逐篇勾选。浏览文件夹时包含子目录，搜索或筛选后按当前结果处理，不含回收站。摘要和引用齐全的论文保留单篇入口，批量列表显示「已齐全」和引用条数。即使选中也会跳过，不重复解析、查评级或调用模型。点「停止后续」会等待当前操作结束，已提交的小记任务仍会执行。

- **本机解析**　`POST /api/read/items/{id}/complete` 只读本机 PDF，将缺失字段写入 Read。无需 easyScholar 密钥、Orca 或 Note。
- **查询评级**　勾选框沿用 easyScholar 自动查询偏好。查询时优先使用已保存的发表来源，缺少 DOI 也可以按识别到的会议名查询。未命中时请在详情中核对来源。
- **请小记整理论文**　批量默认勾选，单篇默认不勾选。需开启 Note 的「小记自动化 → Read 新论文摘要」，无需开启 Read 的「小记自动补全」。检查小记就绪后，核对篇数和费用提示，点「开始补全」才会提交。小记不可用时可按提示处理后点「重新检测小记」，也可取消勾选，仅执行本机解析及已选的评级查询。结果分别显示已提交、跳过和需核对的篇数。
- **整理结果**　每篇新论文生成一份摘要和一份[引用汇总](../note/README.md#论文与可引用证据)，直接保存为 `论文/<论文名> · <Read ID 前12位>.md` 和 `引用/<同名>.md`。优先使用 Read 题名，缺失时使用去掉扩展名的 PDF 文件名。在摘要中点击「查看全部引用」可查看英文原文、PDF 页序、中文解读与适用范围。Read 只补全空缺信息，已有原摘要时单独显示小记的中文摘要。
- **原文核对**　小记提交引用后，YY 通过内部接口 `POST /_yy/papers/{library_id}/{seq}/verify-quotes` 将英文引文及页序交给 Read 本地核对。Read 只读取对应事件的 PDF，处理排版空白、连字和换行断词，不接收外部文件路径。无法在指定页找到原句时不回填引用数量，已完成的旧笔记保持原样。
- **为已整理的论文补充引用**　若此前只生成了摘要，开启「小记自动补全」即可补引用，也可在「补全论文信息」中勾选「请小记整理论文」单独处理。小记沿用原笔记文件名，在「引用」目录新建一份汇总。通过原笔记的反向链接查看，原文摘要、小记摘要和原有书目信息均保留。
- **任务进度**　`noteState` 的 `waiting`、`running`、`blocked`、`done` 分别表示等待、分析中、需核对、已完成。重复提交不会新建相同任务。若未找到可靠证据或缺少原笔记，请到 Note 的「小记自动化」核对任务。
- **删除笔记**　Note 与 Read 同时运行时，通过内部接口 `/_yy/papers/links` 同步已完成论文的文件状态。列表与详情的 `noteMissing` 可为 `summary`、`citations` 或 `both`。缺失时隐藏对应的小记摘要或引用数，保留 PDF 原摘要与之前的核对记录。恢复文件后可复用。手动补全须确认，单独补摘要带 `summaryOnly: true`，单独补引用带 `includeCitations: true`。已删除的笔记不会进入自动补全。
- **删除论文**　移入回收站不删除 Note 中的文件。再次导入已整理过的同名 PDF 时，先对回收站原件逐字节核对。匹配后只恢复这一篇到当前目录，保留原 ID、笔记、阅读标注与缺失状态，不创建新任务。内容不同的版本会获得独立 ID。

## 期刊评级

1. 打开「设置 → Read → 文献库 → easyScholar · 期刊评级」，点击[申请 API Key](https://www.easyscholar.cc/console/user/open)。登录后复制开放接口的 SecretKey，粘贴到密钥框。「测试连接」只查询 Nature，需点击「保存」才能保留配置。
2. 在文献库单击一篇 PDF，在右侧「期刊评级」点击「查询评级」。留空会在本机检查 PDF 元数据和首页，再用 DOI 向 Crossref 查询发表来源。也可填写 DOI，或直接输入期刊、会议名称跳过 Crossref。无法确认来源时请手动填写。点铅笔更正，清空后提交会重新识别 PDF。
3. 默认手动查询。启用「自动查询期刊评级」后，导入论文或查看文献详情时按需请求，不批量回扫整个文献库。评级查询向 easyScholar 发送密钥和刊名或会议名，识别来源仅向 Crossref 发送 DOI。两者均不接收 PDF。外部请求受账号权限和额度限制。
4. 在「文献列表标签」选择要显示的指标。默认勾选 IF、JCR 分区、中科院分区（升级版）和 CCF，高校与自定义评级默认关闭。设置默认列出[开放接口附录 1](https://www.easyscholar.cc/console/user/open)列出的 19 所高校和 26 个期刊、会议指标，同时保留已勾选的扩展项。搜索只匹配可选指标的名称、简称和字段名。
5. 预览使用文献库中最近查到评级的文献，没有数据时仅演示标签名称。更改显示选项不会发起新的评级请求。点击「保存」应用选择，全部取消勾选可隐藏列表标签。「恢复默认」后也需保存。已配置时，密钥、自动查询和缓存操作在「管理密钥」中。
6. 列表和网格按勾选顺序显示当前文献有值的前三项，悬停在 `+N` 上查看其余已选项。详情保留所有已解析指标，自定义评级单独标明。可按来源、DOI 和指标搜索，按分区筛选或按 IF 降序排列。日期表示查询时间，不能用来推断分区年份。

**更多指标**　可打开 [easyScholar 数据集市场](https://www.easyscholar.cc/console/rank/market)浏览目录。保存密钥后，点击「同步指标」会查询一次 Nature，消耗一次接口额度，并展示当前账号历次查询中已识别的扩展项。接口可能遗漏名称为空或未返回的目录，更多高校和自定义数据集将在后续版本中陆续支持。同步保留当前勾选，不刷新文献评级。勾选后点击「保存」，下次打开仍可管理这些选项。要更新已缓存文献的评级，请在文献详情中刷新。

密钥和偏好保存在 Read 数据目录的 `easyscholar.dat`。Windows 使用当前用户的 DPAPI，其他平台使用仅当前用户可读写的本地文件。设置接口不回传密钥。SQLite 的 `paper_publications` 按论文保存 DOI 和发表来源，`publication_ratings` 按规范化刊名或会议名共用结果。有评级时缓存 30 天，空结果缓存 1 天。手动刷新跳过缓存，失败时保留已有评级。

「清除缓存」保留密钥、查询偏好、已发现的指标名称和勾选状态。「清除配置」移除本机密钥和评级缓存，关闭自动查询并恢复默认指标。更换密钥或清除配置时也会清空旧账号的评级缓存和额外指标目录（`publication_metric_options`）。以上操作都保留 PDF、DOI 和发表来源。若要使已发放的密钥失效，请在 easyScholar 账号侧处理。

## 选段笔记

在 PDF 中选中文字，点 **记笔记**。输入想法后点 **保存笔记**，也可以按 Ctrl+Enter。点页边的笔记图标可展开、编辑或收起。打开目录中的「笔记」可查看本篇列表、刷新或跳回原文。收起气泡会保留草稿，关闭或刷新 PDF 标签前请保存。

Note 初始化时会建立 `个人笔记/Read个人笔记/`。同篇论文的不同选段追加到同一份 Markdown，包含原文、页码、时间和手写内容。同一选段再次打开可编辑原笔记。手动整理文件时请保留文件名末尾的 12 位标识和文中的 YY 注释。若其他窗口修改了笔记，重新读取、核对内容后再保存。

在笔记气泡或「目录 → 笔记」列表点击垃圾桶，核对页码和内容后点 **确认删除**。Read 会移除页边标记，同时删除这份 Markdown 中对应的原文摘录、笔记及自动生成的小标题。最后一条删除后仍保留文件和论文标题。其他选段、标记外的手写段落、PDF、高亮和小释问答均不受影响。

编辑中的笔记先保存或取消编辑。未保存的新草稿可从列表单独删除，仅影响当前标签。若打开确认框后笔记已有变动，先点「重新读取」并核对最新内容。

首次打开论文可按需启动已启用的 Note。手动停止或禁用 Note 后，先在插件管理中恢复，再回到气泡点「重新读取」。此功能使用本机 Note 服务，不需要创建 Bot。 [了解 Note 的笔记目录](../note/README.md#科研笔记库)。

## 问一问小释

- **创建小释**　启动本机 Orca 后台，划词后点「创建小释」直接进入表单。名称固定为「小释」，身份已预填，可调整智能体、模型、推理强度和权限。点击「创建」查看授权说明，确认「连接并创建」后才会申请一次独立的 Orca 本机配对，权限包括运行命令。YY 仅用它创建小释并尝试立即撤销。可能替换未使用的链接，首次对话可能计费。也可用已连接浏览器和[表单助手](../../../extensions/xiaoshi-form/README.md)选择「使用原生表单」。检测到唯一可用的小释后返回原选段。
- **问一问小释**　点击入口输入问题，Enter 发送，Shift+Enter 换行。每篇论文复用相应的小释聊天，追问各占一页。点击回答上方的「重新生成」会再次发送本页问题和原选段，另加一页，保留之前的回答和输入框草稿。每次发送都可能产生模型费用。
- **重新获取已有回答**　问答失败后，先点此项。YY 只查这篇论文上一次尚未核实的回执，并核对原提问和完整回答。不会另开聊天或重发。选段、问题或上下文已变更，或无法确认原回答时，会保留失败提示。「重试」会重新提问，可能产生费用。
- **重置当前论文会话**　若原聊天已被删除或无法核实，可在失败提示下选择重置并确认。YY 仅解除当前论文与当前小释的会话关联，下次发送才会新建。保留 Orca 聊天、论文标注、已保存的问答和草稿，不影响小译及其他论文。重置后无法再从这里取回原会话未确认的回答。
- **论文上下文**　提问时，小释会收到选段、问题、页码、题名、文件名和本机文献库里的 PDF 路径。小释可按 Orca 现有权限使用只读工具查阅该 PDF，相关信息可能进入模型服务和 Orca 记录。小译不接收论文路径。
- **放大阅读**　小释开始回答后，点「收起」左侧的「放大」，即可在页面中央阅读、翻页和追问。点击弹窗外侧、按 Esc 或点「还原」回到原气泡，保留当前问答和追问草稿。点「收起」会直接折叠为论文旁的问答标记。
- **调整气泡**　拖动四边或四角调整大小。收起后再打开会保留当前论文标签内的大小，双击边缘可恢复默认。点右上角的垃圾桶图标展开删除菜单，可选本条或本组全部，确认后删除本地记录。保留高亮和 Orca 聊天。
- **收起与重开**　点右上角「−」收起，点页边数字重开。识别出双栏时，左栏的问答标记靠左，右栏靠右。单栏、跨栏标题和无法确定分栏时默认靠右。
- **实时问答**　点击「问一问小释」会优先复用已有连接。首次使用会直接显示连接确认，也可选普通模式。查看历史不会申请授权。授权与小译独立，本机 Orca 运行时配对权限包括运行命令，YY 只用这条连接订阅小释的回答。停止回答时，若无法核实当前轮次，Orca 可能继续处理，请在聊天中核对。

**小释设置**　从左下角「设置 → Read → Orca 助手」打开「Orca · 小释」。未创建时点「创建小释」，已有 Bot 时可查看当前 Agent、模型和论文信息的发送范围。模型、推理强度和权限在 Orca 调整。回到 Read 后可在设置中或点击气泡标题旁的刷新图标重新检测。

如需用小释查询已有笔记，参见[让助手查笔记](../note/README.md#让助手查笔记)。

## 划词翻译

- 启用 Read 后，打开 YY 就会在后台准备翻译引擎和模型列表。打开多篇论文时共用这份列表。新标签会沿用此浏览器上次手选的服务和模型。预加载不会发送论文或消耗翻译额度。
- 在论文右侧选择翻译服务，点 **去配置**，或打开左下角 **设置 → Read**。展开服务后，先点击官方申请或下载链接，再填入密钥、地址或模型等必要信息。可用示例测试连接，保存后立即生效。
- 翻译引擎有 LibreTranslate、DeepL、Google、微软、百度、腾讯、有道和火山。大语言模型有 Ollama、OpenAI 兼容、Claude 和 Orca。未配置的服务也会列出。发送选段到外部服务前要在当前论文标签内确认。测试和翻译均可能收费。
- 在 **设置 → Read → 对应服务 → 代理方式** 选择「直连」或「跟随系统代理」。百度、腾讯、有道、火山默认直连，其他外部 HTTP 服务默认跟随系统代理。本机地址始终直连。更改后可先测试再保存，无需重填已保存的密钥。Orca 的网络由本机 Agent 管理。

### 小译

- **Orca · 小译**　启动本机 Orca 后台，Read 自动使用本机「小译」Bot 的智能体和模型。尚未创建该 Bot 时，YY 内置小译使用 Orca 的默认智能体和模型。
- **更换翻译模型**　在 Orca 左侧右键「小译」→「Bot 设置…」→「智能体」选择支持 Low 的模型，权限选「请求批准」。回到「设置 → Read → Orca · 小译」点「重新检测」。内置和原生小译的 YY 翻译会话均固定为 Low，无法确认时暂停发送。翻译目标变化后会保留选段，等你重新确认再发送。
- **创建原生小译**　在论文右侧选择「大语言模型 → Orca · 小译」。当前使用内置小译时，点击「创建 Bot」。YY 表单只列出支持 Low 和「请求批准」的组合，两项均已锁定。核对模型和身份后点「创建」，同意临时授权后点「连接并创建」。首次对话可能计费。检测成功自动返回原论文，切换到新 Bot 前的发送授权随之失效。取消创建可以继续用内置小译。
- **一篇论文一个聊天**　同一篇文献使用同一小译、Agent 和模型时，重开、改名、切换翻译方向或重启 YY 都会沿用原支线。新标签仍需单独确认发送。切换 Bot、Agent 或模型时隔离对话，切回后可继续原聊天。小译每轮只收到翻译要求和原文。旧版没有保存对应关系，升级后首次翻译会建立关联，已有支线保持原样。
- 第一次使用内置小译翻译时，YY 在 `%LOCALAPPDATA%\YY-Research\小译` 创建专用 Orca 文件夹工作区。请勿在该文件夹放入其他资料。Orca 保留聊天记录。发现重名或对话被改动时暂停发送。

### 实时连接与模型上下文

- **实时连接**　使用小译时，点击「划词翻译」标题旁的插头。小释的插头在问答气泡的重新检测按钮旁。「设置 → Read → Orca 助手」也能分别控制两条连接。灰色插头表示普通模式，点击并确认后可逐步显示内容。蓝色闪电插头表示已连接，点击即可断开该 Bot 在所有论文中的实时连接。选普通模式或主动断开后，当前浏览器标签内不再主动提示连接，仍可手动连接。
- **小译实时译文**　选择「Orca · 小译」或首次翻译时不弹出模式选择。已有实时连接会自动复用，否则使用普通模式。首次发送选段时在翻译栏点「允许并翻译」。需要实时译文时，主动点击插头并确认连接。每轮发送前仍核对 Low 档位。
- **授权范围**　实时译文需要独立的 Orca 本机运行时配对，权限包括运行本机命令。YY 仅用这条加密连接检查服务与订阅小译，可能替换尚未使用的配对链接。凭据只保留在进程内存中。切回普通模式会撤销对应连接。退出 YY 时会尝试撤销，若强制退出或 Orca 提前关闭，可到 Orca 的「共享此电脑」检查并撤销。重启 YY 后需重新确认。如不希望额外授权，可继续用普通模式。
- **其他流式服务**　OpenAI 兼容、Claude、Ollama 支持流式翻译。短回复、只提供最终结果的服务和普通翻译引擎可能一次显示全文。思考字段和思考标签不会进入译文，完整翻译成功后才可复制。
- **论文上下文**　同一标签内使用 Ollama、OpenAI 兼容或 Claude 翻译时，会附上同一服务、模型及语向最近至多 4 轮成功的选段和译文，历史总计上限 12,000 字符。历史仅在 Read 内存中暂存，关闭论文时释放，闲置 30 分钟后失效。不会自动上传整篇 PDF。普通翻译引擎仍然只接收本次选段。

## 数据与备份

Windows 默认数据目录为 `%LOCALAPPDATA%\YY-Research\Read`。关闭 YY 后一起备份 `library.sqlite3` 和 `files/`。翻译设置保存在 `translation-settings/`，期刊评级配置保存在 `easyscholar.dat`，Windows 使用当前用户的系统加密。旧版 `translation.env` 仍然有效，清除界面配置后会恢复对应的旧设置。请单独保管这些配置，换电脑时重新填写密钥。退出 YY 会停止本次启动的 Read 后端。

## Read 接口

在根目录运行 `npm.cmd run setup:read` 准备虚拟环境。[本机代理](../read-proxy.mjs) 在第一次请求时启动 [Python 服务](api.py)，生成一次性的进程令牌，仅在回环接口之间使用。关闭 YY 后子进程退出。Windows 发布包使用 `app/runtime/yy-read/yy-read.exe`。源码模式缺少 Python 时返回 503，不阻止其他模块使用。

浏览器只访问当前 YY 来源。POST 和 PATCH 需要同源 Origin 和 `X-YY-Action: 1`。错误返回 `{detail}`。用户配置的供应商密钥不返回给浏览器。数据位置与翻译接入见[数据与备份](#数据与备份)和[划词翻译](#划词翻译)。

| 路由 | 用途 |
| --- | --- |
| `GET /api/read/items` | 取得当前索引，包括稳定 ID、目录关系、收藏、回收状态、最近阅读和书签。未删除的 PDF 包含 `noteState`、`citationCount`，可附带 `rating` 本地信息。读取索引不触发外部查询 |
| `GET /api/read/paper-subscription` | 检查是否已有可用的小记订阅者 |
| `POST /api/read/items/{id}/summarize` | 传 `{"confirm":true}` 提交论文整理任务。已完成但缺少引用的论文仅在明确传入 `{"confirm":true,"includeCitations":true}` 时重新排队补充引用。任务绑定当前小记，原任务序号失效 |
| `GET /api/read/items/{id}/metadata` | 返回书目信息、`abstract`、`noteAbstract`、`noteState` 和 `citationCount`。引用数按汇总文件内通过格式检查的独立论点计数，不设条数上限。`null` 表示尚无已核对结果 |
| `GET /api/read/easyscholar/settings` | 返回 `revision`、`configured`、`automatic`、`cacheCount`、`selectedMetrics`、`metricOptions`（内置及已选扩展项的键名、显示名、分类和可选别名）及可选的 `ratingPreview`。以下评级 POST 均需带当前 `revision`，版本过期时返回 409 |
| `POST /api/read/easyscholar/sync` | 只接收 `revision`，用已保存的密钥查询 Nature，合并目录后返回包含所有已识别扩展项的设置。切换账号时丢弃旧请求结果 |
| `POST /api/read/easyscholar/test` | 用可选的 `key` 或已保存密钥查询 Nature，不写入配置和缓存 |
| `POST /api/read/easyscholar/save` | 保存 `automatic`、可选的 `key` 和有序指标键列表 `selectedMetrics`。空数组隐藏所有列表标签，省略时使用默认四项。已配置时省略密钥可保留原值 |
| `POST /api/read/easyscholar/clear-cache`、`POST /api/read/easyscholar/clear` | 分别清除缓存、清除配置和缓存 |
| `POST /api/read/items/{id}/rating` | 手动传 `publication` 或 `doi`，省略时优先复用已存来源。`refresh: true` 强制刷新。`automatic: true` 要求已开启自动查询且不可指定其他选项 |
| `POST /api/read/folders` | 以 `{name,parentId}` 创建文件夹，根目录的 parentId 使用 null |
| `POST /api/read/files?parentId=…` | multipart 的 file 字段存一份 PDF，根目录省略参数 |
| `PATCH /api/read/items/{id}` | 可改 name、parentId、favorite、bookmarks 或设置 recent 为 true。删除和恢复单独传 deleted |
| `GET /api/read/items/{id}/pdf` | 返回 PDF，支持 Range |
| `GET /api/read/items/{id}/annotations` | 查询当前文献的高亮和已完成问答，按选段分组 |
| `POST /api/read/items/{id}/annotations/highlight` | 传 `{anchor,highlighted,color?}`，可选 yellow、green、blue、pink、purple、orange。省略时沿用已有颜色，新标注默认黄色。返回更新后选段或 null，取消高亮保留问答 |
| `POST /api/read/items/{id}/annotations/ask` | 传 `{anchor,question,revision,recover?}`，NDJSON 返回新增正文 `{delta}`、最终 `{group}` 或失败帧 `{detail,status}`。空增量为心跳。仅当 `recover: true` 时只核对已有回执，失败不重发 |
| `POST /api/read/items/{id}/annotations/reset-chat` | 传 `{revision,confirm:true}`，仅解除这篇论文的当前小释会话关联。处理问题期间返回 409。浏览器不能指定 Bot 或会话 ID |
| `POST /api/read/items/{id}/annotations/delete` | 传 `{id,answerId}` 删除一条，省略 answerId 删除这组选段的问答，保留高亮 |
| `GET /api/read/xiaoshi` | 后台检测小释，返回 state、hint、revision、agent、model、paperContext。paperContext 为 true 表示支持附带当前论文信息。显式刷新加 `?refresh=true` |
| `GET /api/read/xiaoshi/options` | 只读查询本机智能体、已发布的模型目录、推理档位、权限模式和临时配对清理状态 |
| `POST /api/read/xiaoshi/create` | 用户点「连接并创建」后，传 `{confirm:true,purpose,agent?,model?,effort?,permissionMode?}`。只创建本机「小释」。返回 state、pendingDisconnect |
| `POST /api/read/xiaoshi/create/disconnect` | 传 `{confirm:true}` 重试撤销此次创建留下的配对，不能指定目标设备 |
| `GET /api/read/xiaoshi/live` | 仅读取小释独立的实时配对状态 |
| `POST /api/read/xiaoshi/live` | 用户确认后传 `{connect:true}`，断开传 `{connect:false}`。不共用小译配对 |
| `GET /api/read/providers` | 12 项服务的类别、配置状态、外发标记、模型和配置版本 revision |
| `GET /api/read/providers?cached=true` | 快速读取本机配置和已有小译状态，无需等待 Orca 检测。小译的 `needsProbe` 提示前端是否需要在后台更新 |
| `GET /api/read/settings` | 表单默认值、配置来源、hasKey、proxyMode 和 defaultProxyMode，不含密钥。设置面板先展示分组和服务，再用 `?cached=true` 获取本机表单。小译返回 `needsProbe=true` 时单独等待检测结果，不阻塞其他配置，也不覆盖正在输入的内容 |
| `POST /api/read/providers/{id}/discover` | 检测支持此操作的服务的可用模型。小译通过重新检测同步 Orca 配置 |
| `POST /api/read/providers/{id}/test` | 用固定英文样例测试，可能计费，不保存 |
| `POST /api/read/providers/{id}/save` | 校验并保存。按需传 url、appId、key、region、agent、models 数组、proxyMode 和 revision。省略 key 保留旧密钥，更换地址或腾讯接入方式须重新输入 |
| `POST /api/read/providers/{id}/clear` | 传 revision，清除选定服务的本机覆盖项，恢复启动时的默认配置 |
| `POST /api/read/translate` | 传 provider、revision、model、source、target 和 text，LLM 另传成对的 paperId 与 contextId。响应 `{text}`。最长 5000 个字符，通常 35 秒超时，Orca 为 65 秒 |
| `POST /api/read/translate?stream=true` | 同样的请求体。LLM 返回 NDJSON，每行 `{delta}` 为新增译文，最终 `{text}` 为核对后的完整译文，`{detail,status}` 表示出错。普通引擎仍返回 JSON |
| `POST /api/read/translation-context/close` | 传 paperId 和 contextId，释放 HTTP 模型的标签历史。幂等，保留论文关联的 Orca 聊天 |
| `GET /api/read/xiaoyi/options` | 获取可创建小译的智能体、模型和待撤销状态。只读，不配对 |
| `POST /api/read/xiaoyi/create` | 用户确认后传 `{confirm:true,purpose,agent,model}`。只创建本机小译，`effort` 固定为 `low`，`permissionMode` 固定为 `ask` |
| `POST /api/read/xiaoyi/create/disconnect` | 传 `{confirm:true}`，重试撤销小译创建时的临时配对 |
| `GET /api/read/orca/live` | 查询 Read 进程中的小译实时配对状态。仅返回 `connected` 与可选的 `pendingDisconnect`，不发起配对 |
| `POST /api/read/orca/live` | 仅接受 `{"connect":true}` 或 `{"connect":false}`。由用户确认连接或主动断开，不能传入目标地址、设备、会话或密钥 |

### 选段笔记、高亮和问答

Read 通过 YY 同源接口 `GET /api/note/read-notes/{paperId}` 请求单篇笔记的 `{items,path}`。同址 POST 使用 JSON 和 `X-YY-Action: 1`，携带选段 `id`、`page`、`rects`、`quote`、`text`、`title` 和 `filename`。编辑时带上最近读到的 `previousText`，冲突返回 409。论文和选段 ID 都为 32 位小写十六进制。该接口允许 Note 从闲置状态按需启动，手动停服后返回 503。

同址 DELETE 使用与 POST 相同的请求头，请求体为上次读取或保存成功的单条完整记录 `id / page / rects / quote / text / createdAt`。服务端核对该记录后只移除匹配块并返回 `{deleted:true,id}`。已修改、已删除或标记不完整时返回 409。客户端收到成功响应后再移除显示。

[Note 代理](../note/service.mjs)只转发上述三个操作。科研笔记插件在库内校验路径和文件，按论文生成 Markdown，保存或删除后更新索引和日志。相关实现见 [read_notes.py](../note/backend/read_notes.py)。Read 与 Note 不互相导入。

[选段记录](annotations.py)使用 `library.sqlite3` 的 `paper_annotations` 和 `paper_answers`。anchor 包含 32 位十六进制 id、原文 text 和 rects，每个矩形按 1 起始页码 page 及页内比例 x、y、w、h 定位。正文最多 20,000 字符，问题最多 5,000 字符。仅成功答完才保存本地问答。回收站保留记录。删除 YY 问答不修改 Orca。

[小释](orca_translate.py)只用唯一匹配的本机原生 Bot，按论文和目标隔离聊天，保留 Orca 设置。仅主动提问、追问或重答时，服务用文献 ID 读取最新文件名、PDF 题名、总页数和文献库副本的真实路径，附上选段页码、原文与问题。客户端不能指定文件路径。发送前复核文献仍有效且路径未被重定向。小释可按现有权限查阅该 PDF，实际调用取决于智能体和工具。实时通道与小译分别授权、撤销。停止时仅对核验过的轮次尝试取消，其余情况保留回执供下次核对，避免误停其他操作。

### 翻译设置与上下文

[配置与存储](provider_config.py)按服务单独写入当前数据目录的 `translation-settings/`。Windows 使用当前用户的 DPAPI，其他系统以 0600 文件权限存放。界面保存优先于进程环境变量及旧版 `translation.env`。请勿将配置目录打包或提交到仓库。

HTTP 服务可在 `discover`、`test` 和 `save` 中传 `proxyMode`。`direct` 禁用 HTTPX 的环境代理，`system` 跟随系统或进程代理。省略时保留当前偏好。旧配置自动使用服务默认值，百度、腾讯、有道、火山为 `direct`，其他服务为 `system`。本机回环地址始终直连。仅 `save` 落盘，翻译使用保存的设置。Orca 通过本机程序执行，不接收此参数。

[翻译调度](translation.py)按服务构造请求。paperId 必须对应可读文献，contextId 是每次打开论文时生成的随机标识，两者都是 32 位小写十六进制字符串。缺省时保持单次翻译。两项 ID 均不出本机。普通引擎与连接测试不携带历史。

[模型上下文](translation_context.py)按文献、标签、服务版本、模型与语向隔离，每组请求串行。最多 64 组，每组最多保留 4 轮、12,000 字符，闲置 30 分钟后不再复用。只记入完整成功的问答。Ollama、OpenAI 兼容和 Claude 的系统指令及每轮用户消息都说明语向与翻译限制，末行以 JSON 封装原文。

### Orca 助手与实时连接

[小译适配](orca_translate.py)核验本机 Orca 后台及签名。`GET /api/read/providers` 和 `GET /api/read/settings` 返回 `botMode`、`botHint` 和只读的 `agent` 与 `models[0]`。原生模式使用「小译」Bot 的智能体和模型，未指定模型时按该智能体在 Orca 的默认配置解析。`default` 表示交由运行时决定。没有本机小译时，内置模式沿用 Orca 默认配置。

`POST /api/read/providers/orca/save` 传 `{revision}` 或 `{}` 重新检测。传入 `agent` 或 `models` 会被拒绝。旧版 Read 的 Orca 偏好文件留在原处，不再读取。翻译请求中的 `model` 仅用于核对目标。发送前若检测到目标变化或聊天使用了与指定模型不一致的模型，Read 暂停发送。`test` 发送固定例文。测试可用 `YY_READ_ORCA_DISABLED=1` 禁止真实检测。

[小译与小释的直接表单](../../../frontend/src/shared/bot-creation.ts)仅在确认后请求独立的临时本机配对。服务重新检查同名 Bot、智能体及所选参数。专用连接发送一次固定的 `bots.create`，完成后尝试立即撤销。结果不明时先复查，不自动重发。与浏览器、实时翻译和实时问答的配对独立。

[原生创建窗口](../../../frontend/src/plugins/read/bot-setup.ts)仅用于用户主动选择的原生小释表单。跨窗口消息只用于可选的表单辅助，不作为创建凭据。由用户在 Orca 中确认。`POST /api/read/providers/orca/save` 传 `{}` 请求实时检测小译，不写配置。

[本机聊天适配](orca-bot.cjs)使用 Orca 的运行时客户端。仅在收到翻译或测试请求后建立聊天，优先使用本机唯一可用的「小译」Bot，否则使用内置小译的专用目录。`agent.send` 只发送一行中文翻译要求、空行及原文。连续选择同一段时用结构化会话回执验证本轮回复，聊天里不附加编号或身份说明。

Read 在 `library.sqlite3` 的 `paper_chats` 表中按文献 ID 和实际 Bot、Agent、模型的组合摘要关联聊天。表中另存会话 ID、上轮摘要及待确认回执 ID 和提示摘要，不保存原文、译文或配对凭据。标签、语言、临时配置版本和关闭操作不影响关联。重新划词时丢弃过期预览，已提交的请求继续核验，下一轮等待上轮结束。中断后先复查上次回执，无法核验时停止发送，不自动换支线。设置页例文不绑定论文。

原生小译要求明确选择「请求批准」(`ask`)。适配程序每次发送前读取当前会话的 `agentSession.options`，若未使用 Low，仅对明确支持 Low 的模型通过 `agentSession.setOption` 更新这份会话并确认结果，失败时不发送。不会写入全局配置或修改已有 Bot。

普通模式使用 `agent.read` 检查消息快照，可能只看到首字和最终回复。用户确认连接后，[实时通道](../orca/orca-live.cjs)通过本机运行时申请独立配对，仅接受 `ws://127.0.0.1:6768`。配对具有运行命令的权限，未申请桌面控制。YY 使用 Orca 安装包的加密、鉴权和响应解析模块检查运行时，每轮根据 `agent.send` 回执在专用连接上订阅 `agentSession.subscribe`，完成或中止时关闭该连接。普通模式、检测与测试不发起配对。退出前先由 Read 尝试撤销本次设备，再关闭受管 Orca。异常退出后请在 Orca 核查授权。

[实时正文处理](../orca/orca-live-text.cjs)核对会话、轮次、提交指纹和提示，按事件顺序处理快照、重置和增量。相同游标与版本可以带来新的 `textAppend`，偏移按未裁剪字符串的 UTF-16 长度计算。完成仍须通过 `agent.wait` 及 `agent.read` 校验。断流时只等待同一请求，不会重新发送。已核对 Orca 1.4.305 的内部协议，升级时请复测。

[流式响应处理](http_stream.py)读取 OpenAI 兼容和 Claude 的 SSE、Ollama 的 NDJSON 或兼容网关的普通 JSON。只读取正文字段，过滤跨分片的思考标签。只有成功完成后才写入论文上下文。中断不重发。模型端的 Low 档位与阅读器隐藏推理输出分别控制。

请求正文只经标准输入传入适配程序，不写入命令行。Orca 会保存聊天记录。取消后已发出的消息仍可能执行。YY 不自动配对、不审批工具请求、不重发超时消息。提示词约束不能替代 Orca 权限控制。
