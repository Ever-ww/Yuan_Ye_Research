'use strict'

const { createHash } = require('node:crypto')
const path = require('node:path')

// History is an untrusted transport. Never forward a raw item, MCP argument
// object, approval, metadata, provider call ID or an arbitrary tool name.
const known = new Map([
  ['shell','shell'], ['shell_command','shell'], ['exec_command','shell'], ['bash','Bash'],
  ['powershell','PowerShell'], ['read','Read'], ['read_file','Read'], ['edit','Edit'],
  ['write','Write'], ['write_file','Write'], ['apply_patch','apply_patch'],
  ['grep','Grep'], ['glob','Glob'], ['list_dir','List'], ['diff','Diff'],
])
const states = new Map([['running','running'], ['completed','done'], ['failed','error']])
const hidden = '（已隐藏）'
const truncated = '…（已截断）'
const secret = /(?:api[-_ ]?key|authorization|auth[-_ ]?key|bearer|token|password|passwd|passphrase|secret|cookie|credential|[.-]env\b|\$env\b|printenv|process\.env|os\.environ|private[-_ ]?key|ssh[-_ ]?key|\.ssh\b|\.pem\b|id_rsa|orca:|#pairing|[?&](?:key|code|sig)=|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza)[\w-]+|(?:<|\b)(?:think(?:ing)?|reasoning)\b|密钥|密码|授权码|思维链)/i
// Do not treat every TeX line break (\\) or escaped regular expression as
// a UNC path. A UNC reference has a server and share separated by a slash.
const external = /(?:\.\.[\\/]|[a-z]:[\\/]|[\\/]{2}[\p{L}\d_.?-]+[\\/][\p{L}\d_.$-]|(?:^|[\s"'=(])[/~][^\s]|(?:^|[\s"'=(])%[\w]+%)/iu
const opaque = /\b[\w+/=-]{40,}\b/
const wrapper = /[a-z]:[\\/]+windows[\\/]+system32[\\/]+windowspowershell[\\/]+v1\.0[\\/]+powershell\.exe/gi
const compiler = /[a-z]:[\\/]{1,2}(?:[^\r\n'":|*?<>]{1,512}?[\\/]{1,2})?((?:pdflatex|latexmk|xelatex|lualatex|bibtex|tlmgr|kpsewhich|biber|synctex)\.exe)\b/gi
const clean = text => text.replace(/\x1b\[[\d;]*m/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')

function clip(text, limit, shortened) {
  if (!shortened && text.length <= limit) return text
  return text.slice(0, limit - truncated.length).toWellFormed() + truncated
}

function details(cwd, row, name) {
  const { body } = row
  const diff = body.kind === 'diff'
  const input = body.input
  const shell = ['shell','Bash','PowerShell'].includes(name)
  if (name === 'Tool' || (!diff && (!input || typeof input !== 'object'))) return {}
  if ((shell || input?.cwd !== undefined) && (typeof input?.cwd !== 'string' ||
      !path.isAbsolute(input.cwd) || path.relative(cwd, input.cwd))) return {}
  const paths = diff ? (body.paths ?? [body.path]) : [input.file_path ?? input.path]
  if (!shell && (!Array.isArray(paths) || !paths.length ||
      !paths.every(p => typeof p === 'string' && p.trim() && !/[\x00-\x1f]/.test(p)))) return {}
  const command = shell ? input.command : paths.join('\n')
  if (typeof command !== 'string' || !command.trim()) return {}
  // Only relative project paths are useful in the preview. Do not expose
  // another directory just because this process started in the project.
  const local = text => clean(text).replaceAll(cwd + path.sep, './')
    .replaceAll(cwd.replaceAll('\\','/') + '/', './')
  // The Codex adapter wraps PowerShell commands in an absolute system path,
  // sometimes JSON-escaped. Replace only this known launcher.
  const value = local(command).replace(wrapper, 'powershell.exe').replace(compiler, '$1')
  if (secret.test(value) || external.test(value) || opaque.test(value) ||
      /(?:^|[\s"'=(])\\[^\\\s]+\\/.test(value)) return {input:hidden}
  const fields = { input:clip(value, 1024, false) }
  const data = diff ? body.patch : body.output
  if (typeof data?.head !== 'string' || !data.head) return fields
  const preview = local(data.head)
  // Hiding the whole sensitive output also covers multi-line secret values.
  if (secret.test(preview)) fields.output = hidden
  else {
    // LaTeX logs frequently list system package paths between diagnostics.
    // Drop those lines but keep the useful compiler messages.
    const lines = preview.split('\n').map(line => external.test(line) || opaque.test(line) ? hidden : line)
    const output = lines.filter((line,i) => line !== hidden || lines[i - 1] !== hidden).join('\n')
    fields.output = clip(output, 3072, row.shortened || data.truncated)
  }
  return fields
}

function createToolReporter(cwd, emit) {
  // A task can produce many text-only updates between tool revisions.
  // Keep a bounded cache of signatures, never an extra copy of tool output.
  const seen = new Map()
  const processed = new WeakSet()
  let budget = 512 * 1024
  return row => {
    if (budget <= 0 || processed.has(row) || row.agentId != null || row.parentAgentId != null ||
        row.producerKind === 'background' || row.turnScope?.kind !== 'turn') return
    processed.add(row)
    const { body, itemId } = row
    const diff = body.kind === 'diff'
    const state = diff ? 'done' : body.kind === 'tool-call' && states.get(body.state)
    if (!state || typeof itemId !== 'string' || !itemId) return
    const id = createHash('sha256').update(itemId).digest('hex').slice(0, 24)
    const name = diff ? 'Diff' : known.get(String(body.name).toLowerCase()) ?? 'Tool'
    const frame = { id, name, state, ...details(cwd, row, name) }
    const encoded = JSON.stringify(frame)
    const signature = createHash('sha256').update(encoded).digest('hex')
    const last = seen.get(id)
    if (last?.signature === signature || (last?.finished && state === 'running')) return
    seen.set(id, { signature, finished:state !== 'running' })
    budget -= Buffer.byteLength(encoded)
    emit(frame)
  }
}

module.exports = { createToolReporter }
