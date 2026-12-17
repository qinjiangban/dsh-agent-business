/**
 * 争议证据包（Evidence Bundle）：把散落的证据引用打成一个可校验、可归档、可提交仲裁的包。
 *
 * 结构：
 * - 规范证据项：{ ref, kind, sha256?, captured_at?, note? }
 * - bundle_hash = sha256:sha256(JCS(规范字段))，覆盖 bundle_id / 订单 / 争议 / 时间 / 创建者 / 证据项
 * - signature = sha256=HMAC-SHA256(secret, bundle_hash)（商家侧完整性签名，与 webhook 同密钥层级）
 *
 * 纪律：
 * - 只存"引用 + 可选内容哈希"，不把证据原文塞进账本或审计；
 * - 签名只证明"生成后未被改动 + 由持密钥方签发"，不证明证据内容本身真实——
 *   内容真实性仍需仲裁方按 ref 取原文并核对 sha256；
 * - 时间戳来自商家时钟，不是可信时间戳；需要更强证明时把 bundle_hash 送第三方存证。
 *
 * @module dsh-agent-business/lib/evidence-bundle
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { jcs } from './mandate-sd-jwt.js'
import { CODES, MerchantError } from './errors.js'

export const EVIDENCE_BUNDLE_SCHEMA = 'dsh-evidence-bundle/1.0'
export const EVIDENCE_KINDS = ['photo', 'video', 'document', 'log', 'receipt', 'chat', 'other']
export const MAX_EVIDENCE_ITEMS = 50
const SHA256_RE = /^[a-f0-9]{64}$/i
const BUNDLE_ID_RE = /^evb_[a-f0-9]{16}$/

/** 规范化单条证据项；非法时抛 MerchantError(EVIDENCE.INVALID)。 */
export function normalizeEvidenceItem(raw, index = 0) {
  const at = `#${index}`
  if (typeof raw === 'string') {
    const ref = raw.trim()
    if (!ref) throw new MerchantError(CODES.EVIDENCE_INVALID, `证据项 ${at} 引用为空`)
    return { ref, kind: 'other', sha256: null, captured_at: null, note: null }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MerchantError(CODES.EVIDENCE_INVALID, `证据项 ${at} 必须是引用字符串或对象`)
  }
  if (typeof raw.ref !== 'string' || raw.ref.trim() === '') {
    throw new MerchantError(CODES.EVIDENCE_INVALID, `证据项 ${at} 缺少非空 ref`)
  }
  const kind = raw.kind === undefined ? 'other' : raw.kind
  if (!EVIDENCE_KINDS.includes(kind)) {
    throw new MerchantError(CODES.EVIDENCE_INVALID, `证据项 ${at} 的 kind 必须是 ${EVIDENCE_KINDS.join('/')}`, { kind })
  }
  let sha256 = null
  if (raw.sha256 !== undefined && raw.sha256 !== null) {
    if (typeof raw.sha256 !== 'string' || !SHA256_RE.test(raw.sha256)) {
      throw new MerchantError(CODES.EVIDENCE_INVALID, `证据项 ${at} 的 sha256 必须是 64 位十六进制`)
    }
    sha256 = raw.sha256.toLowerCase()
  }
  let capturedAt = null
  if (raw.captured_at !== undefined && raw.captured_at !== null) {
    if (typeof raw.captured_at !== 'string' || raw.captured_at.trim() === '') {
      throw new MerchantError(CODES.EVIDENCE_INVALID, `证据项 ${at} 的 captured_at 必须是 ISO 时间字符串`)
    }
    capturedAt = raw.captured_at.trim()
  }
  let note = null
  if (raw.note !== undefined && raw.note !== null) {
    if (typeof raw.note !== 'string') throw new MerchantError(CODES.EVIDENCE_INVALID, `证据项 ${at} 的 note 必须是字符串`)
    note = raw.note.slice(0, 500)
  }
  return { ref: raw.ref.trim(), kind, sha256, captured_at: capturedAt, note }
}

/**
 * 合并 evidence_refs（字符串/对象数组，兼容旧参数）与 evidence_items（结构化数组）。
 * 按 ref + sha256 去重，保持输入顺序；超过上限截断。
 */
