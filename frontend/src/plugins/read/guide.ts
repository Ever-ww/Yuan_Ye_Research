import type { TourGuide } from '../../shared/tour'

// Bind only the mounted workspace. Loading the guide never imports PDF.js,
// touches the library or starts a sample on its own.
const workspaces = new WeakMap<HTMLElement, { sample: () => Promise<void>; clear: () => void }>()
export function bindReadGuide(tabs: HTMLElement, signal: AbortSignal, sample: () => Promise<void>, clear: () => void) {
  workspaces.set(tabs, { sample, clear })
  signal.addEventListener('abort', () => workspaces.delete(tabs), { once: true })
}
function workspace(panel: HTMLElement) {
  const tabs = panel.querySelector<HTMLElement>('[data-guide="read-tabs"]')
  return tabs && workspaces.get(tabs)
}
const example = {
  label: '使用示例论文',
  async run(panel: HTMLElement) {
    const reader = workspace(panel)
    if (!reader) throw new Error('请等待文献库打开。')
    await reader.sample()
  },
}

const inLibrary = (panel: HTMLElement) => !!panel.querySelector('.read-library:not([hidden])')
const inPaper = (panel: HTMLElement) => !!panel.querySelector('.read-paper:not([hidden])')
const openPaper = {
  when: inLibrary, target: ['read-chooser','read-open'],
  body: '点「＋」选择论文，或双击文献库中的 PDF。也可以用示例论文练习，打开后将继续这一步。',
  action: { ...example, stay: true },
}

export const readGuide = {
  description: '阅读 PDF，划词翻译、提问和记笔记',
  clearDemo(panel) { workspace(panel)?.clear() },
  steps: [
    {
      id: 'import', title: '从一篇论文开始', target: ['read-upload', 'read-folders'],
      body: '在文献库点「上传文件」导入自己的 PDF，或试读内置论文。示例使用预设译文和回答，关闭标签即清空练习。',
      action: example, advance: 'read:imported',
      alternate: {
        when: inPaper, title: '从当前论文开始', target: 'read-home', action: undefined,
        body: '点「下一步」继续阅读这篇论文。要导入其他 PDF 或使用离线示例，先点顶部的「文献库」。',
      },
    },
    {
      id: 'library', title: '在标签之间切换', target: 'read-tabs',
      body: '每篇论文独占一个标签。点顶部的论文名切换阅读，点「文献库」可继续添加论文。',
      advance: 'read:paper-opened',
      alternate: {
        ...openPaper, action: example,
        body: '点「＋」查找论文，或双击文献库中的 PDF 打开新标签。还没有论文时，可以使用示例。',
      },
    },
    {
      id: 'select', title: '选中一句原文', target: 'read-page', alternate: openPaper,
      body: '拖动选中正文，稍停一下即可看到选段工具。示例可选摘要第一句。真实论文会按你的翻译设置处理选段，可能发送给所选服务并计费。',
      advance: 'read:selected',
    },
    {
      id: 'translate', title: '对照译文与原文', target: ['read-translation', 'read-translation-toggle'], alternate: openPaper,
      body: '译文在上，原文在下。若翻译栏已收起，点顶部的「展开划词翻译」。用「固定译文」保留结果，用 A− 和 A+ 调整字号。',
    },
    {
      id: 'note', title: '写下第一条笔记', target: ['read-note-form', 'read-note', 'read-page'], alternate: openPaper,
      body: '选中一段文字，点「记笔记」，写下你的想法并点击「保存笔记」。示例笔记只保留在当前标签。',
      advance: 'read:note-saved',
    },
    {
      id: 'locate', title: '从笔记回到原文', target: ['read-note-form', 'read-controls'], alternate: openPaper,
      body: '收起气泡后点页边笔记图标重新展开，也可从「目录 → 笔记」定位。真实论文的手写笔记归入 Note 的「个人笔记 / Read个人笔记」。',
    },
  ],
  topics: [
    {
      id: 'organize', title: '文献整理与阅读工具', trigger: 'read-file-menu',
      steps: [
        {id:'files', title:'整理文献库', target:['read-file-menu','read-folders','read-home'],
          body:'用文件夹区分课题，在详情中点星标收藏。右键文献可移动或移入回收站，误删后可在回收站恢复。'},
        {id:'navigate', title:'快速找到段落', target:['read-controls','read-open'],
          body:'打开论文后，点目录跳到章节，用书签记录当前页。点放大镜搜索文字，用 − 和 + 缩放，点百分比恢复适合页宽。'},
      ],
    },
    {
      id: 'providers', title: '翻译服务与小译',
      steps: [
        {id:'engine', title:'选择翻译引擎', target:['read-providers','read-translation-toggle'],
          body:'在设置的 Read 页面展开服务，按链接申请 API Key，填入并测试连接。回到论文，在翻译栏选择该引擎与目标语言。'},
        {id:'translator', title:'使用大语言模型翻译', target:['read-providers','read-translation-toggle'],
          body:'选「大语言模型 → Orca · 小译」即可使用内置小译。如需原生 Bot，点创建按钮，在 Orca 表单核对并确认。选段会发送给所选模型。'},
        {id:'feedback', title:'切换实时译文', target:['read-live','read-providers','read-translation-toggle'],
          body:'普通模式可能一次显示整段译文。点小译旁的插头，确认连接后可逐步查看返回内容，再点可断开。'},
      ],
    },
    {
      id: 'questions', title: '小释与连续提问', trigger: 'read-question',
      steps: [
        {id:'ask', title:'请小释解释选段', target:['read-question','read-ask','read-page'],
          body:'选中原文，首次点「创建小释」，在 Orca 中确认后再点「问一问小释」。发送时小释会收到选段、问题和论文信息，包括本机路径。'},
        {id:'follow-up', title:'继续追问', target:['read-question','read-page'],
          body:'在气泡底部追问。每次回答占一页，用左右箭头回看。拖动边缘调整大小，点「放大」阅读长回答，收起后点页边图标恢复。'},
      ],
    },
    {
      id: 'highlights', title: '多色高亮', trigger: 'read-palette',
      steps: [
        {id:'color', title:'用颜色标记重点', target:['read-palette','read-colors','read-controls'],
          body:'选段后点高亮旁的箭头切换颜色。点击阅读工具栏的高亮图标，可按颜色筛选、定位或移除高亮。'},
      ],
    },
    {
      id: 'archive', title: '手写笔记与小记订阅', trigger: 'read-notes-list',
      steps: [
        {id:'notes', title:'回看本篇笔记', target:['read-notes-list','read-controls'],
          body:'从「目录 → 笔记」点一条记录即可定位原文。真实笔记按论文保存在 Note 中，修改后需再次点击保存。'},
        {id:'subscribe', title:'让小记整理新论文',
          body:'在 Note 创建小记并按需开启 Read 订阅。新导入的论文会交给小记生成摘要，归档到笔记库并更新文献详情。此功能可能调用模型并计费。'},
      ],
    },
  ],
} satisfies TourGuide
