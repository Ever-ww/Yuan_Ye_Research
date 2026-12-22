import type { TourGuide } from '../../shared/tour'

const bot = 'skills-assistant'
const library = 'skills-downloaded'
const imports = ['skills-import', 'skills-local-import', library]
const details = ['skills-docs', 'skills-package', 'skills-search']

const chatCoversBoard = (panel: HTMLElement) => !!panel.querySelector('[data-guide="skills-board"][hidden]')
const inDetails = (panel: HTMLElement) => !!panel.querySelector('[data-guide="skills-back"]')
const downloaded = (panel: HTMLElement) => !!panel.querySelector('[data-guide="skills-downloaded"][aria-pressed="true"]')
// The host highlights the first visible control. Prefer the board over the
// chat's collapse button when both are visible in the split layout.
const backToList = {
  when: (panel: HTMLElement) => chatCoversBoard(panel) || inDetails(panel),
  target: ['skills-back', 'skills-collapse'],
  body: '在详情页点左上角「科研 Skill 广场」返回列表。若小技占满窗口，先点「收起小技」。',
  advance: undefined,
}
const backToDiscover = {
  when: (panel: HTMLElement) => backToList.when(panel) || downloaded(panel),
  target: ['skills-back', 'skills-discover', 'skills-collapse'],
  body: '切换到「发现」继续。若小技占满窗口，先点「收起小技」。在详情页点左上角「科研 Skill 广场」返回列表。',
  advance: undefined,
}
const showDetails = {
  when: (panel: HTMLElement) => chatCoversBoard(panel) || downloaded(panel),
  target: ['skills-discover', 'skills-collapse'],
  body: '若小技占满窗口，先点「收起小技」。在「发现」点技能包名称查看详情。',
}
const showAssistant = {
  ...backToList,
  when: (panel: HTMLElement) => backToList.when(panel) &&
    !panel.querySelector('[data-guide="skills-question"]')?.getClientRects().length,
}
const showImport = {
  ...backToList,
  // A preview opened directly from a package already exposes review tools.
  when: (panel: HTMLElement) => backToList.when(panel) && !panel.querySelector('dialog[open]'),
}

