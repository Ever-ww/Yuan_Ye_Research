import type { TourStep } from '../../shared/tour'

// A self-contained example. Visiting this story never activates a plugin,
// uploads a PDF, creates a conversation or requests a provider.
export type Scene = TourStep & { module: string; example: string; caption: string }

export const workflow: Scene[] = [
  { id:'paper', module:'Read', title:'导入一篇论文', body:'在文献库上传 PDF，双击文件开始阅读。Read 入门引导里可以直接打开这篇示例。',
    caption:'文献库  /  示例论文.pdf', example:'Sparse Attention for Long Sequences\n\nSparse attention reduces the cost of processing long sequences.', next:'查看译文' },
  { id:'translate', module:'Read', title:'让小译对照翻译', body:'选中英文，在翻译栏选择「大语言模型 → Orca · 小译」。同篇论文可沿用术语。本页展示预设译文。',
    caption:'小译  ·  英语 → 简体中文', example:'Sparse attention reduces the cost of processing long sequences.\n\n稀疏注意力降低了处理长序列的成本。', next:'追问小释' },
  { id:'explain', module:'Read', title:'问清楚一个概念', body:'在选区菜单中点「问一问小释」，可以接着追问，再回到原文核对。',
    caption:'问  ·  为什么成本更低？',example:'小释\n每个词只与一部分位置计算注意力，减少了需要比较的词对。实际收益还取决于连接方式和实现。',next:'记录想法' },
  { id:'note', module:'Note', title:'把想法带回笔记库', body:'选区点「记笔记」，输入想法后保存。真实论文的笔记按篇归档。示例演练单独保存于当前界面。',
    caption:'个人笔记 / Read个人笔记 / 示例论文.md',example:'第 1 页  ·  Sparse attention…\n\n我的想法\n固定序列长度，比较局部窗口和全连接注意力的耗时。',next:'查看关联' },
  { id:'wiki', module:'Note', title:'用小记串联研究线索',body:'选择是否订阅 Read 新论文。小记可整理摘要、引用和 Wiki。手写笔记需点名才查阅。',
    caption:'小记  ·  知识关联',example:'论文  /  稀疏注意力\n    ↳ 方法  /  局部窗口\n    ↳ 引用  /  原始论文',next:'寻找绘图技能' },
  { id:'find', module:'Skills', title:'请小技推荐科研技能',body:'告诉小技你的目标，查看推荐的技能说明。下载前检查脚本、文件权限和外部请求，小技审查不能保证安全。',
    caption:'小技  ·  搜索需求',example:'“我需要一张可放进 LaTeX 的耗时对比图。”\n\n示例推荐  ·  TikZ / PGFPlots 科研绘图',next:'选择项目技能' },
  { id:'enable', module:'Write',title:'仅在需要的论文中启用', body:'下载后默认关闭。在 Write 项目中打开 Skills，核对版本并选择启用。其他项目不会跟着开启。',
    caption:'项目技能  /  稀疏注意力实验', example:'✓   科研绘图   ·   本项目启用\n○   文献综述   ·   未启用',next:'开始写作' },
  { id:'compose', module:'Write', title:'结合研究记录写作',body:'引用需要修改的源码，要求小编查阅当前项目的「思路」。明确实验条件，避免生成没有依据的结果。',
    caption:'小编  ·  写作要求',example:'查阅 Note 中本项目的实验设计思路，写出实验设置。保留待测数据为空，并注明来源。',next:'检查改动' },
  { id:'compile', module:'Write', title:'编译并核对修改', body:'查看本轮差异和编译日志，确认 PDF 无误。需要回退时，先检查版本历史或使用任务撤销。',
    caption:'main.tex  ·  +1  −1',example:'−  Compare the two methods.\n+  Compare runtime at a fixed sequence length.\n\n✓  PDF 编译通过',next:'查看科研日记' },
  { id:'journal', module:'Note',title:'回顾当天的研究进展', body:'每日总结可选。启用后小记会读取当天的 Orca 聊天，按天更新 Agent 日记。可在小记自动化里修改时间或关闭。',
    caption:'个人笔记 / Agent日记 / 示例日记.md', example:'今天  ·  设计注意力对比实验\n\n已完成  阅读论文、整理思路、编译实验设置。\n下一步  在相同设备上记录实际耗时。' },
]
