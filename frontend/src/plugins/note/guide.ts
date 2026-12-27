import type { TourGuide, TourStep } from '../../shared/tour'

const assistant = ['note-expand', 'note-create', 'note-recheck']
function assistantSteps(steps: TourStep[]) {
  return steps.map(step => ({
    ...step,
    alternate: {
      when: (panel: HTMLElement) => !panel.querySelector('[data-guide="note-toolbar"][data-ready="true"]')?.getClientRects().length,
      target: assistant,
      body: '先展开小记，按提示创建或重新检测 Bot。' + step.body,
    },
  }))
}

const practice: NonNullable<TourGuide['practice']> = async (panel,signal) => {
  const { notePractice } = await import('./practice')
  signal.throwIfAborted()
  return notePractice(panel)
}

export const guide = {
  description: '整理科研笔记，关联论文与方法',
  practice,
  steps: [
    { id:'vault', title:'先看笔记库指南', target:'note-guide-file', side:'left',
      body:'打开根目录的 AGENTS.md，了解笔记放在哪里、怎样命名，以及小记整理资料时要遵守的规则。这里使用示例笔记库。' },
    { id:'folders', title:'六个目录怎么用', target:'note-guide-folders', side:'left',
      body:'资料线索放元数据，阅读时整理论文、方法和引用。写作材料放思路，日常记录放个人笔记。' },
    { id:'first-note', title:'从这里新建笔记', target:'note-guide-new', advance:'click', side:'bottom',
      body:'点「＋ New」后选「新建笔记」。下一步打开示例《实验计划》，标题、类别和创建时间已填好。' },
    { id:'links', title:'用双中括号关联笔记', target:'note-guide-links', side:'left',
      body:'输入 [[方法/交叉验证]] 就能链接到已有笔记。在预览里点链接，可以直接查看这项方法。' },
    { id:'graph', title:'打开笔记图谱', target:'note-guide-graph', advance:'click', side:'left',
      body:'点文件栏左下角、齿轮上方的链条图标，看看《实验计划》关联了哪些笔记。' },
    { id:'graph-view', title:'从图谱打开关联笔记', target:'note-guide-graph', side:'left',
      body:'每个圆点代表一篇笔记。沿着《实验计划》的箭头找到「交叉验证」，双击圆点打开笔记。点链条图标可再次查看图谱。' },
    { id:'create', title:'让小记协助整理', target:'note-guide-create', side:'right', advance:'click',
      body:'连接 Orca 后，在这里创建小记。下一步展示示例回答，不会创建真实 Bot 或发送笔记。' },
    { id:'shortcuts', title:'总结笔记或整理 Wiki', target:'note-guide-shortcuts', side:'right',
      body:'「总结当前笔记」提炼右侧内容。「整理 Wiki」会把多篇笔记串成带出处的主题页。两项都需要手动发起。' },
    { id:'choices', title:'打开小记自动化', target:'note-guide-calendar', side:'bottom', advance:'click',
      body:'点小记顶部的日历按钮，可以分别设置「Read 新论文摘要」和「Orca 每日总结」。练习不会改变你的设置。' },
    { id:'papers', title:'管理新论文摘要', target:'note-guide-papers', side:'right',
      body:'创建小记后默认开启，可在这里关闭。小记会为新导入的 PDF 生成论文笔记和引用，补全 Read 摘要。论文内容将发送给小记使用的模型，可能产生费用。' },
    { id:'diary', title:'自行决定是否开启每日总结', target:'note-guide-diary', side:'right',
      body:'默认关闭。开启后，小记会把当天有权读取的全部 Orca 聊天发给模型，可能计费。完成引导后回到原来的笔记。' },
  ],
  topics: [
    {
      id: 'organize', title: '整理笔记与写作材料', practice, steps: [
        {
          id: 'metadata', title: '补齐一条记录的来源', target: 'note-guide-metadata',
          body: '按 AGENTS.md 填写领域 domain、标签 tags 和来源 source。type 使用顶层目录名，created 保留首次建档时间。引用论文时标出页码或图表。',
        },
        {
          id: 'personal', title: '区分三种个人记录', target: 'note-guide-personal',
          body: '「日记」留给自己手写，「Agent日记」保存每日总结。「Read个人笔记」按论文归档选段和想法，编辑时请保留文件名末尾的标识和 YY 注释。',
        },
        {
          id: 'ideas', title: '给论文准备一份项目概览', target: 'note-guide-ideas',
          body: 'Write 正在运行时，进入 Note 会按项目名和 ID 在「思路」中建子目录。可在其中写「项目概览」，链接论证需要的证据。论文正文不会自动复制过来。',
        },
        {
          id: 'register', title: '核对文件与更新记录', target: 'note-guide-register',
          body: '保存或刷新笔记库后，在 index.md 查当前文件，在 logs.md 查按日期追加的变更。用外部编辑器修改后，先刷新再核对。',
        },
      ],
    },
    {
      id: 'assistant', title: '使用小记整理 Wiki', trigger: 'note-chat-opened', steps: assistantSteps([
        {
          id: 'model', title: '选择本次对话的模型', target: ['note-model', ...assistant],
          body: '小记就绪后，可在输入框下选择 Harness、模型和思考强度。顶部插头控制下一条消息是否实时显示。发送前请确认内容可以交给所选模型。',
        },
        {
          id: 'mcp', title: '用 Note MCP 查找笔记', target: ['note-mcp', ...assistant],
          body: '顶部 MCP 按钮显示连接状态，也可手动断开。小记通过它只读检索和阅读本机笔记。写文件仍由 Orca 工具及权限管理。',
        },
        {
          id: 'markdown', title: '按笔记库规范整理', target: ['note-composer', ...assistant],
          body: '小记默认加载 NoteDiscovery-markdown。可以输入「/NoteDiscovery-markdown 检查当前笔记的标签和来源，只提建议」。确认后再发送。',
        },
        {
          id: 'wiki', title: '生成有出处的 Wiki', target: ['note-wiki', ...assistant],
          body: '「整理 Wiki」会调用模型，根据元数据、论文、方法和引用更新主题页与来源链接。只想了解当前笔记时，使用「总结当前笔记」即可。',
        },
      ]),
    },
    {
      id: 'automation', title: '论文订阅与每日总结', trigger: 'note-papers', steps: assistantSteps([
        {
          id: 'papers', title: '选择是否订阅 Read', target: ['note-papers', 'note-automation', ...assistant],
          body: '小记会在「论文」中生成笔记，在「引用」中保存可引用的证据，并补全 Read 摘要。论文内容将发送给小记使用的模型，可能产生费用，可在这里关闭订阅。',
        },
        {
          id: 'privacy', title: '开启每日总结前先确认范围', target: ['note-diary', 'note-automation', ...assistant],
          body: '每日总结会读取本机 Orca 当天有权访问的全部聊天，包括项目和 Bot 对话。内容会发给模型，可能计费。如果包含敏感材料，请保持关闭。',
        },
        {
          id: 'schedule', title: '安排每日总结时间', target: ['note-time', 'note-automation', ...assistant],
          body: '如需启用，请自行选择本地时间并保存。小记从启用当天开始按日期补记，写入「个人笔记 / Agent日记」。同一天再次执行会更新原文件。',
        },
      ]),
    },
  ],
} satisfies TourGuide
