import { readdir } from 'node:fs/promises'
import { win32 } from 'node:path'

// Match Orca's terminal Agent IDs (including entries not offered on Windows).
// Run scripts/check-orca-agents.mjs against the matching upstream checkout
// before adopting another release. Never import commands from a running server.
export const catalogVersion = '1.4.305'
function cli(id, name, options = {}) {
  return { id, name, command: id, args: ['--version'], ...options }
}

export const catalog = [
  cli('codex', 'Codex', { managed: 'bin/codex.exe', discover: vscodeCodex,
    locations: ['AppData/Local/Programs/OpenAI/Codex/bin'] }),
  cli('claude', 'Claude Code', { managed: 'claude.exe' }),
  cli('gemini', 'Gemini CLI'),
  cli('claude-agent-teams', 'Claude Agent Teams', { command: 'orca', aliases: ['orca-dev', 'orca-ide'],
    required: ['claude'], unsupported: ['win32', 'wsl'] }),
  cli('codebuddy', 'CodeBuddy', { aliases: ['cbc'] }),
  cli('openclaude', 'OpenClaude'),
  cli('autohand', 'Autohand Code'),
  cli('opencode', 'OpenCode'),
  cli('opencode2', 'OpenCode 2'),
  cli('mimo-code', 'MiMo Code', { command: 'mimo', locations: ['.mimocode/bin'] }),
  cli('minimax-code', 'MiniMax Code', { command: 'mcode' }),
  cli('pi', 'Pi'),
  cli('omp', 'OMP'),
  cli('qoder', 'Qoder CLI', { command: 'qodercli', aliases: ['qoder'] }),
  cli('qoder-cn', 'Qoder CLI China', { command: 'qoderclicn', aliases: ['qodercn'],
    locations: ['.qoder-cn/bin', '.qoder-cn/bin/qoderclicn'] }),
  cli('antigravity', 'Antigravity', { command: 'agy', locations: ['AppData/Local/agy/bin'] }),
  cli('aider', 'Aider'),
  cli('goose', 'Goose'),
  cli('amp', 'Amp'),
  cli('kilo', 'Kilocode', { locations: ['.kilo/bin'] }),
  cli('kiro', 'Kiro', { command: 'kiro-cli', locations: ['AppData/Local/Kiro-Cli'] }),
  cli('crush', 'Charm'),
  cli('aug', 'Auggie', { command: 'auggie' }),
  cli('cline', 'Cline'),
  cli('codebuff', 'Codebuff'),
  cli('freebuff', 'Freebuff'),
  cli('command-code', 'Command Code'),
  cli('continue', 'Continue', { command: 'cn' }),
  cli('cursor', 'Cursor', { command: 'cursor-agent' }),
  cli('droid', 'Droid'),
  cli('kimi', 'Kimi', { aliases: ['kimi-code'], locations: ['.kimi-code/bin'] }),
  cli('mistral-vibe', 'Mistral Vibe', { command: 'vibe', aliases: ['mistral-vibe'] }),
  cli('qwen-code', 'Qwen Code', { command: 'qwen', locations: ['AppData/Local/qwen-code/bin'] }),
  cli('rovo', 'Rovo Dev', { command: 'acli' }),
  cli('hermes', 'Hermes', { args: ['acp', '--version'], locations: ['.hermes/bin'] }),
  cli('openclaw', 'OpenClaw'),
  cli('copilot', 'GitHub Copilot'),
  cli('grok', 'Grok'),
  cli('devin', 'Devin', { locations: ['AppData/Local/devin/cli/bin'] }),
  cli('ante', 'Ante'),
  cli('trae', 'Trae', { command: 'traecli' }),
  cli('muse', 'Muse'),
  cli('zcode', 'ZCode'),
  cli('prime-agent', 'Prime Agent'),
  cli('dsh', 'DeepSeek Harness', { command: 'dsh-tui', aliases: ['dst'], required: ['dsh'],
    launcherOnly: true, locations: ['AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin'],
    installDirs: { LOCALAPPDATA: 'Programs/DeepSeek Harness/resources/runtime/cli/bin',
      ProgramFiles: 'DeepSeek Harness/resources/runtime/cli/bin' } }),
  cli('reasonix', 'Reasonix'),
  cli('jcode', 'Jcode'),
]

export function newestFirst(a, b) {
  return b.name.localeCompare(a.name, 'en', { numeric: true })
}

async function* vscodeCodex({ home, stat }) {
  if (!home || !['arm64', 'x64'].includes(process.arch)) return
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  for (const editor of ['.vscode', '.vscode-insiders']) {
    const root = win32.join(home, editor, 'extensions')
    try {
      if (!(await stat(root)).isDirectory()) continue
      const versions = await readdir(root, { withFileTypes: true })
      for (const entry of versions.filter(e => e.isDirectory() &&
        /^openai\.chatgpt-\d+(?:\.\d+){2,3}-win32-(x64|arm64)$/i.test(e.name) &&
        e.name.endsWith('-' + process.arch)).sort(newestFirst)) {
        yield win32.join(root, entry.name, 'bin', 'windows-' + arch, 'codex.exe')
      }
    } catch { /* Optional editor or inaccessible extensions directory. */ }
  }
}
