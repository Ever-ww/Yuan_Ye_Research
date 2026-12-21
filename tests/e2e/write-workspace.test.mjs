import { returningUser } from '../fixtures/returning-user.mjs'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile, unlink, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { createServer, preview } from 'vite'

const python = join('.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const figure = 'a-long-filename-for-testing-tab-overflow-示意图.png'
const png = 'frontend/src/assets/yy-logo.png'

async function checkFileTabs(page, view, button, shot) {
  const fileTabs = view.locator('.ww-filetabs')
  const image = view.locator('.ww-asset img')
  const openImage = async () => {
    await button('项目文件').click()
    const row = button('figures/' + figure)
    if (!await row.isVisible()) await button('figures').click()
    await row.click()
    await image.waitFor()
    await image.evaluate(img => img.decode())
  }
  await view.locator('.cm-content').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText('\n% saved before viewing the image')
  await openImage()
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.equal(await fileTabs.locator('.ww-tab').count(), 3)
  assert.ok(await view.locator('.ww-edit').isHidden())
  assert.ok(await button('保存源码').isDisabled())
  assert.ok(await button('公式编辑器').isHidden())
  const [download] = await Promise.all([page.waitForEvent('download'), button('下载图片').click()])
  assert.equal(download.suggestedFilename(), figure)
  assert.deepEqual(await readFile(await download.path()), await readFile(png))
  await shot('image-tab')
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 850 })
    await fileTabs.locator('.active').scrollIntoViewIfNeeded()
    assert.ok(await fileTabs.locator('.active').evaluate(tab => {
      const [label, close] = tab.querySelectorAll('button')
      const bounds = tab.getBoundingClientRect()
      const cross = close.getBoundingClientRect()
      return label.scrollWidth > label.clientWidth && label.getBoundingClientRect().right <= cross.left &&
        cross.right < bounds.right && cross.left > bounds.left && cross.width >= 22
    }), 'close button must stay inside its tab at ' + width)
    assert.ok(await button('下载图片').isVisible())
    assert.ok(await image.evaluate(img =>
      img.width > 0 && img.height > 0 && img.width <= img.parentElement.clientWidth && img.height <= img.parentElement.clientHeight))
  }
  await page.setViewportSize({ width: 1512, height: 945 })
  await openImage()
  assert.equal(await fileTabs.locator('.ww-tab').count(), 3)
  await page.reload()
  await button('Write').click()
  await image.waitFor()
  assert.equal(await fileTabs.locator('.active').innerText(), figure)
  await button('method.tex').click()
  await view.locator('.cm-content').getByText('saved before viewing the image', { exact: false }).first().waitFor()
  assert.ok(await button('保存源码').isEnabled())
  await button(figure).click()
  await image.waitFor()
  await button('关闭 figures/' + figure).click()
  await view.locator('.ww-edit').waitFor()
  assert.equal(await fileTabs.locator('.ww-tab').count(), 2)
  assert.ok(await button('下载图片').isHidden())
  await openImage()
  await button('关闭 sections/method.tex').click()
  await button('关闭 main.tex').click()
  await button('关闭 figures/' + figure).click()
  await view.locator('.ww-edit').waitFor()
  assert.equal(await fileTabs.locator('.active').innerText(), 'main.tex')
  await button('项目文件').click()
  await button('sections/method.tex').click()
  await view.locator('.cm-content').getByText('saved before viewing the image', { exact: false }).first().waitFor()
}

async function checkPdfLayout(page, view, button, shot) {
  const bot = view.locator('.ww-assistant')
  const grid = view.locator('.ww-grid')
  const bar = view.locator('.ww-topline')
  const row = view.getByRole('separator', { name: '调整上下高度' })
  const pdf = view.locator('.wp-preview')
  const left = await bot.boundingBox()
  const original = await pdf.boundingBox()
  const handle = await row.boundingBox()
  const header = await bar.boundingBox()
  const x = handle.x + handle.width / 2
  await page.mouse.move(x, handle.y + handle.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, header.y - 10, { steps: 6 })
  await page.mouse.up()
  assert.deepEqual(await bar.boundingBox(), header)
  assert.equal((await row.boundingBox()).y, header.y + header.height)
  assert.equal((await pdf.boundingBox()).y, header.y + header.height + handle.height)
  assert.ok(await view.locator('.ww-edit').isHidden())
  await shot('pdf-folded')
  await row.press('ArrowDown')
  assert.ok(await view.locator('.ww-edit').isVisible())
  await row.press('Home')
  await button('method.tex').click()
  await view.locator('.ww-edit').waitFor()
  assert.deepEqual(await pdf.boundingBox(), original)
  await button('放大预览').click()
  const bounds = await grid.boundingBox()
  assert.deepEqual(await pdf.boundingBox(), { ...original, y: bounds.y, height: bounds.height })
  assert.deepEqual(await bot.boundingBox(), left)
  assert.ok(await bar.isHidden())
  await shot('pdf-right')
  await page.keyboard.press('Escape')
  assert.deepEqual(await pdf.boundingBox(), original)
  await button('放大预览').click()
  await button('还原预览').click()
  assert.deepEqual(await pdf.boundingBox(), original)
  await button('微调模式').click()
  assert.equal((await pdf.boundingBox()).height, bounds.height)
  assert.ok(await button('放大预览').isHidden())
  await button('初稿模式').click()
}

const exampleSkill = Buffer.from('---\nname: example-skill\n---\nUse clear prose.')

async function manageFromSettings(page, button, projects) {
  await button('设置').click()
  const selector = page.getByLabel('选择设置页面')
  if ((await selector.inputValue()) !== 'write') await selector.selectOption({ label: 'Write' })
  const settings = page.getByRole('dialog', { name: 'YY 设置 Write' })
  if (projects) {
    const list = settings.getByRole('group', { name: '小编已启用技能' })
    const row = (label) => list.locator('.yy-bs-row').filter({ has: page.getByText(label, { exact: true }) })
    await row('Bot 自有').getByText('example-native', { exact: true }).waitFor()
    if (!projects.length) await list.getByText('暂无论文项目', { exact: true }).waitFor()
    for (const [paper, skill] of projects) {
      await row(paper).getByText(skill, { exact: true }).waitFor()
      assert.deepEqual(await row(paper).locator('.yy-bs-item').allTextContents(), [skill])
    }
  }
  await settings.getByRole('button', { name: '管理 Skills', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '管理 Skills', exact: true })
  await dialog.waitFor()
  return async () => {
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await settings.getByRole('button', { name: '关闭设置' }).click()
    await settings.waitFor({ state: 'hidden' })
  }
}

