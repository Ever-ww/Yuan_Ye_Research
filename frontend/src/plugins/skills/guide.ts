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
  async practice(panel, signal) {
    const { practice } = await import('./practice')
    signal.throwIfAborted()
    return practice(panel)
  },
  steps: [
    {
      id: 'index', title: '从公共索引发现科研技能', target: 'skills-demo-index', side: 'bottom', advance: 'click',
      body: '这里可以同步公共目录，更新索引不会安装技能。接下来用虚构的 FigureKit 演示，练习不会联网、调用模型或下载文件。',
    },
    {
      id: 'search', title: '按研究任务搜索', target: 'skills-demo-search', side: 'bottom', advance: 'skills:practice-search',
      body: '试试「科研绘图」，按回车搜索本机目录。每张卡片代表一个仓库，列出用途、许可和技能数量。',
    },
    {
      id: 'github', title: '在 GitHub 上补充查找', target: 'skills-demo-github', side: 'bottom', advance: 'click',
      body: '本机没找到时，可按主题「补充采集」，或用「搜索 GitHub」查当前关键词。遇到限流时可在「设置 → Skills」填写 Token。',
    },
    {
      id: 'assistant', title: '打开「小技找技能」', target: 'skills-demo-assistant', side: 'bottom', advance: 'click',
      body: '点这里展开小技。实际使用时需要先创建小技 Bot。下一步会展示一条示例提问。',
    },
    {
      id: 'question', title: '让小技按任务推荐', target: 'skills-demo-question', side: 'top', advance: 'skills:practice-collapse',
      body: '说清楚输入数据、输出格式和限制，小技就能帮你比较候选技能。示例只展示提问，不会发给模型。',
    },
    {
      id: 'package', title: '打开技能包说明', target: 'skills-demo-package', side: 'right', advance: 'click',
      body: '点 FigureKit 卡片上的 README，先确认技能包能否满足绘制折线图、导出 PDF 的需求。',
    },
    {
      id: 'translation', title: '读懂技能包的说明', target: 'skills-demo-translation', side: 'bottom',
      body: '选中英文可以翻译选段，点「全文翻译」可查看双语说明。示例使用预设译文。真实翻译沿用 Read 配置，确认后会发送原文。',
    },
    {
      id: 'members', title: '查看子技能与配套文件', target: 'skills-demo-members', side: 'bottom', advance: 'click',
      body: '点「技能清单」，展开子技能就能看 SKILL.md 和脚本。请核对许可证，子目录和素材可能有各自的条款。',
    },
    {
      id: 'download', title: '选择下载范围', target: 'skills-demo-download', side: 'bottom', advance: 'click',
      body: '点「选择下载」可按需勾选。「下载全部」会预选整个技能包。两种方式都会先打开预览。',
    },
    {
      id: 'select', title: '整包下载，或只选需要的两项', target: 'skills-demo-select', side: 'right',
      body: '这里预选了折线图和 PDF 导出。可以试着勾选其他技能，点名称查看指令。下一步检查折线图脚本。',
    },
    {
      id: 'review', title: '下载前，先检查脚本和权限', target: 'skills-demo-review', side: 'left',
      body: '示例脚本读取 CSV 并写入 PDF。请自行检查来源、许可和读写范围。可请小技辅助审查，发送前需确认内容，结果仅供参考。',
    },
    {
      id: 'library', title: '找到本机共享技能库', target: 'skills-demo-library', side: 'bottom', advance: 'click',
      body: '点「已下载」查看本机技能。下载一次就能在不同项目中复用。下一步展示示例技能的启用位置。',
    },
    {
      id: 'enable', title: '选择技能的生效范围', target: 'skills-demo-enable', side: 'right',
      body: '新技能默认关闭。可单独给某个 Bot 启用，或用「小编 · 项目」和「Orca」指定论文项目和工作区。退出练习会返回原来的页面。',
    },
  ],
  topics: [
    {
      id: 'readme', title: '阅读技能包与翻译说明', trigger: 'skills-docs', steps: [
        {
          id: 'translation', title: '选段翻译或阅读全文', target: ['skills-full-translation', 'skills-translate', ...details], alternate: showDetails,
          body: '选中 README 文字点「翻译」，或点「全文翻译」切换双语对照。这里复用 Read 的引擎，点「允许并翻译」后才会发送正文，服务可能计费。',
        },
        {
          id: 'members', title: '在技能包里找子技能', target: ['skills-open-members', 'skills-members', ...details], alternate: showDetails,
          body: '多技能仓库可在「技能清单」按名称或路径搜索，展开一项查看指令和文件。只有一项时直接查看 SKILL.md。',
        },
        {
          id: 'download', title: '选择需要的范围', target: ['skills-pick-download', 'skills-download', ...details], alternate: showDetails,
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
          id: 'inspect', title: '先核对来源与文件', target: ['skills-file-picker', 'skills-files', ...imports], alternate: showImport,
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
