import type { TourGuide, TourStep } from '../../shared/tour'

// A topic may be replayed from settings before a real project is open.
// The same step attaches to its live control as soon as a project appears.
function projectSteps(steps: TourStep[]) {
  return steps.map(step => ({
    ...step,
    alternate: {
      when: (panel: HTMLElement) => !panel.querySelector('.ww-project:not([hidden])'),
      target: ['write-create', 'write-import', 'write-library'], advance: undefined,
      body: '先打开已有项目，或新建项目、导入 ZIP。' + step.body,
    },
  }))
}

export const guide = {
  description: '用 LaTeX 写论文，编译并预览 PDF',
  async practice(panel, signal, pause) {
    const { practice } = await import('./sample')
    signal.throwIfAborted()
    return practice(panel, pause)
  },
  steps: [
    {
      id: 'start', title: '从项目库开始写作', target: 'write-sample-start', side: 'right', advance: 'click',
      body: '这里可以新建项目或导入 LaTeX 模板压缩包。点「下一步」自动打开只读示例，不会创建项目或改动你的文件。',
    },
    {
      id: 'source', title: '找到论文主文件', target: ['write-sample-tree', 'write-source-files'], side: 'left',
      body: '初稿模式同时显示小编、LaTeX 源码和 PDF。点源码栏的「···」查看主文件 main.tex 和它引用的章节。',
      advance: 'write:sample-file',
    },
    {
      id: 'engine', title: '按模板选择编译器', target: ['write-engine', 'write-sample-options'], side: 'left',
      body: '点箭头选择编译器，英文示例可用 pdfLaTeX。点「编译」只会在本机临时目录编译示例。也可直接点「下一步」查看预制 PDF。',
      advance: 'write:sample-compiled',
    },
    {
      id: 'compile', title: '核对编译结果', target: ['write-sample-pdf', 'write-sample-toolbar'], side: 'left',
      body: '用 PDF 工具栏翻页、缩放或下载。未手动编译时显示的是预制示例，自己写作时请在编译后核对公式、引用和排版。',
    },
    {
      id: 'template', title: '导出整个项目', target: 'write-download', side: 'left',
      body: '点这里下载包含主文件和章节的 ZIP。以后可从项目库点「导入 ZIP」，确认主文件后继续写作。点「下一步」可跳过下载。',
      advance: 'write:downloaded',
    },
    {
      id: 'refine', title: '切换到微调模式', target: 'write-sample-refine', advance: 'click', side: 'bottom',
      body: '点「微调模式」并排查看源码和 PDF。小编输入框会留在源码下方，方便你选中一句话做局部修改。',
    },
    {
      id: 'quote', title: '在微调模式引用原文', target: 'write-sample-quote', side: 'bottom',
      body: '选中源码或 PDF 上的文字，点「引用」交给小编，或点「翻译」对照阅读。点「下一步」自动引用示例选段。',
      advance: 'write:sample-quoted',
    },
    {
      id: 'compose', title: '把修改要求告诉小编', target: 'write-sample-input', side: 'top',
      body: '引用的原文显示在输入框上方。这里已填好示例要求，不会发给模型。结束引导后会回到原来的项目或项目库。',
    },
  ],
  topics: [
    {
      id: 'project', title: '论文编辑与编译', trigger: 'write-layout',
      steps: projectSteps([
        { id: 'layout', title: '切换写作布局', target: 'write-layout', advance: 'click',
          body: '初稿模式展开小编对话，适合从提纲起步。微调模式并排展示源码和 PDF，保留下面的小编输入框。' },
        { id: 'files', title: '管理多文件项目', target: 'write-files',
          body: '从这里切换章节、图片与参考文献。含有 documentclass 的入口通常是主文件。右击文件可设为主文件。' },
        { id: 'compile', title: '编译当前项目', target: 'write-compile', advance: 'write:compiled',
          body: '检查模板来源，确认信任后再编译。编译按钮右侧可切换引擎。源码有变更时，手动编译会保留一个版本。' },
        { id: 'issue', title: '查看编译日志', target: 'write-log',
          body: '点带文件名和行号的错误回到源码。找不到 .sty 或 .cls 时，先检查模板是否齐全，再按提示补装宏包。' },
        { id: 'tools', title: '插入表格与公式', target: ['write-inserts', 'write-files'],
          body: '在源码中放好光标。用表格按钮编辑行列，用 Σ 预览公式并插入 LaTeX。' },
        { id: 'versions', title: '保留一个可恢复的版本', target: 'write-history',
          body: '自动保存只更新工作区。打开版本历史可手动保存快照、查看差异和恢复旧版。小编一次任务有修改时只留一个版本。' },
      ]),
    },
    {
      id: 'editor', title: '用小编修改论文', trigger: 'write-quoted',
      steps: projectSteps([
        { id: 'bot', title: '准备小编', target: ['write-create-bot', 'write-bot', 'write-layout'],
          body: '连接 Orca 后点「创建小编」，检查配置并确认。首次发送会以当前论文目录开启项目对话，小编能在 Orca 授权范围内直接修改文件。',
          skip: panel => !panel.querySelector('.ww-project:not([hidden]) [data-guide="write-create-bot"]:not([hidden])') },
        { id: 'model', title: '选择写作配置', target: ['write-options', 'write-compose'],
          body: '在输入框下方选择 Harness、模型和思考强度。微调模式把三项合在一个按钮里。' },
        { id: 'quote', title: '把选段交给小编', target: ['write-quoted', 'write-editor', 'write-compose'],
          body: '在源码或 PDF 选中文字，点「引用」后核对输入框上方的摘要。只想理解原文可点「翻译」，按 Read 的配置发送选段。' },
        { id: 'revise', title: '尝试一次局部修改', target: 'write-compose',
          body: '试写「精简引用的段落，保留公式。编译并检查日志，修复错误后再验证」。核对后手动发送，模型服务可能计费。' },
        { id: 'live', title: '观察与控制任务', target: ['write-live', 'write-bot', 'write-layout'],
          body: '初稿模式点插头查看实时进度。工具审批或提问在输入框上方处理。运行时可排队，支持 Steer 时能补充当前任务，也可点击停止。' },
        { id: 'diff', title: '核对修改后再保留', target: ['write-review', 'write-history'],
          body: '完成后展开文件变更核对增删行。若之后没有其他编辑，可撤销本次任务。也可以在版本历史比较与恢复。' },
      ]),
    },
    {
      id: 'resources', title: '项目技能和笔记', trigger: 'write-skill-picker',
      steps: projectSteps([
        { id: 'skills', title: '只为当前论文启用技能', target: ['write-skill-picker', 'write-skills'],
          body: '在 Skills 广场下载后，先检查第三方指令和脚本，再勾选需要的技能。选择仅对当前项目生效，关闭后仍保留本机副本。' },
        { id: 'notes', title: '结合当前论文的思路', target: ['write-compose', 'write-skill-picker'],
          body: '关闭项目技能窗口后，可向小编发送「/yy-note-read 查阅本项目的思路，整理提纲」。内置技能按项目 ID 只读检索 Note，相关资料可能交给所选模型。' },
      ]),
    },
  ],
} satisfies TourGuide
