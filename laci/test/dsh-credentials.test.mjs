/**
 * DSH 凭据自动填充的回归测试。
 *
 * 这一组守的是同一个事故：provider 声明了 apiKeyEnv 但引用解析不到值，
 * DSH 会把整组模型静默隐藏。所以 refs 写入必须真的落盘、可被重新读回，
 * 并且绝不能破坏同一份文件里的其他内容（records、别的 refs、注释）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  PLACEHOLDER_KEY,
  credentialsFile,
  ensureRef,
  inspectRef,
  renderWithRef,
} from '../core/dsh-credentials.mjs'

function withTempHome(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laci-cred-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return fn(dir)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('renderWithRef: 空的 refs 段就地补齐', () => {
  const before = 'version: 1\nrefs:\n  OTHER: x\nrecords: {}\n'
  const after = renderWithRef(before, 'LACI_LOCAL_API_KEY', 'sk-laci-local')
  assert.match(after, /version: 1/)
  assert.match(after, /refs:\n  LACI_LOCAL_API_KEY: sk-laci-local\n  OTHER: x\n/)
  assert.match(after, /records: \{\}/, 'records 必须原样保留')
})

test('renderWithRef: 没有 refs 段时追加一个', () => {
  const after = renderWithRef('version: 1\n', 'LACI_LOCAL_API_KEY', 'sk-laci-local')
  assert.match(after, /^version: 1\nrefs:\n  LACI_LOCAL_API_KEY: sk-laci-local\n$/)
})

test('renderWithRef: 空文件给出最小合法结构', () => {
  assert.equal(renderWithRef('', 'K', 'v'), 'version: 1\nrefs:\n  K: v\n')
})

test('renderWithRef: refs: {} 展开成块', () => {
  const after = renderWithRef('version: 1\nrefs: {}\n', 'K', 'v')
  assert.match(after, /refs:\n  K: v/)
  assert.doesNotMatch(after, /refs: \{\}/)
})

test('renderWithRef: 保留 CRLF', () => {
  const after = renderWithRef('version: 1\r\nrefs:\r\n  A: b\r\n', 'K', 'v')
  assert.ok(after.includes('\r\n'), '必须保留 CRLF')
  assert.ok(!/[^\r]\n/.test(after), '不能混进裸 LF')
})

test('renderWithRef: 旧版扁平布局直接拒绝', () => {
  assert.throws(() => renderWithRef('SOME_KEY: sk-x\n', 'K', 'v'), /旧版扁平布局/)
})

test('renderWithRef: 坏 YAML 直接拒绝，不覆盖', () => {
  assert.throws(() => renderWithRef('version: 1\nrefs:\n\t bad: [\n', 'K', 'v'))
})

test('ensureRef: 缺文件时新建并写入', () => withTempHome((dir) => {
  const file = path.join(dir, '.credentials.yaml')
  assert.equal(fs.existsSync(file), false)
  const result = ensureRef('LACI_LOCAL_API_KEY')
  assert.equal(result.ok, true)
  assert.equal(result.changed, true)
  assert.equal(result.present, true)
  assert.equal(credentialsFile(), file)
  assert.match(fs.readFileSync(file, 'utf8'), /LACI_LOCAL_API_KEY: sk-laci-local/)
}))

test('ensureRef: 幂等，已有值不覆盖', () => withTempHome((dir) => {
  const file = path.join(dir, '.credentials.yaml')
  fs.writeFileSync(file, 'version: 1\nrefs:\n  LACI_LOCAL_API_KEY: sk-user-own\n', 'utf8')
  const result = ensureRef('LACI_LOCAL_API_KEY')
  assert.equal(result.ok, true)
  assert.equal(result.changed, false, '不该改写已有值')
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /sk-user-own/)
  assert.doesNotMatch(text, new RegExp(PLACEHOLDER_KEY))
}))

test('ensureRef: 空串视为没配，会补上', () => withTempHome((dir) => {
  const file = path.join(dir, '.credentials.yaml')
  fs.writeFileSync(file, 'version: 1\nrefs:\n  LACI_LOCAL_API_KEY: ""\n', 'utf8')
  assert.equal(inspectRef('LACI_LOCAL_API_KEY').present, false)
  const result = ensureRef('LACI_LOCAL_API_KEY')
  assert.equal(result.present, true)
}))

test('ensureRef: 不碰同一文件里的别的 refs 和 records', () => withTempHome((dir) => {
  const file = path.join(dir, '.credentials.yaml')
  fs.writeFileSync(file, [
    'version: 1',
    'records:',
    '  client-connection/browser-session:',
    '    kind: grant',
    '    payload:',
    '      secret: abc',
    'refs:',
    '  OTHER_API_KEY: sk-other',
    '',
  ].join('\n'), 'utf8')
  ensureRef('LACI_LOCAL_API_KEY')
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /secret: abc/)
  assert.match(text, /OTHER_API_KEY: sk-other/)
  assert.match(text, /LACI_LOCAL_API_KEY: sk-laci-local/)
}))

test('inspectRef: 凭据文件坏了时报错而不是静默', () => withTempHome((dir) => {
  const file = path.join(dir, '.credentials.yaml')
  fs.writeFileSync(file, 'version: 1\nrefs:\n\t bad: [\n', 'utf8')
  const result = inspectRef('LACI_LOCAL_API_KEY')
  assert.equal(result.present, false)
  assert.ok(result.error !== null)
}))
