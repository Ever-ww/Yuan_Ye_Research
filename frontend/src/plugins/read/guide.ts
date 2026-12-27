import type { TourGuide, TourPractice } from '../../shared/tour'

// Keep PDF.js and each mounted workspace's state out of the plugin manifest.
type Workspace = { begin: (pause: () => void) => TourPractice; clear: () => void }
const workspaces = new WeakMap<HTMLElement, Workspace>()
export function bindReadGuide(tabs: HTMLElement, signal: AbortSignal, workspace: Workspace) {
  workspaces.set(tabs, workspace)
  signal.addEventListener('abort', () => workspaces.delete(tabs), { once: true })
}
function workspace(panel: HTMLElement) {
  const tabs = panel.querySelector<HTMLElement>('[data-guide="read-tabs"]')
  return tabs && workspaces.get(tabs)
}

const openPaper = {
  when: (panel: HTMLElement) => !panel.querySelector('.read-paper:not([hidden])'),
  target: ['read-chooser','read-open'],
  body: '先点「＋」打开一篇论文，也可以在文献库中双击 PDF。打开后继续这一步。',
}

export const readGuide = {
  description: '阅读 PDF，划词翻译、提问和记笔记',
  practice(panel, signal, pause) {
    signal.throwIfAborted()
    const reader = workspace(panel)
    if (!reader) throw new Error('请等待文献库打开。')
    return reader.begin(pause)
  },
  clearDemo(panel) { workspace(panel)?.clear() },
  steps: [
    {
      id: 'import', title: '从文献库导入论文', target: 'read-upload', side: 'right',
      body: '点「上传文件」可以添加自己的 PDF。直接点「下一步」会打开示例论文，原来的标签和阅读位置都会保留。',
      advance: 'read:imported',
      alternate: {
        when: panel => !!panel.querySelector('[data-guide="read-upload"][hidden]'),
        target: ['read-all','read-open-nav'],
        body: '从回收站切回「全部文献」即可上传 PDF。也可以直接点「下一步」打开示例论文。',
      },
    },
    {
      id: 'library', title: '在标签之间切换', target: 'read-example-tab', side: 'right',
      body: '已打开示例论文。每篇论文都有自己的标签，切换后仍会保留阅读位置。点击其他标签会退出练习。',
    },
    {
      id: 'select', title: '选中文字，查看工具', target: ['read-example-tools','read-note-form','read-example-tab'], side: 'right',
      body: '已选中摘要第一句。选段工具可以让你问小释、记笔记、复制或高亮原文。也可以自己再选一句。',
      advance: 'read:example-selected',
    },
    {
      id: 'translate', title: '对照译文与原文', target: ['read-example-output','read-example-message'], side: 'bottom',
      body: '译文显示在翻译栏上方，窄屏时在论文下方。示例使用预设译文，不消耗额度。点选段工具中的「记笔记」或「下一步」试写笔记。',
      advance: 'read:example-note',
    },
    {
      id: 'note', title: '把想法记在原文旁', target: ['read-example-save','read-note-form','read-example-pin','read-example-tab'], side: 'right',
      body: '笔记会带上选中的原文。可以改写示例内容，再点「保存笔记」或「下一步」。练习只在当前标签内保存。',
      advance: 'read:example-saved',
      alternate: { when: () => matchMedia('(max-width: 840px)').matches, side: 'bottom' },
    },
    {
      id: 'locate', title: '从页边重看笔记', target: ['read-example-pin','read-note-form','read-example-tab'], side: 'right',
      body: '点页边的笔记图标，重看想法和原文。完成后会关闭示例，回到之前的阅读位置。',
    },
  ],
  topics: [
    {
      id: 'organize', title: '文献整理与阅读工具', trigger: 'read-file-menu',
      steps: [
        {id:'files', title:'整理文献库', target:['read-file-menu','read-new-folder','read-all','read-open-nav','read-home'],
          body:'用文件夹区分课题，在详情中点星标收藏。右键文献可移动或移入回收站，误删后可在回收站恢复。'},
        {id:'navigate', title:'快速找到段落', target:'read-index', alternate: openPaper,
          body:'打开论文后，点目录跳到章节，用书签记录当前页。点放大镜搜索文字，用 − 和 + 缩放，点百分比恢复适合页宽。'},
      ],
    },
    {
      id: 'providers', title: '翻译服务与小译',
      steps: [
        {id:'engine', title:'选择翻译引擎', target:['read-service','read-expand','read-translation-toggle'], alternate: openPaper,
          body:'在设置的 Read 页面展开服务，按链接申请 API Key，填入并测试连接。回到论文，在翻译栏选择该引擎与目标语言。'},
        {id:'translator', title:'使用大语言模型翻译', target:['read-llm','read-expand','read-translation-toggle'], alternate: openPaper,
          body:'选「大语言模型 → Orca · 小译」即可使用内置小译。推理强度固定为 Low。如需原生 Bot，点击「创建 Bot」并核对授权。选段会发送给所选模型。'},
        {id:'feedback', title:'切换实时译文', target:['read-live','read-service','read-expand','read-translation-toggle'], alternate: openPaper,
          body:'普通模式可能一次显示整段译文。点小译旁的插头，确认连接后可逐步查看返回内容，再点可断开。'},
      ],
    },
    {
      id: 'questions', title: '小释与连续提问', trigger: 'read-question',
      steps: [
        {id:'ask', title:'请小释解释选段', target:['read-ask','read-question-input','read-page'], alternate: openPaper,
          body:'选中原文，首次点「创建小释」，在 Orca 中确认后再点「问一问小释」。发送时小释会收到选段、问题和论文信息，包括本机路径。'},
        {id:'follow-up', title:'继续追问', target:['read-question-input','read-ask','read-page'], alternate: openPaper,
          body:'在气泡底部追问。每次回答占一页，用左右箭头回看。拖动边缘调整大小，点「放大」阅读长回答，收起后点页边图标恢复。'},
      ],
    },
    {
      id: 'highlights', title: '多色高亮', trigger: 'read-palette',
      steps: [
        {id:'color', title:'用颜色标记重点', target:['read-palette','read-colors','read-highlights'], alternate: openPaper,
          body:'选段后点高亮旁的箭头切换颜色。点击阅读工具栏的高亮图标，可按颜色筛选、定位或移除高亮。'},
      ],
    },
    {
      id: 'archive', title: '手写笔记与小记订阅', trigger: 'read-notes-list',
      steps: [
        {id:'notes', title:'回看本篇笔记', target:['read-notes-tab','read-index'], alternate: openPaper,
          body:'从「目录 → 笔记」点一条记录即可定位原文。点击垃圾桶并确认后，真实论文的笔记和摘录会从 Note 的「个人笔记 / Read个人笔记」同步移除。'},
        {id:'subscribe', title:'让小记整理新论文', target:'shell-settings',
          body:'在「设置 → Note」创建小记并按需订阅 Read。小记会补全新论文摘要，在 Note 中保存论文笔记和引用。论文内容将发送给小记使用的模型，可能产生费用。'},
      ],
    },
  ],
} satisfies TourGuide
