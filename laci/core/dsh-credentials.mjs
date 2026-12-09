/**
 * DSH 凭据：把本地网关的占位 key 写进 DSH 自己的 credentials 存储。
 *
 * 为什么需要这个模块：
 *   DSH 的 llm-pi-ai 在 listModels() 里会先 resolveApiKey()；只要 provider 声明了
 *   apiKeyEnv 而该引用解析不到值，就抛 MISSING_CREDENTIAL，随后被捕获成空模型列表。
 *   buildModelCatalog 再用 models.length > 0 过滤，整组 provider 就从模型选择器里
 *   消失了 —— 不报错、不提示，纯静默隐藏。
 *
 *   所以「apiKeyEnv 只是占位、有没有都行」是错的：那个引用必须有值，
 *   否则整组本地模型永远不显示。
 *
 * 做法：
 *   控制台生成的 provider 指向本地网关，网关不校验 key，因此这里写入一个固定占位值。
 *   目标是 DSH 已在读的凭据文件（.credentials.yaml 的 refs 段），写完即生效，不用重启。
 *
 * 边界：
 *   - 只动 refs 段里我们那一个 key，不碰 records、不碰别的 refs。
 *   - 已有值不覆盖（用户可能填了自己的 key）。
 *   - 文件缺失/解析失败/无写权限时不抛，返回结构化原因交给界面提示；
 *     接入流程不能因为这一步而走不下去。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseDocument } from 'yaml'

/** 本地网关不校验鉴权，写这个值只是让引用"解析得到"。 */
export const PLACEHOLDER_KEY = 'sk-laci-local'

function safeExists(file) {
  try {
    return fs.existsSync(file)
  } catch {
    return false
  }
}

/**
 * DSH 凭据文件的候选位置。
 * DSH 的 credentials-local 默认读 $DSH_HOME/.credentials.yaml，DSH_HOME 缺省为
 * 用户目录下的 .dsh；环境里显式给了 DSH_HOME 就以它为准。
 * @returns {{file: string, exists: boolean}[]} 按优先级排序的候选。
 */
export function credentialsCandidates() {
  const profile = process.env.USERPROFILE || os.homedir()
  const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? path.resolve(process.env.DSH_HOME.trim())
    : path.join(profile, '.dsh')
  return [path.join(dshHome, '.credentials.yaml'), path.join(dshHome, 'credentials.yaml')]
    .map((file) => ({ file, exists: safeExists(file) }))
}

/**
 * 实际要写的文件：优先已存在的；都不存在就用第一个（新建它）。
 * @returns {string} 绝对路径。
 */
export function credentialsFile() {
  const list = credentialsCandidates()
  return (list.find((c) => c.exists) ?? list[0]).file
}

/**
 * 读出某个 ref 现在有没有值。
 * @param {string} ref - 凭据引用名，例如 LACI_LOCAL_API_KEY。
 * @returns {{file: string, present: boolean, error: string|null}}
 */
export function inspectRef(ref) {
  const file = credentialsFile()
  if (!safeExists(file)) return { file, present: false, error: null }
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    return { file, present: false, error: '读不了凭据文件：' + error.message }
  }
  try {
    const doc = parseDocument(text, { prettyErrors: true, uniqueKeys: true })
    if (doc.errors.length > 0) {
      return { file, present: false, error: '凭据文件不是合法 YAML：' + doc.errors[0].message }
    }
    const js = doc.toJS() ?? {}
    const refs = js && typeof js.refs === 'object' && js.refs !== null ? js.refs : {}
    const value = Object.hasOwn(refs, ref) ? refs[ref] : undefined
    return { file, present: typeof value === 'string' && value.trim() !== '', error: null }
  } catch (error) {
    return { file, present: false, error: '解析凭据文件失败：' + error.message }
  }
}

/**
 * 确保 refs 段里有这个引用且值非空；已有值不覆盖。
 * @param {string} ref - 凭据引用名。
 * @param {string} [value] - 要写入的占位值。
 * @returns {{ok: boolean, changed: boolean, file: string, present: boolean, reason?: string}}
 */
export function ensureRef(ref, value = PLACEHOLDER_KEY) {
  const file = credentialsFile()
  const current = inspectRef(ref)
  if (current.error !== null) {
    return { ok: false, changed: false, file, present: false, reason: current.error }
  }
  if (current.present) return { ok: true, changed: false, file, present: true }

  let text = ''
  if (safeExists(file)) {
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      return { ok: false, changed: false, file, present: false, reason: '读不了凭据文件：' + error.message }
    }
  }

  let next
  try {
    next = renderWithRef(text, ref, value)
  } catch (error) {
    return { ok: false, changed: false, file, present: false, reason: error.message }
  }

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, next, 'utf8')
  } catch (error) {
    return { ok: false, changed: false, file, present: false, reason: '写不了凭据文件（' + file + '）：' + error.message }
  }

  const after = inspectRef(ref)
  return {
    ok: after.present,
    changed: true,
    file,
    present: after.present,
    ...(after.present ? {} : { reason: after.error ?? '写完之后仍然读不到这个引用' })
  }
}

/**
 * 在一份凭据文本里补上引用，其余内容逐字保留。
 *
 * 有 refs: 段就在它下面插一行；没有就补一个；空文件按 version/refs 的最小合法结构新建。
 * 不重排、不改缩进、不碰 records。
 * @param {string} text - 原文件文本（可为空串）。
 * @param {string} ref - 引用名。
 * @param {string} value - 值。
 * @returns {string} 新文本。
 */
export function renderWithRef(text, ref, value) {
  const line = '  ' + ref + ': ' + value
  if (text === '') return 'version: 1\nrefs:\n' + line + '\n'

  const doc = parseDocument(text, { prettyErrors: true, uniqueKeys: true })
  if (doc.errors.length > 0) {
    throw new Error('凭据文件不是合法 YAML，不敢改：' + doc.errors[0].message)
  }
  const js = doc.toJS() ?? {}
  if (js && typeof js === 'object' && !Array.isArray(js) && !Object.hasOwn(js, 'version')) {
    throw new Error('凭据文件还是旧版扁平布局（缺 version: 1），请先让 DSH 升级它再重试')
  }

  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split('\n').map((l) => (eol === '\r\n' ? l.replace(/\r$/, '') : l))

  /* 同名 key 已经存在（典型是写了空串）就地换成有值的，不要新增一行：
     两行同名 key 在 YAML 里是重复键，读回来仍是空的那个。 */
  const existing = lines.findIndex((l) => l.trimStart().startsWith(ref + ':'))
  if (existing >= 0) {
    const indent = lines[existing].slice(0, lines[existing].length - lines[existing].trimStart().length)
    lines[existing] = indent + ref + ': ' + value
    return lines.join(eol)
  }

  const at = lines.findIndex((l) => l === 'refs:' || l === 'refs: {}')
  if (at >= 0) {
    if (lines[at] === 'refs: {}') lines[at] = 'refs:'
    lines.splice(at + 1, 0, line)
    return lines.join(eol)
  }

  const trimmed = text.replace(/\s*$/, '')
  return trimmed + eol + 'refs:' + eol + line + eol
}
