import type { TourGuide } from '../../shared/tour'

// The notebook runs on its own origin. Illustrate the editor steps without
// reading its DOM, opening a private note or creating a sample in the vault.
const notebook = {
  target: 'note-notebook',
  alternate: {
    // On narrow screens the iframe still has a layout box under the chat.
    when: (panel: HTMLElement) => !!panel.querySelector('.yn-narrow .yn-chat:not([hidden]) [data-guide="note-collapse"]'),
    target: 'note-collapse',
    body: '小记占满了窗口。点右上角「收起小记」查看笔记库，或加宽窗口并排查看。',
    diagram: undefined,
  },
}
const assistant = ['note-toolbar', 'note-expand']

export const guide = {
  description: '整理科研笔记，关联论文与方法',
  steps: [
    {
      id: 'vault', title: '找到本机笔记库', ...notebook,
      body: 'Windows 默认目录是 %LOCALAPPDATA%\\YY-Research\\Note。笔记以 Markdown 文件保存。先打开库根的 AGENTS.md，查看分类、字段和引用规范。',
    },
    {
      id: 'folders', title: '资料放在哪个目录？', ...notebook,
      body: '检索线索放「元数据」，摘要放「论文」，可复用的步骤放「方法」，证据和出处放「引用」。为 Write 准备的材料放「思路」，自己的观察放「个人笔记」。',
    },
    {
      id: 'first-note', title: '写下第一条个人笔记', ...notebook,
      body: '在「日记」旁点加号，新建「实验计划」。保留自动填入的字段，在下方用「# 实验计划」写标题，另起一行用「- 」列出明天要做的实验。',
      diagram: ['个人笔记', '日记', '＋ 新建笔记', 'Ctrl + S'],
    },
    {
      id: 'links', title: '把想法连到已有笔记', ...notebook,
      body: '在 tags 中填主题词。在正文输入 [[ 后选一篇已有笔记，保存后用反向链接找引用它的笔记，在知识图谱中查看它们的关系。',
      diagram: ['实验计划', '[[方法/交叉验证]]', '知识图谱'],
    },
    {
      id: 'create', title: '需要小记帮忙吗？', target: ['note-create', ...assistant],
      body: '连接 Orca 后，展开小记，点「创建小记」并确认。创建后默认订阅 Read 新论文，内容可能发给模型并计费。只写笔记可以跳过。',
      skip: panel => !!panel.querySelector('[data-guide="note-toolbar"][data-ready="true"]'),
    },
    {
      id: 'choices', title: '自己决定自动整理的范围', target: ['note-automation', ...assistant],
      body: '小记就绪后，点日历图标，可关掉「Read 新论文摘要」。每日总结要另外开启，会读取当天可访问的 Orca 聊天。点「保存」才会应用选择。',
      diagram: ['小记自动化', '分别选择', '保存'],
    },
  ],
  topics: [
    {
      id: 'organize', title: '整理笔记与写作材料', steps: [
        {
          id: 'metadata', title: '补齐一条记录的来源', ...notebook,
          body: '按 AGENTS.md 填写领域 domain、标签 tags 和来源 source。type 使用顶层目录名，created 保留首次建档时间。引用论文时标出页码或图表。',
        },
        {
          id: 'personal', title: '区分三种个人记录', ...notebook,
          body: '「日记」留给自己手写，「Agent日记」保存每日总结。「Read个人笔记」按论文归档选段和想法，编辑时请保留文件名末尾的标识和 YY 注释。',
        },
        {
          id: 'ideas', title: '给论文准备一份项目概览', ...notebook,
          body: 'Write 正在运行时，进入 Note 会按项目名和 ID 在「思路」中建子目录。可在其中写「项目概览」，链接论证需要的证据。论文正文不会自动复制过来。',
        },
        {
          id: 'register', title: '核对文件与更新记录', ...notebook,
          body: '保存或刷新笔记库后，在 index.md 查当前文件，在 logs.md 查按日期追加的变更。用外部编辑器修改后，先刷新再核对。',
        },
      ],
    },
    {
      id: 'assistant', title: '使用小记整理 Wiki', trigger: 'note-chat-opened', steps: [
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
      ],
    },
    {
      id: 'automation', title: '论文订阅与每日总结', trigger: 'note-papers', steps: [
        {
          id: 'papers', title: '选择是否订阅 Read', target: ['note-papers', 'note-automation', ...assistant],
          body: '开启后，小记会把新导入的 PDF 整理到「论文」，并回填 Read 缺失的摘要和文献信息。论文内容可能发送给模型并计费，可在这里关闭订阅。',
        },
        {
          id: 'privacy', title: '开启每日总结前先确认范围', target: ['note-diary', 'note-automation', ...assistant],
          body: '每日总结会读取本机 Orca 当天有权访问的全部聊天，包括项目和 Bot 对话。内容会发给模型，可能计费。如果包含敏感材料，请保持关闭。',
        },
        {
          id: 'schedule', title: '安排每日总结时间', target: ['note-time', 'note-automation', ...assistant],
          body: '如需启用，请自行选择本地时间并保存。小记从启用当天开始按日期补记，写入「个人笔记 / Agent日记」。同一天再次执行会更新原文件。',
        },
      ],
    },
  ],
} satisfies TourGuide