export function normalizeEvidenceItems({ evidence_refs = [], evidence_items = [] } = {}) {
  const list = [
    ...(Array.isArray(evidence_items) ? evidence_items : []),
    ...(Array.isArray(evidence_refs) ? evidence_refs : []),
  ]
  if (list.length === 0) return []
  const out = []
  const seen = new Set()
  for (let i = 0; i < list.length && out.length < MAX_EVIDENCE_ITEMS; i += 1) {
    const item = normalizeEvidenceItem(list[i], i)
    const key = `${item.ref}\u0000${item.sha256 ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/** 参与哈希/签名的规范字段（不含 hash 与 signature 本身）。 */
function canonicalInput(bundle) {
  return jcs({
    schema: bundle.schema,
    bundle_id: bundle.bundle_id,
    order_id: bundle.order_id,
    dispute_id: bundle.dispute_id ?? null,
    created_at: bundle.created_at,
    created_by: bundle.created_by ?? null,
    items: bundle.items ?? [],
  })
}

export function evidenceBundleHash(bundle) {
  return `sha256:${createHash('sha256').update(canonicalInput(bundle), 'utf8').digest('hex')}`
}

function signHash(hash, secret) {
  return `sha256=${createHmac('sha256', secret).update(hash, 'utf8').digest('hex')}`
}

/**
 * 构造证据包并签名。
 * @param {{ order_id: string, dispute_id?: string|null, evidence_refs?: unknown[], evidence_items?: unknown[],
 *           secret: string, merchant?: object, now?: number|string, created_by?: object|null }} input
 */
export function buildEvidenceBundle({
  order_id,
  dispute_id = null,
  evidence_refs = [],
  evidence_items = [],
  secret,
  merchant = null,
  now = Date.now(),
  created_by,
} = {}) {
  if (typeof order_id !== 'string' || order_id.trim() === '') {
    throw new MerchantError(CODES.EVIDENCE_INVALID, '证据包必须绑定 order_id')
  }
  if (typeof secret !== 'string' || secret === '') {
    throw new MerchantError(CODES.EVIDENCE_INVALID, '缺少证据包签名密钥')
  }
  const items = normalizeEvidenceItems({ evidence_refs, evidence_items })
  const iso = typeof now === 'string' ? now : new Date(now).toISOString()
  const by =
    created_by !== undefined
      ? created_by
      : {
          merchant_id: merchant?.merchant?.id ?? null,
          national_agent_id: merchant?.dsh?.identity?.code ?? null,
        }
  const base = {
    schema: EVIDENCE_BUNDLE_SCHEMA,
    bundle_id: `evb_${randomBytes(8).toString('hex')}`,
    order_id: order_id.trim(),
    dispute_id: dispute_id ?? null,
    created_at: iso,
    created_by: by,
    items,
    item_count: items.length,
  }
  const bundle_hash = evidenceBundleHash(base)
  return {
    ...base,
    bundle_hash,
    signature: { alg: 'HMAC-SHA256', value: signHash(bundle_hash, secret) },
  }
}

/** 校验证据包：字段哈希一致 + 签名一致（常量时间比较）。 */
export function verifyEvidenceBundle(bundle, secret) {
  if (!bundle || typeof bundle !== 'object' || bundle.schema !== EVIDENCE_BUNDLE_SCHEMA) {
    return { ok: false, reason: 'schema-mismatch' }
  }
  if (typeof bundle.bundle_id !== 'string' || !BUNDLE_ID_RE.test(bundle.bundle_id)) {
    return { ok: false, reason: 'bundle_id-invalid' }
  }
  if (typeof secret !== 'string' || secret === '') return { ok: false, reason: 'missing-secret' }
  let recomputed
  try {
    recomputed = evidenceBundleHash({ ...bundle, items: bundle.items ?? [] })
  } catch {
    return { ok: false, reason: 'canonicalization-failed' }
  }
  if (recomputed !== bundle.bundle_hash) return { ok: false, reason: 'hash-mismatch', computed_hash: recomputed }
  const expected = signHash(recomputed, secret)
  const provided = bundle.signature?.value
  if (typeof provided !== 'string') return { ok: false, reason: 'missing-signature' }
  const a = Buffer.from(expected)
  const b = Buffer.from(provided)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'signature-mismatch' }
  return { ok: true, bundle_hash: recomputed, item_count: Array.isArray(bundle.items) ? bundle.items.length : 0 }
}

/** 证据包落盘：`<dataDir>/evidence/<bundle_id>.json`，0600。写失败不影响争议登记。 */
export function writeEvidenceBundle(dataDir, bundle) {
  try {
    const dir = join(dataDir, 'evidence')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${bundle.bundle_id}.json`), JSON.stringify(bundle, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    })
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: err?.message ?? String(err) }
  }
}

/** 读取证据包文件；id 非法或不存在返回 null。 */
export function readEvidenceBundle(dataDir, bundleId) {
  if (typeof dataDir !== 'string' || !BUNDLE_ID_RE.test(String(bundleId ?? ''))) return null
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, 'evidence', `${bundleId}.json`), 'utf8'))
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}
