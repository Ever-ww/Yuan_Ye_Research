import type { TourGuide, TourStep } from '../../shared/tour'

const online = (panel: HTMLElement) => !!panel.querySelector('[data-guide="agent-online"]:not([hidden])')
const setup: TourStep = {
  id:'orca', title:'连接本机 Orca（可选）',
  body:'YY 会检查 Orca。按提示下载、安装或启动后台。首次连接需要你本人确认，配对后此浏览器可在本机执行命令。只想阅读时可以跳过。',
  target:['agent-start','agent-connect','agent-status'], advance:'agent:paired',
  skip:panel => online(panel) && !panel.querySelector('[data-guide="agent-connect"]')?.getClientRects().length,
  next:'暂时跳过',
}

export const guide = {
  description:'连接 Orca，与智能体协作',
  setup,
  steps:[
    {...setup, id:'start', title:'准备 Orca 服务', advance:'agent:ready', skip:online,
      alternate:{when:online, title:'Orca 服务已就绪', target:'agent-connect', next:'下一步',
        body:'本机 Orca 网页已打开。下一步查看浏览器连接方式。'},
      body:'使用下方的本机检测结果。Windows 可直接下载、安装并启动 Orca 后台。未配置时也可以先熟悉其他工作区。'},
    {id:'pair', title:'让这个浏览器连接 Orca', target:'agent-connect', advance:'agent:paired', skip:setup.skip,
      alternate:{when:panel=>!online(panel), target:['agent-start','agent-status'],
        body:'本机服务就绪后，顶部会提供连接按钮。可以先按提示准备 Orca，也可以直接看下一步。'},
      body:'已连接就直接继续。需要配对时点击「连接本机 Orca」，只授权自己的浏览器。提示隐藏后可从「插件 → Agent」重新显示。'},
    {id:'environment',title:'检查智能体环境',target:'shell-settings',advance:'click',
      body:'打开设置，选择 Agent 查看可用的 Harness。未找到时用「打开 Orca 桌面端」核对启动命令，并按对应智能体的提示登录。',
      diagram:['设置','Agent','重新检测']},
    {id:'project',title:'在项目中开启对话',body:'在 Orca 左侧添加本地项目。确认工作目录后新建聊天，在输入栏选择智能体、模型和思考强度。发送前检查用量与权限。',
      diagram:['项目 ＋','本地文件夹','新对话','选择模型']},
    {id:'review',title:'检查每次文件变更',body:'先让智能体说明计划。遇到审批时核对命令和目录，看到结果后展开变更文件检查差异，需要时回退并复核。',
      diagram:['工具请求','审批','查看 Diff','回退']},
    {id:'bot',title:'让 Bot 处理重复任务',body:'在 Orca 的 Bots 旁点 ＋，填写名称和职责，再选择模型与权限。用「设置 → 入门指南」查看如何为项目启用技能。',
      diagram:['Bots ＋','设置身份','确认创建']},
  ],
  topics:[
    {id:'workspace',title:'在 Orca 中查阅笔记',trigger:'agent-shared-open',steps:[
      {id:'enable', title:'选择共享技能',target:['agent-shared','shell-settings'],body:'在「设置 → Agent」展开「共享技能 · Orca 工作区」。选择工作区与技能目录，再核对文件路径。工作区中其他客户端也可能读取已启用的技能。'},
      {id:'lookup',title:'按需查阅 Note',target:'agent-shared',body:'确认启用 yy-note-read 并新建对话，或复制单次查阅指令。说明要查的论文，要求附上出处。笔记片段可能发给所选模型。',
        diagram:['选择工作区','yy-note-read','新对话']},
    ]},
    {id:'native',title:'登录、模型与工具审批',steps:[
      {id:'login',title:'确认 Harness 已就绪',target:['agent-checks','shell-settings'],body:'在本机完成 Codex 或 Claude Code 的登录，再到「设置 → Agent」重新检测。检测仅检查程序位置，账号状态由对应智能体确认。'},
      {id:'controls',title:'设置一次对话的运行方式',body:'在原生对话输入框下方打开模型菜单，先选 Harness，再选模型和思考强度。核对工具权限后再发消息。',
        diagram:['Harness','模型','思考强度','权限']},
    ]},
  ],
} satisfies TourGuide