async function checkGlobalSkills({ page, button, shot, api }) {
  const library = page.locator('.ww-library')
  // Catalog browsing is isolated from user settings and from GitHub. The
  // existing local uploads, installation and project reuse below hit Write.
  const recommendations = [
    ['IEEE LaTeX 论文写作', 'demo/ieee-writing', 'ieee-latex-writer', 'SKILL.md', '论文写作'],
    ['LaTeX 模板写作', 'fixture/latex-paper', 'latex-paper-writer', 'latex-paper-writer/SKILL.md', 'LaTeX 排版'],
    ['科研绘图 · TikZ Scientific Figures', 'demo/tikz', 'tikz-scientific-figures', 'SKILL.md', '科研绘图'],
    ['动态引用推荐', 'fixture/updated-source', 'citations', 'nested/citations/SKILL.md', '引用管理'],
  ]
  const pinned = { commit: 'a'.repeat(40), branch: 'main', scope: 'research', stars: 14678 }
  const firstSource = {
    ...pinned, repo: 'demo/academic-research-skills', name: 'Academic Research', path: 'academic-pipeline/SKILL.md',
    license: 'CC-BY-NC-4.0', licenseStatus: 'identified', licensePath: 'LICENSE.md',
    id: 'e'.repeat(32),
  }
  const catalogs = recommendations.map(([name, repo, , path, category], i) => ({
    ...pinned, id: String(i).repeat(32), name, repo, path, category,
  }))
  let available = 'ready'
  const categories = new Set()
  await page.route('**/api/skills/catalog?**', route => {
    const params = new URL(route.request().url()).searchParams
    assert.equal(params.get('grouped'), 'true')
    assert.equal(params.get('sort'), 'research')
    const category = params.get('category')
    categories.add(category)
    if (available === 'offline') return route.fulfill({status:503, json:{detail:'disabled'}})
    const items = available === 'empty' ? [] : [firstSource, ...catalogs.filter(item => item.category === category)]
    return route.fulfill({json:{items}})
  })
  await page.route('**/api/skills/library/cancel', route => route.fulfill({json:{ok:true}}))
  await page.route('**/api/skills/library/github', (route) => {
    const { url, branch, commit, catalogId } = route.request().postDataJSON()
    const source = [...catalogs,firstSource].find(item => item.id === catalogId)
    assert.equal(commit, source.commit)
    assert.equal(branch, source.branch)
    assert.equal(url, 'https://github.com/' + source.repo)
    if (catalogId === firstSource.id) {
      const items = [
        { name: 'a-first-skill', path: 'a-first-skill/SKILL.md' },
        { name: 'academic-pipeline', path: 'academic-pipeline/SKILL.md' },
      ]
      return route.fulfill({ json: { token: 'browse', items } })
    }
    const [, , name, path] = recommendations.find(([, repo]) => url === 'https://github.com/' + repo)
    const items = [{ name: path === 'SKILL.md' ? path : name, path }]
    return route.fulfill({ json: { token: name, items } })
  })
  await page.route('**/api/skills/library/preview', (route) => {
    const { token, path } = route.request().postDataJSON()
    if (token !== 'browse') assert.ok(recommendations.some(([, , name, file]) => name === token && path === file))
    return route.fulfill({json:{
      name: token, files: ['SKILL.md'], text: 'Read before using', path, version: 'b'.repeat(64),
      ...(token === 'browse' && { origin: 'https://github.com/' + firstSource.repo, commit: firstSource.commit,
        license: 'CC-BY-NC-SA-4.0', licenseStatus: 'identified', licensePath: 'academic-pipeline/LICENSE' }),
      warnings: ['含脚本或可执行资源，请检查代码和依赖。'],
    }})
  })
  await library.getByRole('button', { name: '管理 Skills', exact: true }).click()
  assert.deepEqual(await api('/projects'), [])
  await page.getByText('推荐仓库', { exact: false }).waitFor()
  await shot('skills')
  const skills = page.getByRole('dialog', { name: '管理 Skills', exact: true })
  const frame = await skills.boundingBox()
  await skills.getByRole('link', { name: 'Academic Research' }).waitFor()
  assert.equal(await skills.getByRole('link', { name: 'Academic Research' }).count(), 1)
  assert.equal(await skills.getByRole('link').count(), recommendations.length + 1)
  assert.deepEqual(categories, new Set(recommendations.map(row => row[4])))
  await skills.getByText('★ 14.7k', {exact:true}).first().waitFor()
  await skills.getByText('请自行审查', {exact:false}).waitFor()
  await skills.locator('.ww-skill-recommendation .yy-skill-rights summary').filter({hasText:'CC-BY-NC-4.0 · 仅限非商用'}).waitFor()
  await skills.getByRole('button', { name: '浏览' }).first().click()
  await skills.getByRole('checkbox', { name: 'academic-pipeline' }).waitFor()
  assert.equal(await skills.getByRole('checkbox').first().getAttribute('aria-label'), 'academic-pipeline')
  await skills.locator('.yy-skill-rights summary').filter({hasText:'相同方式共享'}).waitFor()
  await skills.getByRole('button', {name:'预览',exact:true}).first().click()
  const rights = page.getByRole('dialog', {name:'browse',exact:true}).locator('.yy-skill-rights')
  await rights.locator('summary').filter({hasText:/CC-BY-NC-SA-4.0.*非商用.*相同方式共享/}).click()
  assert.equal(await rights.getByText('查看许可文件').getAttribute('href'),
    'https://github.com/'+firstSource.repo+'/blob/'+firstSource.commit+'/academic-pipeline/LICENSE')
  await page.keyboard.press('Escape')
  await rights.waitFor({ state:'hidden' })
  for (const [title, repo, name, path] of recommendations) {
    await button('从 GitHub 导入').click()
    const link = page.getByRole('link', { name: title, exact: true })
    assert.equal(await link.getAttribute('href'), 'https://github.com/' + repo)
    await skills.locator('.ww-row').filter({ has: link }).getByRole('button', { name: '浏览' }).click()
    await skills.getByRole('checkbox', { name, exact: true }).waitFor()
    await skills.getByText('1 个文件 · ' + path, { exact: true }).waitFor()
    await skills.getByText('含脚本或可执行资源', {exact:false}).waitFor()
    assert.equal(await skills.getByRole('checkbox', { checked: true }).count(), 0)
  }
  available = 'empty'
  await button('从 GitHub 导入').click()
  await skills.getByText('Skills 广场暂无写作相关推荐', {exact:false}).waitFor()
  assert.equal(await skills.getByRole('link').count(), 0)
  available = 'offline'
  await button('重新读取推荐').click()
  await skills.getByText('Skills 广场暂不可用', {exact:false}).waitFor()
  await page.route('**/api/write/skills/github', route => {
    assert.deepEqual(route.request().postDataJSON(),{url:'https://github.com/fixture/manual',branch:'feature'})
    return route.fulfill({json:{token:'manual',items:[{name:'manual',path:'manual/SKILL.md'}]}})
  })
  await skills.getByPlaceholder('https://github.com/作者/仓库').fill('https://github.com/fixture/manual')
  await skills.getByPlaceholder('分支或版本').fill('feature')
  await skills.getByRole('button', {name:'读取',exact:true}).click()
  await skills.getByRole('checkbox',{name:'manual',exact:true}).waitFor()
  available = 'ready'
  const drop = button('选择技能文件')
  let pickers = 0
  const picker = () => pickers++
  page.on('filechooser', picker)
  await button('已安装').click()
  await skills.getByText('技能库还没有技能').waitFor()
  assert.deepEqual(await skills.boundingBox(), frame)
  await shot('skills-installed')
  await button('本地上传').click()
  await drop.waitFor()
  assert.equal(pickers, 0)
  assert.deepEqual(await skills.boundingBox(), frame)
  await shot('skills-upload')
  const chooser = page.waitForEvent('filechooser')
  await drop.click()
  await (
    await chooser
  ).setFiles({
    name: 'SKILL.md',
    mimeType: 'text/markdown',
    buffer: exampleSkill,
  })
  const check = page.getByRole('checkbox', { name: 'SKILL.md' })
  await check.waitFor()
  assert.equal(pickers, 1)
  assert.deepEqual(await skills.boundingBox(), frame)
  assert.deepEqual(await api('/skills'), [])
  await check.check()
  await button('安装所选').click()
  await page.getByText('example-skill', { exact: true }).waitFor()
  const [first] = await api('/skills')
  assert.equal(first.name, 'example-skill')
  assert.deepEqual(await api('/projects'), [])
  assert.deepEqual(await skills.boundingBox(), frame)
  await button('已安装').press('ArrowRight')
  await page.getByText('推荐仓库', { exact: false }).waitFor()
  await page.setViewportSize({ width: 390, height: 820 })
  const smallFrame = await skills.boundingBox()
  await button('从 GitHub 导入').press('ArrowRight')
  await drop.waitFor()
  assert.deepEqual(await skills.boundingBox(), smallFrame)
  const drag = async (name, bytes) => {
    const dataTransfer = await page.evaluateHandle(
      ({ name, bytes }) => {
        const data = new DataTransfer()
        data.items.add(new File([new Uint8Array(bytes)], name))
        return data
      },
      { name, bytes: [...bytes] },
    )
    await drop.dispatchEvent('dragover', { dataTransfer })
    await drop.dispatchEvent('drop', { dataTransfer })
    await dataTransfer.dispose()
  }
  await drag('wrong.pdf', Buffer.from('wrong file'))
  await skills.getByText('请一次上传一个', { exact: false }).waitFor()
  const archive = execFileSync(python, [
    '-E',
    '-B',
    '-c',
    String.raw`import io,sys,zipfile
b=io.BytesIO()
with zipfile.ZipFile(b,"w") as z:
 for index in range(10):
  z.writestr(f"drawing-{index}/SKILL.md",f"---\nname: drawing-{index}\n---\nDraw a figure.")
 z.writestr("drawing-0/scripts/draw.py","raise AssertionError('never execute')")
 z.writestr("drawing-0/extra.txt","excluded file")
sys.stdout.buffer.write(b.getvalue())`,
  ])
  await drag('skills.zip', archive)
  const drawing = skills.getByRole('checkbox', { name: 'drawing-0' })
  await drawing.waitFor()
  assert.equal(pickers, 1)
  assert.deepEqual(await skills.boundingBox(), smallFrame)
  assert.equal(await skills.evaluate((el) => el.scrollWidth <= el.clientWidth), true)
  assert.equal(
    await skills
      .locator('.ww-skill-scroll')
      .evaluate((el) => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth),
    true,
  )
  await shot('skills-upload-mobile')
  await skills.getByRole('button', { name: '预览' }).first().click()
  await page.getByRole('dialog', { name: 'drawing-0' }).getByText('Draw a figure.', { exact: false }).waitFor()
  const preview = page.getByRole('dialog', {name:'drawing-0'})
  await preview.getByText('请自行审查', {exact:false}).waitFor()
  const reviews = []
  await page.route('**/api/skills/agent/review', route => {
    reviews.push(route.request().postDataJSON())
    return route.fulfill({json:{text:'审查完成，未执行脚本。'}})
  })
  await preview.getByRole('button', {name:'让小技审查'}).click()
  const review = page.getByRole('dialog', {name:'让小技审查'})
  const script = review.getByRole('checkbox', {name:'scripts/draw.py'})
  await script.check()
  assert.equal(reviews.length, 0)
  await review.getByRole('button', {name:'确认发送给小技'}).click()
  await review.getByText('审查完成，未执行脚本。').waitFor()
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0].confirm, true)
  const report = JSON.parse(reviews[0].content)
  assert.equal(report.name, 'drawing-0')
  assert.equal(report.excerpts.length, 1)
  assert.equal(report.excerpts[0].text, "raise AssertionError('never execute')")
  assert.ok(!reviews[0].content.includes('excluded file'))
  assert.deepEqual((await api('/skills')).map(s => s.name), ['example-skill'])
  await review.getByRole('button', {name:'关闭'}).click()
  await review.waitFor({state:'hidden'})
  await page.keyboard.press('Escape')
  await drawing.check()
  await skills.getByRole('checkbox', { name: 'drawing-1' }).check()
  await button('安装所选').click()
  await skills.getByRole('status').filter({ hasText: '已安装 drawing-0' }).waitFor()
  await skills.getByText('drawing-0', { exact: true }).waitFor()
  assert.deepEqual((await api('/skills')).map((s) => s.name).sort(), ['drawing-0', 'drawing-1', 'example-skill'])
  assert.deepEqual(await api('/projects'), [], 'installing skills should not create a project')
  await page.keyboard.press('Escape')
  await skills.waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 1512, height: 945 })

  // The same library must remain usable from another plugin with Write hidden.
  await button('Agent').click()
  await library.waitFor({ state: 'hidden' })
  const closeSettings = await manageFromSettings(page, button, [])
  const installed = (name) => skills.locator('.ww-row').filter({ has: page.getByText(name, { exact: true }) })
  await skills.getByText('example-skill', { exact: true }).waitFor()
  await shot('skills-settings')
  await installed('example-skill').getByRole('button', { name: '查看' }).click()
  await page
    .getByRole('dialog', { name: 'example-skill' })
    .getByText('Use clear prose.', { exact: false })
    .waitFor()
  await page.keyboard.press('Escape')
  const remove = installed('drawing-1').getByRole('button', { name: '卸载' })
  await remove.click()
  const confirm = page.getByRole('dialog', { name: '卸载 drawing-1' })
  await confirm.getByRole('button', { name: '取消' }).click()
  assert.equal((await api('/skills')).length, 3)
  await remove.click()
  await confirm.getByRole('button', { name: '卸载' }).click()
  await installed('drawing-1').waitFor({ state: 'detached' })
  assert.deepEqual((await api('/skills')).map((s) => s.name).sort(), ['drawing-0', 'example-skill'])
  assert.deepEqual(await api('/projects'), [])
  await closeSettings()
  page.off('filechooser', picker)
  await button('Write').click()
  await library.waitFor()
}

