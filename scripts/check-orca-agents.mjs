// Development only. Compare literal metadata without importing or executing Orca.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { catalog, catalogVersion } from '../backend/src/orca/agent-registry.mjs'

const source = resolve(process.argv[2] || join(import.meta.dirname, '../.cache/orca-web/upstream'))
const read = name => readFileSync(join(source, name), 'utf8')
const version = JSON.parse(read('package.json')).version
const file = 'src/shared/agent-launch/catalog/tui-agent-config.ts'
const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest)
const declarations = tree.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
const entries = declarations.find(d => d.name.text === 'TUI_AGENT_CONFIG_SOURCE')?.initializer
assert.ok(entries && ts.isObjectLiteralExpression(entries), '无法识别 Orca 目录结构，请核对源码')

function literal(node) {
  if (ts.isStringLiteral(node)) return node.text
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal)
  throw new Error('Orca 命令规则使用了非字面量，请人工核对')
}

const expected = {}
for (const row of entries.properties) {
  assert.ok(ts.isPropertyAssignment(row) && ts.isObjectLiteralExpression(row.initializer))
  const item = row.initializer
  function field(name) {
    const prop = item.properties.find(p => p.name?.text === name)
    return prop ? literal(prop.initializer) : []
  }
  expected[row.name.text] = [
    field('detectCmd'), field('detectCmdAliases'), field('detectRequiredCommands'), field('detectUnsupportedRuntimes'),
  ]
}
const actual = Object.fromEntries(catalog.map(a => [
  a.id, [a.command, a.aliases ?? [], a.required ?? [], a.unsupported ?? []],
]))
assert.deepEqual(actual, expected)
assert.equal(catalog.length, Object.keys(expected).length)
assert.equal(catalogVersion, version, '更新注册表的比对版本')
console.log('Orca v' + version + ' 与 YY 的 ' + catalog.length + ' 项 Agent 检测规则一致。')
