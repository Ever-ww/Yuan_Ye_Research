import type { TourGuide } from '../../shared/tour'

export function clearSample(panel: HTMLElement) {
  panel.querySelector('.ww-sample')?.dispatchEvent(new Event('write:clear-sample'))
}

export async function openSample(panel: HTMLElement) {
  const views = panel.querySelector<HTMLElement>('.ww-views')
  if (!views) throw Error('Write 尚未就绪，请稍后再试。')
  const { showSample } = await import('./sample')
  if (views.isConnected && !views.closest('[hidden]')) showSample(views)
}

const sampleOpen = (panel: HTMLElement) => !!panel.querySelector('.ww-views > .ww-sample')
const sampleAction = { label: '打开示例论文', run: openSample }

// Replaying a step or closing the example may leave a live editor underneath.
// Never direct a sample instruction at that project's controls or events.
const resumeSample = (body: string) => ({
  when: (panel: HTMLElement) => !sampleOpen(panel),
  target: 'write-example',
  action: { ...sampleAction, stay: true },
  body,
  advance: undefined,
  diagram: undefined,
})

export const guide = {
  description: '用 LaTeX 写论文，编译并预览 PDF',
  clearDemo: clearSample,
  steps: [
    {
      id: 'start', title: '在项目库开始写作', target: ['write-example', 'write-library'],
      body: '在「项目库」可以新建项目或导入 ZIP。也可以直接打开只读示例练习编译，示例不会进入项目库，也不会调用小编。',
      action: sampleAction, advance: 'write:sample-opened',
      alternate: {
        when: sampleOpen, title: '从当前示例开始', target: 'write-source-files',
        body: '只读示例已打开。点「下一步」查看这两个 LaTeX 文件。关闭示例后可回到原来的页面。',
        action: undefined, advance: undefined,
      },
    },
    {
      id: 'source', title: '找到论文的入口', target: 'write-source-files',
      alternate: resumeSample('示例论文由 main.tex 和章节文件组成。打开只读示例，看看主文件如何引用章节。'),
      body: '示例的 main.tex 是主文件。点另一个标签查看它引用的章节。在自己的项目里，点源码右上角的「…」管理文件和指定主文件。',
      advance: 'write:sample-file',
    },
    {
      id: 'engine', title: '选择本机编译器', target: 'write-engine',
      alternate: resumeSample('打开示例可查看本机已有的 LaTeX 编译器。即使没有安装编译器，也可以查看和下载示例源码。'),
      body: '英文示例可用 pdfLaTeX。中文和系统字体适合 XeLaTeX，LuaLaTeX 支持 Lua，Tectonic 需要本机缓存。未检测到编译器时，可按 TinyTeX 安装说明配置。',
    },
    {
      id: 'compile', title: '生成第一份 PDF', target: 'write-try-compile',
      alternate: resumeSample('打开示例后，手动点「编译示例」即可在临时目录生成 PDF。此操作不会编译或修改当前项目。'),
      body: '点「编译示例」在临时目录运行本机 LaTeX。成功后可预览和下载 PDF。暂时没有编译器也可跳过，先下载源码。',
      advance: 'write:sample-compiled',
    },
    {
      id: 'template', title: '把模板保存到本机', target: 'write-download',
      alternate: resumeSample('打开示例后，点「下载示例 ZIP」保存两个 LaTeX 文件。稍后可以从项目库导入这个压缩包。'),
      body: '下载 ZIP，再关闭示例。从项目库点「导入 ZIP」，预览文件并确认 main.tex，点击「导入并打开项目」后才会创建你的项目。',
      diagram: ['下载 ZIP', '导入 ZIP', '确认主文件'], advance: 'write:downloaded',
    },
  ],
  topics: [
    {
      id: 'project', title: '论文编辑与编译', trigger: 'write-layout',
      steps: [
        { id: 'layout', title: '切换写作布局', target: 'write-layout', advance: 'click',
          body: '初稿模式展开小编对话，适合从提纲起步。微调模式并排展示源码和 PDF，保留下面的小编输入框。' },
        { id: 'files', title: '管理多文件项目', target: 'write-files',
          body: '从这里切换章节、图片与参考文献。含有 documentclass 的入口通常是主文件。右击文件可设为主文件。' },
        { id: 'compile', title: '编译当前项目', target: 'write-compile', advance: 'write:compiled',
          body: '检查模板来源，确认信任后再编译。编译按钮右侧可切换引擎。源码有变更时，手动编译会保留一个版本。' },
        { id: 'issue', title: '查看编译日志', target: 'write-log',
          body: '点带文件名和行号的错误回到源码。找不到 .sty 或 .cls 时，先检查模板是否齐全，再按提示补装宏包。' },
        { id: 'tools', title: '插入表格与公式', target: 'write-inserts',
          body: '在源码中放好光标。用表格按钮编辑行列，用 Σ 预览公式并插入 LaTeX。' },
        { id: 'versions', title: '保留一个可恢复的版本', target: 'write-history',
          body: '自动保存只更新工作区。打开版本历史可手动保存快照、查看差异和恢复旧版。小编一次任务有修改时只留一个版本。' },
      ],
    },
    {
      id: 'editor', title: '用小编修改论文', trigger: 'write-quoted',
      steps: [
        { id: 'bot', title: '准备小编', target: ['write-create-bot', 'write-bot'],
          body: '连接 Orca 后点「创建小编」，检查配置并确认。首次发送会以当前论文目录开启项目对话，小编能在 Orca 授权范围内直接修改文件。',
          skip: panel => !panel.querySelector('.ww-project:not([hidden]) [data-guide="write-create-bot"]:not([hidden])') },
        { id: 'model', title: '选择写作配置', target: ['write-options', 'write-compose'],
          body: '在输入框下方选择 Harness、模型和思考强度。微调模式把三项合在一个按钮里。' },
        { id: 'quote', title: '把选段交给小编', target: ['write-quoted', 'write-editor'],
          body: '在源码或 PDF 选中文字，点「引用」后核对输入框上方的摘要。只想理解原文可点「翻译」，按 Read 的配置发送选段。' },
        { id: 'revise', title: '尝试一次局部修改', target: 'write-compose',
          body: '试写「精简引用的段落，保留公式。编译并检查日志，修复错误后再验证」。核对后手动发送，模型服务可能计费。' },
        { id: 'live', title: '观察与控制任务', target: ['write-live', 'write-bot'],
          body: '初稿模式点插头查看实时进度。工具审批或提问在输入框上方处理。运行时可排队，支持 Steer 时能补充当前任务，也可点击停止。' },
        { id: 'diff', title: '核对修改后再保留', target: ['write-review', 'write-history'],
          body: '完成后展开文件变更核对增删行。若之后没有其他编辑，可撤销本次任务。也可以在版本历史比较与恢复。' },
      ],
    },
    {
      id: 'resources', title: '项目技能和笔记', trigger: 'write-skill-picker',
      steps: [
        { id: 'skills', title: '只为当前论文启用技能', target: ['write-skill-picker', 'write-skills'],
          body: '在 Skills 广场下载后，先检查第三方指令和脚本，再勾选需要的技能。选择仅对当前项目生效，关闭后仍保留本机副本。' },
        { id: 'notes', title: '结合当前论文的思路', target: ['write-compose', 'write-skill-picker'],
          body: '关闭项目技能窗口后，可向小编发送「/yy-note-read 查阅本项目的思路，整理提纲」。内置技能按项目 ID 只读检索 Note，相关资料可能交给所选模型。' },
      ],
    },
  ],
} satisfies TourGuide