async function checkProjectSkills({ page, button, shot, api, firstPath, firstName }) {
  const skills = page.getByRole('dialog', { name: '项目 Skills', exact: true })
  const toggle = (checked, name = 'example-skill') => skills.getByRole('switch', { name, checked, exact: true })
  const current = async (path) => (await api(path + '/skills')).find((s) => s.name === 'example-skill')
  const imports = []
  const track = (req) => {
    if (/\/skills\/(github|upload|install|preview|remove)$/.test(req.url())) imports.push(req.url())
  }
  const open = async () => {
    await page.locator('[data-plugin="write"]').getByRole('button', { name:'Skills', exact:true }).click()
    await skills.getByRole('switch', { name: 'example-skill' }).waitFor()
    await skills.getByText('请自行审查', {exact:false}).waitFor()
    assert.equal(
      await skills
        .getByRole('button', { name: /从 GitHub 导入|本地上传|安装所选|卸载|检查更新|管理 Skills/ })
        .count(),
      0,
    )
    assert.equal(await skills.locator('input[type=file]').count(), 0)
  }
  const close = async () => {
    await page.keyboard.press('Escape')
    await skills.waitFor({ state: 'hidden' })
  }
  const row = skills.locator('.ww-row').filter({ has: page.getByRole('switch', { name: 'example-skill' }) })
  const preview = async (text) => {
    await row.getByRole('button', { name: '预览' }).click()
    await page.getByRole('dialog', { name: 'example-skill' }).getByText(text, { exact: false }).waitFor()
    await page.keyboard.press('Escape')
  }
  page.on('request', track)
  assert.deepEqual(await api(firstPath + '/skills'), [])
  await open()
  assert.equal(await skills.getByRole('switch', { checked: false }).count(), 2)
  await toggle(false).click()
  await toggle(true).waitFor()
  await toggle(false, 'drawing-0').click()
  await toggle(true, 'drawing-0').waitFor()
  await page.setViewportSize({ width: 390, height: 820 })
  const frame = await skills.boundingBox()
  await toggle(true).press('Space')
  await toggle(false).waitFor()
  await skills.getByText('已启用 1/12 项', { exact: false }).waitFor()
  assert.deepEqual(await skills.boundingBox(), frame)
  assert.ok(await skills.evaluate((node) => node.scrollWidth <= node.clientWidth))
  await shot('skills-toggle-mobile')
  await close()
  await shot('mobile')
  await page.setViewportSize({ width: 1512, height: 945 })
  const newPaper = async (name) => {
    await button('新建项目').click()
    await page.getByRole('dialog', { name: '新建项目' }).getByLabel('项目名称').fill(name)
    await button('创建并打开').click()
    await button('关闭 ' + name).waitFor()
    const project = (await api('/projects')).find((p) => p.name === name)
    return '/projects/' + project.id
  }
  const secondPath = await newPaper('技能复用测试')
  await open()
  await toggle(false, 'drawing-0').waitFor()
  await shot('skills-reusable')
  await preview('Use clear prose.')
  assert.deepEqual(await api(secondPath + '/skills'), [])
  await toggle(false).click()
  await toggle(true).waitFor()
  await shot('skills-shared')
  const original = await current(secondPath)
  assert.equal(original.enabled, true)
  assert.deepEqual(await current(firstPath), { ...original, enabled: false })
  assert.deepEqual(
    (await api(secondPath + '/skills')).map((s) => s.name),
    ['example-skill'],
  )
  await toggle(true).click()
  await toggle(false).waitFor()
  assert.equal((await current(secondPath)).enabled, false)
  await toggle(false).click()
  await toggle(true).waitFor()
  await close()
  await button('关闭 技能复用测试').click()
  await open()
  await toggle(false).waitFor()
  await toggle(true, 'drawing-0').waitFor()
  await toggle(false).click()
  await toggle(true).waitFor()
  assert.equal((await current(firstPath)).enabled, true)
  await toggle(true).click()
  await toggle(false).waitFor()
  await close()
  page.off('request', track)
  assert.deepEqual(imports, [], 'reusing and previewing a skill should not fetch or upload it again')

  // Read the real project bindings, including the paper whose tab is closed.
  const closeSettings = await manageFromSettings(page, button, [
    [firstName, 'drawing-0'],
    ['技能复用测试', 'example-skill'],
  ])
  // A new release enters the library only. Each paper keeps its selected revision and switch.
  const library = page.getByRole('dialog', { name: '管理 Skills', exact: true })
  // One paper using a release protects every copy, including the disabled copy in the other paper.
  const record = library.locator('.ww-row').filter({ has: page.getByText('example-skill', { exact: true }) })
  await record.getByRole('button', { name: '卸载' }).click()
  const blocked = page.waitForResponse('**/api/write/skills/remove')
  await page.getByRole('dialog', { name: '卸载 example-skill' }).getByRole('button', { name: '卸载' }).click()
  assert.equal((await blocked).status(), 409)
  await library.getByText('「技能复用测试」正在使用该版本', { exact: false }).waitFor()
  await shot('skills-in-use')
  assert.deepEqual(await current(firstPath), { ...original, enabled: false })
  assert.deepEqual(await current(secondPath), original)
  assert.equal((await api('/skills')).length, 2)
  const upload = async (buffer) => {
    await library.getByRole('button', { name: '本地上传' }).click()
    const chooser = page.waitForEvent('filechooser')
    await library.getByRole('button', { name: '选择技能文件' }).click()
    await (await chooser).setFiles({ name: 'SKILL.md', mimeType: 'text/markdown', buffer })
    await library.getByRole('checkbox', { name: 'SKILL.md' }).check()
    await library.getByRole('button', { name: '安装所选' }).click()
  }
  await upload(exampleSkill)
  await library.getByText('已安装此版本', { exact: false }).waitFor()
  assert.equal((await api('/skills')).length, 2)
  await upload(Buffer.concat([exampleSkill, Buffer.from(' Keep it short.')]))
  await library.getByText('已安装 example-skill', { exact: false }).waitFor()
  const releases = (await api('/skills')).filter((s) => s.name === 'example-skill')
  assert.equal(releases.length, 2)
  const newest = releases.find((s) => s.version !== original.version)
  assert.deepEqual(await current(firstPath), { ...original, enabled: false })
  assert.deepEqual(await current(secondPath), original)
  await closeSettings()

  page.on('request', track)
  await open()
  const version = skills.getByLabel('example-skill 版本', { exact: true })
  const confirm = page.getByRole('dialog', { name: '切换 example-skill 版本' })
  const finishSwitch = async (name) => {
    await confirm.getByRole('button', { name }).click()
    await skills.locator('.ww-list[aria-busy=true]').waitFor({ state: 'hidden' })
  }
  assert.equal(await version.inputValue(), original.version)
  assert.match(await version.innerText(), new RegExp(newest.version.slice(0, 8)))
  await shot('skills-versions')
  await version.selectOption(newest.version)
  await finishSwitch('取消')
  assert.equal(await version.inputValue(), original.version)
  assert.deepEqual(await current(firstPath), { ...original, enabled: false })
  await version.selectOption(newest.version)
  await finishSwitch('切换')
  await preview('Keep it short.')
  await toggle(false).waitFor()
  assert.equal((await current(firstPath)).version, newest.version)
  assert.equal((await current(firstPath)).enabled, false)
  assert.deepEqual(await current(secondPath), original)
  await version.selectOption(original.version)
  await finishSwitch('切换')
  await toggle(false).waitFor()
  assert.deepEqual(await current(firstPath), { ...original, enabled: false })
  await close()

  // On a new paper, choosing a version is a preview until the switch is turned on.
  const thirdPath = await newPaper('版本选择测试')
  await open()
  await version.selectOption(original.version)
  await preview('Use clear prose.')
  assert.deepEqual(await api(thirdPath + '/skills'), [])
  await toggle(false).click()
  await toggle(true).waitFor()
  assert.deepEqual(await current(thirdPath), original)
  await version.selectOption(newest.version)
  await finishSwitch('切换')
  await toggle(true).waitFor()
  assert.equal((await current(thirdPath)).version, newest.version)
  assert.equal((await current(thirdPath)).enabled, true)
  await toggle(true).click()
  await toggle(false).waitFor()
  await close()
  page.off('request', track)
  assert.deepEqual(imports, [], 'switching versions must use local packages')

  // Removing the disabled release clears only its references, leaving other versions usable.
  const finish = await manageFromSettings(page, button)
  const unused = record.filter({ hasText: newest.version.slice(0, 8) })
  await unused.getByRole('button', { name: '卸载' }).click()
  await page.getByRole('dialog', { name: '卸载 example-skill' }).getByRole('button', { name: '卸载' }).click()
  await unused.waitFor({ state: 'detached' })
  await record.filter({ hasText: original.version.slice(0, 8) }).waitFor()
  assert.deepEqual(await api(thirdPath + '/skills'), [])
  assert.deepEqual(await current(firstPath), { ...original, enabled: false })
  assert.deepEqual(await current(secondPath), original)
  await finish()
  await button('关闭 版本选择测试').click()
  await open()
  assert.equal(await version.count(), 0)
  await toggle(false).waitFor()
  await toggle(true, 'drawing-0').waitFor()
  await close()
}