export const guide = {
  description: '发现、审查和启用科研技能',
  steps: [
    {
      id: 'index', title: '先认识科研技能', target: 'skills-index', alternate: backToList,
      body: 'Skill 把文献检索、论文写作等任务的步骤和配套文件交给 Agent 复用。开启自动更新后，Skills 启动时及每小时检查公共索引，只同步目录。',
    },
    {
      id: 'search', title: '试着搜索「科研绘图」', target: 'skills-search', advance: 'skills:searched', alternate: backToDiscover,
      body: '在「发现」输入科研绘图并按回车，先查本机目录。可以按分类缩小范围，再按相关性、Star 数或更新时间排序。',
    },
    {
      id: 'github', title: '本机没找到时再查 GitHub', target: ['skills-supplement', 'skills-index'], alternate: backToDiscover,
      body: '「补充采集」按主题和关键词联网查找。GitHub 限流时可等待额度恢复，或在「设置 → Skills」申请并填写自己的 Token。不要把 Token 发给 Bot。',
    },
    {
      id: 'package', title: '下载前先读说明', target: ['skills-package', 'skills-search'], alternate: backToDiscover,
      body: '一张卡片对应一个仓库。点名称阅读 README，查看子技能和配套文件。第三方技能可能联网或修改文件，请自行核对来源、许可证、脚本和权限。',
    },
    {
      id: 'assistant', title: '让小技按任务找技能', target: ['skills-create', 'skills-question', bot], alternate: showAssistant,
      body: '「小技找技能」可展开对话。按提示创建小技后，可以问「有哪些离线生成 LaTeX 插图的技能？」。发送后模型可能计费，检索和下载分别进行。',
    },
    {
      id: 'library', title: '下载一次，按需启用', target: library, advance: 'click', alternate: backToList,
      body: '「已下载」是本机共享库。新技能默认关闭，可分别为 Bot、Write 项目或 Orca 工作区启用。自己的技能可通过「导入」粘贴 GitHub 地址或上传 SKILL.md、ZIP。',
    },
  ],
  topics: [
    {
      id: 'readme', title: '阅读技能包与翻译说明', trigger: 'skills-docs', steps: [
        {
          id: 'translation', title: '选段翻译或阅读全文', target: ['skills-translate', ...details], alternate: showDetails,
          body: '选中 README 文字点「翻译」，或点「全文翻译」切换双语对照。这里复用 Read 的引擎，点「允许并翻译」后才会发送正文，服务可能计费。',
        },
        {
          id: 'members', title: '在技能包里找子技能', target: ['skills-members', ...details], alternate: showDetails,
          body: '多技能仓库可在「技能清单」按名称或路径搜索，展开一项查看指令和文件。只有一项时直接查看 SKILL.md。',
        },
        {
          id: 'download', title: '选择需要的范围', target: ['skills-download', ...details], alternate: showDetails,
          body: '「选择下载」可只勾选需要的项。「下载全部」会预选收录的整包技能。两种方式都先进入预览，核对后再确认下载。',
        },
      ],
    },
    {
      id: 'assistant', title: '用小技搜索 GitHub 和网页', trigger: 'skills-question', steps: [
        {
          id: 'create', title: '创建专属的小技', target: ['skills-create', 'skills-chat-settings', bot], alternate: showAssistant,
          body: '先连接 Orca，再点「创建小技」，核对身份和模型并确认。也可在「设置 → Skills」创建。不使用 Bot 也能搜索本机目录。',
          skip: panel => !!panel.querySelector('[data-guide="skills-question"][data-ready="true"]'),
        },
        {
          id: 'question', title: '说清任务和限制', target: ['skills-question', bot], alternate: showAssistant,
          body: '试着描述「我需要在 Windows 上用 Python 画论文图，优先离线工具」。也可选「搜索 GitHub」或「联网搜索」。问题和附件会发给模型，可能计费。',
        },
      ],
    },
    {
      id: 'review', title: '导入与下载前审查', trigger: 'skills-review', steps: [
        {
          id: 'inspect', title: '先核对来源与文件', target: ['skills-files', ...imports], alternate: showImport,
          body: '自己的技能可用「导入」读取 GitHub 仓库，或拖入 SKILL.md、ZIP。预览时逐项查看技能指令和配套脚本，核对许可证、文件操作及网络访问。',
        },
        {
          id: 'review', title: '可请小技再检查一遍', target: ['skills-review', ...imports], alternate: showImport,
          body: '点「让小技审查」选择要附加的文本。确认后内容会发送给模型，可能计费。请勿发送敏感信息。审查可能遗漏风险，是否可信仍需你判断。',
        },
      ],
    },
    {
      id: 'enable', title: '按使用范围启用技能', trigger: 'skills-bots', steps: [
        {
          id: 'bots', title: '为不同 Bot 单独启用', target: ['skills-bots', library], alternate: backToList,
          body: '在「已下载」展开技能包，核对版本后单独勾选小记、小译、小释或小技。确认后只对所选 Bot 生效。小译仅参考说明，不运行脚本。',
        },
        {
          id: 'project', title: '给小编选择论文项目', target: ['skills-project', library], alternate: backToList,
          body: '点「小编 · 项目」，选一篇论文并确认启用。其他项目保持原设置。要更换已选的同名技能版本，请到对应 Write 项目的 Skills 中确认。',
        },
        {
          id: 'orca', title: '在原生 Orca 中使用', target: ['skills-orca', library], alternate: backToList,
          body: '打开「Orca 工作区」，核对工作目录和技能目录再启用。其他读取同一目录的客户端也可能看到它。启用后在 Orca 新开对话使用。',
        },
      ],
    },
  ],
} satisfies TourGuide
