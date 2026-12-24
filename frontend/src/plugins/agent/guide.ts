import type { TourGuide, TourStep } from '../../shared/tour'

const online = (panel: HTMLElement) => !!panel.querySelector('[data-guide="agent-online"]:not([hidden])')
const setup: TourStep = {
  id:'orca', title:'连接本机 Orca（可选）',
  body:'YY 会检查 Orca。按提示下载、安装或启动后台。首次连接需要你本人确认，配对后此浏览器可在本机执行命令。只想阅读时可以跳过。',
  target:['agent-start','agent-connect','agent-switch','agent-manual','agent-status'], advance:'agent:pairing-submitted',
  skip:panel => !!panel.querySelector('[data-guide="agent-online"][data-connection="workspace"]:not([hidden])'),
  next:'暂时跳过',
}

const practice: NonNullable<TourGuide['practice']> = async (panel,signal) => {
  const { agentPractice } = await import('./practice')
  signal.throwIfAborted()
  return agentPractice(panel)
}

export const guide = {
  description:'连接 Orca，与智能体协作',
  setup,
  practice,
  steps:[
    {id:'start',title:'准备本机 Orca',target:'agent-guide-start',side:'right',advance:'click',skip:online,
      body:'首次使用时按提示下载、安装并启动后台。示例按钮只演示操作，不会下载或启动软件。',
      alternate:{when:online,title:'Orca 服务已就绪',body:'当前后台已运行，无需重新安装。这里演示首次使用的入口，退出后回到你的会话。'}},
    {id:'pair',title:'连接这个浏览器',target:'agent-guide-connect',side:'bottom',advance:'click',skip:setup.skip,
      body:'本机服务就绪后，点「连接本机 Orca」即可配对。若提示切换到后台，请先保存桌面端的工作。只授权你信任的浏览器，它将能在本机执行命令。示例不会申请配对。',
      alternate:{when:online,body:'已连接就直接继续。首次使用点「连接本机 Orca」。若提示切换到后台，请先保存桌面端的工作，确认后 YY 将自动配对。示例不会申请配对。'}},
    {id:'environment',title:'检查智能体的启动命令',target:'agent-guide-check',side:'right',advance:'click',
      body:'在「设置 → Agent」点「重新检测」检查 Harness。「已找到」表示已定位到程序，登录状态仍需在对应智能体中确认。'},
    {id:'project',title:'添加本地项目',target:'agent-guide-project',side:'right',advance:'click',
      body:'点「项目」旁的 ＋，选择论文所在的本地文件夹。新对话会以这个文件夹为工作目录。示例不会访问你的文件。'},
    {id:'model',title:'选择模型和思考强度',target:['agent-guide-menu','agent-guide-model'],side:'left',
      body:'打开输入框下方的模型菜单，先选 Harness，再选模型和思考强度。发送前确认当前项目及权限。'},
    {id:'review',title:'核对工具审批和文件差异',target:'agent-guide-diff',side:'left',
      body:'收到工具请求时，先核对命令和工作目录再批准。点文件名展开差异，绿色为新增，红色为删除。'},
    {id:'bot',title:'创建自己的 Bot',target:'agent-guide-bot',side:'right',advance:'click',
      body:'点「Bots」旁的 ＋，填写名称和职责，再确认模型与权限。结束引导会回到原来的连接状态。'},
  ],
  topics:[
    {id:'workspace',title:'在 Orca 中查阅笔记',trigger:'agent-shared-open',steps:[
      {id:'enable', title:'选择共享技能',target:['agent-shared','shell-settings'],body:'在「设置 → Agent」展开「共享技能 · Orca 工作区」。选择工作区与技能目录，再核对文件路径。工作区中其他客户端也可能读取已启用的技能。'},
      {id:'lookup',title:'按需查阅 Note',target:['agent-shared','shell-settings'],body:'确认启用 yy-note-read 并新建对话，或复制单次查阅指令。说明要查的论文，要求附上出处。笔记片段可能发给所选模型。',
        diagram:['选择工作区','yy-note-read','新对话']},
    ]},
    {id:'native',title:'登录、模型与工具审批',practice,steps:[
      {id:'login',title:'确认 Harness 已就绪',target:'agent-guide-check',side:'right',body:'在本机完成 Codex 或 Claude Code 的登录，再到「设置 → Agent」重新检测。检测仅检查程序位置，账号状态由对应智能体确认。'},
      {id:'controls',title:'设置一次对话的运行方式',target:['agent-guide-menu','agent-guide-model'],side:'left',body:'在原生对话输入框下方打开模型菜单，先选 Harness，再选模型和思考强度。核对工具权限后再发消息。',
        diagram:['Harness','模型','思考强度','权限']},
    ]},
  ],
} satisfies TourGuide