async function checkNativeSync({page,view,editor,button,api,path,root,shot}) {
  const source = join(root,'sections','method.tex')
  const before = await readFile(source,'utf8')
  const addition = join(root,'sections','new.tex')
  await button('项目文件').click()
  await writeFile(source,before+'\n% NATIVE-EDIT\n')
  await writeFile(addition,'New section')
  await button('sections/new.tex').waitFor()
  assert.match(await editor.innerText(),/NATIVE-EDIT/)
  await unlink(addition)
  await button('sections/new.tex').waitFor({state:'detached'})
  await page.keyboard.press('Escape')
  // A compiler run on disk with no change to source revision must refresh PDF and log.
  if ((await api('/compilers')).engines.includes('pdflatex')) {
    const output = join(root,'.yy-build')
    await mkdir(output,{recursive:true})
    const sample = join(output,'preview.tex')
    await writeFile(sample,'\\documentclass{article}\n\\begin{document}\nNativeSyncTest\n\\end{document}\n')
    const engine = join(process.cwd(),'.cache','TinyTeX','bin','windows','pdflatex.exe')
    execFileSync(existsSync(engine) ? engine : 'pdflatex',
      ['-no-shell-escape','-jobname=main','-interaction=nonstopmode','preview.tex'],{cwd:output,windowsHide:true})
    await view.locator('.wp-text').getByText('NativeSyncTest',{exact:false}).first().waitFor({timeout:30000})
    await button('编译日志').click()
    await page.getByRole('dialog',{name:'编译日志'}).getByText('编译成功').waitFor()
    await page.keyboard.press('Escape')
  }
  const history = await api(path+'/history')
  // Simulate a Write restart with an unresolved task in the isolated project.
  execFileSync(python, ['-E','-B','-c',
    "import sys; from pathlib import Path; sys.path.insert(0,'backend/src'); " +
    "from write.store import Store; st=Store(Path(sys.argv[1])); st.begin_task(sys.argv[2],sys.argv[3])",
    dirname(dirname(root)),basename(root),(await api(path+'/sync')).project.revision])
  await button('结束记录').waitFor()
  assert.ok(await button('编译').isDisabled())
  await button('结束记录').click()
  await button('取消').click()
  assert.equal((await api(path+'/sync')).taskActive,true)
  // Both sides edit the same file, the agent writes twice.
  await editor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText('% LOCAL-DRAFT')
  await writeFile(source,before+'\n% NATIVE-PARTIAL\n')
  await button('对比与合并').waitFor()
  assert.ok(await button('对比与合并').isDisabled())
  const first = (await api(path+'/sync')).project.revision
  await writeFile(source,before+'\n% NATIVE-CONFLICT\n')
  await page.waitForResponse(async res => res.url().includes('/sync?') &&
    (await res.json()).project.revision !== first)
  assert.deepEqual(await api(path+'/history'), history)
  await button('结束记录').click()
  await button('确认结束记录').click()
  const changes = page.getByRole('dialog',{name:'小编的文件更改'})
  await changes.waitFor()
  assert.match(await changes.innerText(),/NATIVE-CONFLICT/)
  assert.doesNotMatch(await changes.innerText(),/NATIVE-PARTIAL/)
  assert.equal(await changes.getByRole('button',{name:'撤销本次任务'}).count(),0)
  await page.keyboard.press('Escape')
  await button('对比与合并').click()
  const merge = page.getByRole('dialog',{name:'对比与合并'})
  const remote = merge.getByLabel('磁盘内容（只读）')
  const local = merge.getByLabel('我的草稿（可编辑）')
  assert.match(await remote.inputValue(),/NATIVE-CONFLICT/)
  assert.match(await local.inputValue(),/LOCAL-DRAFT/)
  assert.doesNotMatch(await readFile(source,'utf8'),/LOCAL-DRAFT/)
  await shot('conflict')
  await local.fill(await remote.inputValue()+'% LOCAL-DRAFT')
  await button('保存合并结果').click()
  await button('确认保存').click()
  await merge.waitFor({state:'hidden'})
  assert.match(await readFile(source,'utf8'),/NATIVE-CONFLICT\n% LOCAL-DRAFT/)
  assert.equal((await api(path+'/history')).length,history.length+1)
}

async function checkTaskActions({page,view,button,path,api,root,shot}) {
  // Keep Orca disabled. A native project agent changes real files while the reply is pending.
  const filename = join(root,'sections','method.tex')
  const source = await readFile(filename,'utf8')
  const before = (await api(path+'/files')).project.revision
  const gate = Promise.withResolvers()
  const requests = []
  await page.route('**/api/write/assistant',route=>route.fulfill({json:{
    nativeWorkspace:true, turnControl:true, conversations:true, messageActions:true,
    agents:[{id:'codex',models:[]}],bots:[{name:'小编',id:'editor',agent:'codex',model:'default'}]
  }}))
  await page.route('**/api/write/projects/*/messages?*',route=>route.fulfill({json:[]}))
  await page.route('**/api/write/projects/*/conversations?*',route=>route.fulfill({json:[{id:'default',title:'写作'}]}))
  await page.route('**/api/write/projects/*/assistant',async route=>{
    requests.push(route.request().postDataJSON())
    const revision = await gate.promise
    return route.fulfill({contentType:'application/x-ndjson',body:JSON.stringify({
      done:true,text:'完成',files:['sections/method.tex'],before,revision,counts:{added:1,removed:1}
    })+'\n'})
  })
  await button('重新检测小编').click()
  await view.locator('.wa-intro strong').filter({hasText:'小编'}).waitFor()
  await page.getByRole('textbox',{name:'输入写作要求'}).fill('修订方法')
  const entered = page.waitForRequest('**/api/write/projects/*/assistant')
  await button('发送写作要求').click()
  await entered
  try {
    assert.ok(await button('编译').isDisabled())
    await writeFile(filename, source.replace('LOCAL-DRAFT','NATIVE-TURN'))
    await view.locator('.cm-content').getByText('NATIVE-TURN',{exact:false}).first().waitFor()
  } finally {
    gate.resolve((await api(path+'/sync')).project.revision)
  }
  await button('撤销').waitFor()
  await button('查看更改').click()
  const diff = page.getByRole('dialog',{name:'小编的文件更改'})
  await diff.getByText('sections/method.tex',{exact:false}).first().waitFor()
  assert.match(await diff.innerText(),/\+% NATIVE-TURN/)
  assert.match(await diff.innerText(),/−1/)
  assert.match(await diff.innerText(),/-[%] LOCAL-DRAFT/)
  await shot('task-diff')
  await button('撤销本次任务').click()
  await button('确认撤销').click()
  // Rebuilding the restored source uses the local editor's existing trust gate.
  if ((await api('/compilers')).engines.length) {
    await button('信任并编译').waitFor()
    await button('取消').click()
  }
  await diff.waitFor({state:'hidden'})
  assert.equal(await readFile(filename,'utf8'), source)
  assert.equal(requests.length,1)
  assert.equal(requests[0].revision,before)
}

async function checkEmptySources({page,view,editor,button,root}) {
  const method = join(root,'sections','method.tex')
  const main = join(root,'main.tex')
  await unlink(method)
  await unlink(main)
  await button('新建空白主文件').waitFor()
  assert.ok(await editor.isHidden())
  assert.equal(await editor.textContent(),'')
  await button('从历史恢复').click()
  await page.getByRole('dialog',{name:'版本历史'}).waitFor()
  await page.keyboard.press('Escape')
  await button('新建空白主文件').click()
  await editor.waitFor()
  assert.equal(await readFile(main,'utf8'),'')
  await editor.click()
  await page.keyboard.insertText('DRAFT-WHEN-REMOVED')
  await unlink(main)
  await button('对比与合并').waitFor()
  assert.match(await editor.innerText(),/DRAFT-WHEN-REMOVED/)
  await button('对比与合并').click()
  await button('恢复我的文件').click()
  await page.getByRole('dialog',{name:'对比与合并'}).waitFor({state:'hidden'})
  assert.equal(await readFile(main,'utf8'),'DRAFT-WHEN-REMOVED')
  assert.ok(await view.locator('.ww-conflict:visible').count()===0)
}

test(
  'Write 通过工作台使用独立后端，导入多文件、编辑引用、反向恢复、全局技能管理及项目复用与可选编译',
  {
    timeout: 120000,
    skip: !existsSync(python) && '请准备 Python 环境',
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'yy-write-ui-'))
    process.env.YY_WRITE_DATA = data
    process.env.YY_WRITE_PORT = '0'
    process.env.YY_WRITE_ORCA_DISABLED = '1'
    const listen = { host: '127.0.0.1', port: 0, strictPort: false, hmr: false }
    const server = process.env.YY_TEST_PREVIEW
      ? await preview({ preview: listen })
      : await createServer({ server: listen, cacheDir: join(data, 'vite'), logLevel: 'error' })
    if (!process.env.YY_TEST_PREVIEW) await server.listen()
    const origin = 'http://127.0.0.1:' + server.httpServer.address().port
    let browser
    t.after(async () => {
      await browser?.close()
      await server.close()
      await rm(data, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
    })
    browser = await chromium.launch({ executablePath: process.env.YY_TEST_CHROMIUM || undefined })
    const page = await browser.newPage({ viewport: { width: 1512, height: 945 }, serviceWorkers: 'block' })
    await returningUser(page)
    page.setDefaultTimeout(13000)
    const errors = []
    let translations = 0
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/*', (route) => {
      const r = route.request(),
        url = new URL(r.url()),
        path = url.pathname
      if (url.origin !== origin) {
        errors.push('external')
        return route.abort()
      }
      if (path === '/api/orca/status') return route.fulfill({ json: { available: false } })
      if (path === '/api/skills/library/bot-skills')
        return route.fulfill({
          json: { write: { state: 'ready', skills: ['example-native'], agentOnly: [], conflicts: [], unknown: [] } },
        })
      if (path === '/api/read/providers')
        return route.fulfill({
          json: [
            {
              name: '本机测试',
              id: 'libre',
              kind: 'engine',
              models: [],
              local: true,
              configured: true,
              revision: 'test',
            },
          ],
        })
      if (path === '/api/read/translate') {
        translations++
        return route.fulfill({ json: { text: '训练得到的相似度函数会对候选邻居进行排序。' } })
      }
      if (path.startsWith('/api/read/')) return route.abort()
      return route.continue()
    })
    const view = page.locator('.ww-project:visible'),
      editor = view.locator('.cm-content')
    const button = (name) => page.getByRole('button', { name, exact: true })
    const shot = async (name) => {
      if (process.env.YY_TEST_SHOTS) await page.screenshot({ path: '.cache/yy-write-' + name + '.png' })
    }
    const zip = execFileSync(python, [
      '-E',
      '-B',
      '-c',
      String.raw`import io,sys,zipfile
b=io.BytesIO()
with zipfile.ZipFile(b,"w") as z:
 z.writestr("tabr/main.tex",r"""\documentclass{article}
\usepackage{amsmath}
\usepackage{graphicx}
\title{Retrieval for Tabular Learning}
\author{Anonymous Authors}
\date{}
\begin{document}
\maketitle
\begin{abstract}
We study retrieval for tabular prediction. Our model augments each query with similar training examples.
\end{abstract}

\section{Introduction}
We retrieve the nearest training samples to enrich each query representation.
\input{sections/method}
\end{document}
""")
 z.writestr("tabr/sections/method.tex",r"""\section{Method}
A learned similarity function ranks candidate neighbors.
\begin{equation}
s(x,x_i) = h(x)^\top h(x_i).
\end{equation}""")
 z.writestr("tabr/references.bib","@book{example,title={Example}}")
 z.writestr("tabr/figures/README.md","Figures")
 z.write(sys.argv[2],"tabr/figures/"+sys.argv[1])
sys.stdout.buffer.write(b.getvalue())`,
      figure, png,
    ])
    try {
      await page.goto(origin)
      await button('Write').click()
      const api = async (p) => {
        const response = await page.request.get(origin + '/api/write' + p)
        assert.ok(response.ok(), 'GET ' + p + ' returned ' + response.status())
        return response.json()
      }
      await checkGlobalSkills({ page, button, shot, api })
      await page
        .locator('.ww-library input[type=file]')
        .setInputFiles({ name: 'TabR 论文.zip', mimeType: 'application/zip', buffer: zip })
      await button('导入并打开项目').waitFor()
      await shot('library')
      await button('导入并打开项目').click()
      await editor.getByText('We study retrieval', { exact: false }).first().waitFor()
      await button('微调模式').click()
      const [project] = await api('/projects')
      const path = '/projects/' + project.id
      const compilers = await api('/compilers')
      const created = await api(path + '/history')
      if (compilers.engines.includes('pdflatex')) {
        await button('编译').click()
        await button('信任并编译').click()
        await view.locator('.wp-text span').first().waitFor({ timeout: 50000 })
        assert.equal((await api(path + '/build')).ok, true)
        await view.locator('.wp-toolbar select').selectOption('page')
      }
      await shot('refine')
      await button('项目文件').click()
      await view.locator('.ww-tree').waitFor()
      await shot('tree')
      await button('sections/method.tex').click()
      await editor.getByText('A learned similarity', { exact: false }).first().waitFor()
      await editor.click()
      await page.keyboard.press('Control+Home')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Shift+End')
      await view.getByRole('button', { name: '引用', exact: true }).waitFor()
      assert.ok(await view.locator('.wa-quote').isHidden())
      assert.equal(translations, 0)
      await view.getByRole('button', { name: '引用', exact: true }).click()
      assert.match(await view.locator('.wa-quote').innerText(), /A learned similarity/)
      await button('初稿模式').click()
      if (compilers.engines.includes('pdflatex')) {
        await view.locator('.wp-toolbar select').selectOption('width')
        await view.locator('.wp-text span').first().waitFor()
      }
      await shot('draft')
      await button('取消引用').click()
      await checkFileTabs(page, view, button, shot)
      await checkPdfLayout(page, view, button, shot)
      await editor.click()
      await page.keyboard.press('Control+Home')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Shift+End')
      await view.getByRole('button', { name: '翻译', exact: true }).click()
      await view.getByText('训练得到的相似度函数会对候选邻居进行排序。', { exact: true }).waitFor()
      await shot('translate')
      await button('关闭翻译').click()
      assert.equal(translations, 1)
      assert.equal(await view.locator('.ww-translate').count(), 0)
      await editor.click()
      await page.keyboard.press('Control+End')
      await button('公式编辑器').click()
      const math = page.getByLabel('LaTeX 公式', { exact: true })
      await math.fill('x^2+y^2')
      await page.locator('.ww-equation .katex').waitFor()
      await shot('equation')
      await button('插入公式').click()
      await button('保存源码').click()
      await view.getByText('已保存', { exact: true }).waitFor()
      assert.match(await editor.innerText(), /x\^2\+y\^2/)
      await button('可视化表格').click()
      await page.locator('.ww-table input').nth(3).fill('Baseline')
      await page.getByLabel('表格标题（可选）').fill('Illustrative example')
      const values = ['88.2%', '1.2s', 'Retrieval', '90.4%', '1.4s']
      for (const [i, value] of values.entries()) await page.locator('.ww-table input').nth(4 + i).fill(value)
      await shot('table')
      await button('插入表格').click()
      await button('保存源码').click()
      await view.getByText('已保存', { exact: true }).waitFor()
      assert.deepEqual(await api(path + '/history'), created, 'autosave must not publish a version')
      await button('版本历史').click()
      assert.equal(await page.getByLabel('比较版本', {exact:true}).locator('option:checked').textContent(), '当前工作区')
      await button('保存快照').click()
      await page.getByLabel('快照名称').fill('第一次投稿')
      await page.getByRole('dialog',{name:'保存快照'}).getByRole('button',{name:'确定'}).click()
      await page.getByRole('dialog', { name: '版本历史' }).waitFor({state:'hidden'})
      const versions = await api(path + '/history')
      assert.equal(versions.length, created.length+1)
      assert.equal(versions[0].label, '第一次投稿')
      assert.ok((await editor.innerText()).includes('88.2\\%'))
      await button('版本历史').click()
      await page.getByLabel('历史版本', { exact: true }).selectOption(project.revision)
      await button('恢复左侧版本').click()
      await button('恢复').click()
      await page.getByRole('dialog', { name: '版本历史' }).waitFor({ state: 'hidden' })
      assert.doesNotMatch(await editor.innerText(), /Baseline/)
      await checkProjectSkills({ page, button, shot, api, firstPath: path, firstName: project.name })
      await page.route('**/api/write/projects/*/file', (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({ status: 409, json: { detail: '模拟冲突' } })
          : route.continue(),
      )
      await editor.click()
      await page.keyboard.press('Control+End')
      await page.keyboard.insertText(' KEEP-DRAFT')
      await page.keyboard.press('Control+s')
      await view.getByText('保存失败 · 保留草稿', { exact: true }).waitFor()
      page.once('dialog', (d) => d.accept())
      await page.reload()
      await button('Write').click()
      await button('恢复草稿').waitFor()
      await page.unroute('**/api/write/projects/*/file')
      await button('恢复草稿').click()
      await view.getByText('已保存', { exact: true }).waitFor()
      assert.match(await editor.innerText(), /KEEP-DRAFT/)
      if (compilers.engines.includes('pdflatex')) {
        await editor.click()
        await page.keyboard.press('Control+End')
        await page.keyboard.insertText('\n\\UndefinedForPreviewTest example text.\n')
        await button('编译').click()
        await button('信任并编译').click()
        await view.getByText('PDF 预览含排版错误').waitFor({ timeout: 50000 })
        await view.locator('.wp-text span').first().waitFor()
        assert.equal(await page.getByRole('dialog').count(), 0)
        const artifact = await api(path + '/build')
        assert.equal(artifact.ok, false)
        assert.equal(artifact.previewWithErrors, true)
        assert.equal(artifact.hasLastGood, true)
        await shot('preview-errors')
        await button('查看日志').click()
        await page.getByText('已生成预览，排版仍有错误').waitFor()
        const previous = page.getByRole('link', { name: '下载上次编译成功的 PDF' })
        const response = await page.request.get(origin + await previous.getAttribute('href'))
        assert.equal((await response.body()).subarray(0, 5).toString(), '%PDF-')
        await page.keyboard.press('Escape')
        await button('编译设置').click()
        await page.getByLabel('遇到首个错误时停止编译').check()
        await page.keyboard.press('Escape')
        await button('编译').click()
        await page.getByText('编译未通过', { exact: true }).waitFor({ timeout: 50000 })
        assert.ok(await view.locator('.wp-warning').isVisible())
        await page.keyboard.press('Escape')
        await button('关闭排版错误提示').click()
        assert.ok(await view.locator('.wp-warning').isHidden())
        await page.reload()
        await button('Write').click()
        await view.locator('.wp-text span').first().waitFor()
        assert.ok(await view.locator('.wp-warning').isHidden())
        await button('编译日志').click()
        await page.getByText('编译未通过', {exact:true}).waitFor()
        await page.keyboard.press('Escape')
      }
      await checkNativeSync({page, view, editor, button, api, path, root:join(data,'projects',project.id), shot})
      await checkTaskActions({page,view,button,path,api,root:join(data,'projects',project.id),shot})
      await checkEmptySources({page,view,editor,button,root:join(data,'projects',project.id)})
      assert.deepEqual(errors, [])
    } catch (error) {
      await shot('failed')
      console.log((await page.locator('body').innerText()).slice(-680), errors)
      throw error
    }
  },
)
