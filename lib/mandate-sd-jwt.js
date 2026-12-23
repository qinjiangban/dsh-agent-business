/**
 * UTP Mandate：SD-JWT + Key Binding JWT 形态。
 *
 * 依据：ut-protocol.com/specification/latest/protocol-core/identity-authorization
 *
 * 已实现：
 * - RFC 8785 JCS 规范化（JSON 可表示值）
 * - 兼容旧形态：JWS Detached Payload + ES256（header 含 alg/kid）
 * - SD-JWT 形态：签发 JWT 内嵌载荷 + `_sd` 摘要数组 + `_sd_alg=sha-256`，
 *   披露内容为 base64url(JCS([salt, claim_name, claim_value]))，摘要进 `_sd`
 * - 选择性披露：`presentSdJwt` 只展示指定 claim，其余保持不可见
 * - Key Binding JWT（kb-jwt）：`{ iat, aud, nonce, sd_hash }`，ES256 签名；验签时
 *   核对 sd_hash 与展示串、aud、nonce、iat 窗口
 * - 三类 vct：mandate.checkout.1 / mandate.payment.1 / mandate.operation.1
 * - checkout_jwt → checkout_hash → payment.transaction_id 同值绑定
 * - 规范错误码与验证顺序（新增 MANDATE_DISCLOSURE_INVALID / MANDATE_KB_INVALID）
 *
 * 仍未实现（不假装）：
 * - 远程证明 / TEE、PSP 侧令牌发行方校验
 * - 明文声明与披露内容同名冲突的检查已做，但未做 salt 复用检测之外的高级隐私审计
 *
 * @module dsh-agent-business/lib/mandate-sd-jwt
 */

import { createHash, randomBytes, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'

export const MANDATE_VCT = {
  checkout: 'mandate.checkout.1',
  payment: 'mandate.payment.1',
  operation: 'mandate.operation.1',
}

/** 规范错误码（identity-authorization 章） */
export const MANDATE_ERRORS = {
  REQUIRED: 'MANDATE_REQUIRED',
  INVALID_SIGNATURE: 'MANDATE_INVALID_SIGNATURE',
  EXPIRED: 'MANDATE_EXPIRED',
  SCOPE_MISMATCH: 'MANDATE_SCOPE_MISMATCH',
  CHAIN_BROKEN: 'MANDATE_CHAIN_BROKEN',
  DISCLOSURE_INVALID: 'MANDATE_DISCLOSURE_INVALID',
  KB_INVALID: 'MANDATE_KB_INVALID',
  MERCHANT_AUTHORIZATION_INVALID: 'MERCHANT_AUTHORIZATION_INVALID',
  MERCHANT_AUTHORIZATION_MISSING: 'MERCHANT_AUTHORIZATION_MISSING',
  AGENT_MISSING_KEY: 'AGENT_MISSING_KEY',
}

const b64url = (buf) => Buffer.from(buf).toString('base64url')
const b64urlDecode = (s) => Buffer.from(s, 'base64url')

/**
 * RFC 8785 JCS 规范化：对象键按 UTF-16 码元排序，无空白。
 * 只接受 JSON 可表示值（字符串/布尔/null/安全整数/数组/对象）。
 */
export function jcs(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('JCS 不接受非有限数字')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : jcs(v))).join(',')}]`
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(value[k])}`).join(',')}}`
}

/** checkout_hash = base64url(SHA-256(checkout_jwt))；Payment 的 transaction_id 取同一值。 */
export function checkoutHashOf(checkoutJwt) {
  return b64url(createHash('sha256').update(String(checkoutJwt), 'utf8').digest())
}

/** ES256 JWS Detached Payload：`<header>..<signature>`，载荷由调用方另行携带。 */
export function signDetachedJws(payload, privateKeyPem, kid) {
  const header = { alg: 'ES256', kid }
  const signingInput = `${b64url(jcs(header))}.${b64url(jcs(payload))}`
  const signature = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  })
  return `${b64url(jcs(header))}..${b64url(signature)}`
}

/** 验签：返回 { ok, reason? }，不抛异常。 */
export function verifyDetachedJws(jws, payload, publicKeyPem) {
  if (typeof jws !== 'string') return { ok: false, reason: 'jws-not-string' }
  const parts = jws.split('.')
  if (parts.length !== 3 || parts[1] !== '') return { ok: false, reason: 'not-detached-jws' }
  const [headerB64, , sigB64] = parts
  let header
  try {
    header = JSON.parse(b64urlDecode(headerB64).toString('utf8'))
  } catch {
    return { ok: false, reason: 'header-invalid' }
  }
  if (header.alg !== 'ES256') return { ok: false, reason: 'alg-not-es256' }
  const signingInput = `${headerB64}.${b64url(jcs(payload))}`
  try {
    const ok = cryptoVerify(
      'sha256',
      Buffer.from(signingInput, 'utf8'),
      { key: publicKeyPem, dsaEncoding: 'ieee-p1363' },
      b64urlDecode(sigB64)
    )
    return ok ? { ok: true, kid: header.kid } : { ok: false, reason: 'signature-mismatch' }
  } catch (err) {
    return { ok: false, reason: `verify-error: ${err.message}` }
  }
}

/** SD-JWT 披露内容摘要算法（规范固定值）。 */
export const SD_DIGEST_ALG = 'sha-256'

function parseB64urlJson(segment) {
  try {
    const v = JSON.parse(b64urlDecode(segment).toString('utf8'))
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

function signCompactJws(payload, privateKeyPem, kid, typ) {
  const header = typ ? { alg: 'ES256', kid, typ } : { alg: 'ES256', kid }
  const signingInput = `${b64url(jcs(header))}.${b64url(jcs(payload))}`
  const signature = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  })
  return `${b64url(jcs(header))}.${b64url(jcs(payload))}.${b64url(signature)}`
}

function verifyCompactJws(jws, publicKeyPem) {
  if (typeof jws !== 'string') return { ok: false, reason: 'jws-not-string' }
  const parts = jws.split('.')
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return { ok: false, reason: 'not-compact-jws' }
  const header = parseB64urlJson(parts[0])
  const payload = parseB64urlJson(parts[1])
  if (!header) return { ok: false, reason: 'header-invalid' }
  if (header.alg !== 'ES256') return { ok: false, reason: 'alg-not-es256' }
  if (!payload) return { ok: false, reason: 'payload-invalid' }
  try {
    const ok = cryptoVerify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      { key: publicKeyPem, dsaEncoding: 'ieee-p1363' },
      b64urlDecode(parts[2])
    )
    return ok ? { ok: true, header, payload } : { ok: false, reason: 'signature-mismatch' }
  } catch (err) {
    return { ok: false, reason: `verify-error: ${err.message}` }
  }
}

const sha256b64url = (text) => b64url(createHash('sha256').update(String(text), 'utf8').digest())

/** 单条披露内容的摘要：base64url(SHA-256(disclosure))。 */
export function sdDigestOf(disclosure) {
  return sha256b64url(disclosure)
}

/** 构造披露内容：base64url(JCS([salt, claim_name, claim_value]))。 */
export function makeDisclosure(name, value) {
  const salt = randomBytes(16).toString('base64url')
  return b64url(Buffer.from(jcs([salt, name, value]), 'utf8'))
}

/** 解析披露内容；格式非法返回 null。 */
export function parseDisclosure(encoded) {
  if (typeof encoded !== 'string' || encoded === '') return null
  try {
    const arr = JSON.parse(b64urlDecode(encoded).toString('utf8'))
    if (!Array.isArray(arr) || arr.length !== 3) return null
    const [salt, name, value] = arr
    if (typeof salt !== 'string' || salt === '' || typeof name !== 'string' || name === '') return null
    return { salt, name, value, encoded }
  } catch {
    return null
  }
}

/**
 * 签发 SD-JWT（持有人还没有时）。
 * 被列入 `disclose` 的 claim 不会出现在明文载荷里，而是以 `_sd` 摘要 + 披露串形式存在；
 * 其余字段保持明文（例如 vct / iat / exp 等校验必需字段）。
 *
 * @param {object} payload 完整声明（不修改入参）
 * @param {{ disclose?: string[], privateKeyPem: string, kid: string, typ?: string }} opts
 * @returns {{ ok: true, sd_jwt: string, jwt: string, disclosures: string[], payload: object } | { ok: false, reason: string }}
 */
export function makeSdJwt(payload, { disclose = [], privateKeyPem, kid, typ = 'sd+jwt' } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, reason: 'payload-not-object' }
  if (typeof privateKeyPem !== 'string' || privateKeyPem === '') return { ok: false, reason: 'missing-private-key' }
  const visible = { ...payload }
  const disclosures = []
  const digests = []
  for (const name of Array.isArray(disclose) ? disclose : []) {
    if (typeof name !== 'string' || name.startsWith('_') || !(name in visible)) continue
    const value = visible[name]
    delete visible[name]
    const disclosure = makeDisclosure(name, value)
    disclosures.push(disclosure)
    digests.push(sdDigestOf(disclosure))
  }
  if (digests.length > 0) {
    visible._sd = [...(Array.isArray(visible._sd) ? visible._sd : []), ...digests]
    visible._sd_alg = SD_DIGEST_ALG
  }
  const jwt = signCompactJws(visible, privateKeyPem, kid, typ)
  const sd_jwt = `${jwt}~${disclosures.join('~')}${disclosures.length > 0 ? '~' : ''}`
  return { ok: true, sd_jwt, jwt, disclosures, payload, visible }
}

function splitSdJwt(sdJwt) {
  if (typeof sdJwt !== 'string' || sdJwt === '') return null
  const parts = sdJwt.split('~')
  const jwt = parts.shift()
  if (!jwt || jwt.split('.').length !== 3) return null
  while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
  let kbJwt = null
  if (parts.length > 0 && parts[parts.length - 1].includes('.')) kbJwt = parts.pop()
  const disclosures = parts.filter((p) => p !== '')
  return { jwt, disclosures, kbJwt, presentation: `${[jwt, ...disclosures].join('~')}~` }
}

/**
 * 选择性披露：从签发的 SD-JWT 里挑出要展示的 claim；可选附加 Key Binding JWT。
 *
 * @param {string} sdJwt 签发时的 SD-JWT
 * @param {{ disclose?: string[], kb?: { aud: string, nonce: string, privateKeyPem: string, kid: string, iat?: number, now?: number } }} [opts]
 * @returns {{ ok: true, sd_jwt: string, disclosed: string[], kb_payload?: object } | { ok: false, reason: string, name?: string }}
 */
export function presentSdJwt(sdJwt, { disclose, kb } = {}) {
  const parsed = splitSdJwt(sdJwt)
  if (!parsed) return { ok: false, reason: 'malformed-sd-jwt' }
  const byName = new Map()
  for (const enc of parsed.disclosures) {
    const d = parseDisclosure(enc)
    if (!d) return { ok: false, reason: 'malformed-disclosure' }
    byName.set(d.name, d)
  }
  const names = Array.isArray(disclose) ? disclose : [...byName.keys()]
  const selected = []
  for (const name of names) {
    const d = byName.get(name)
    if (!d) return { ok: false, reason: `disclosure-not-found:${name}`, name }
    selected.push(d.encoded)
  }
  const presentation = `${[parsed.jwt, ...selected].join('~')}~`
  if (!kb) return { ok: true, sd_jwt: presentation, disclosed: names }
  if (typeof kb.aud !== 'string' || kb.aud === '' || typeof kb.nonce !== 'string' || kb.nonce === '') {
    return { ok: false, reason: 'kb-needs-aud-and-nonce' }
  }
  if (typeof kb.privateKeyPem !== 'string' || kb.privateKeyPem === '') return { ok: false, reason: 'kb-needs-private-key' }
  const iat = typeof kb.iat === 'number' ? kb.iat : Math.floor((kb.now ?? Date.now()) / 1000)
  const kbPayload = { iat, aud: kb.aud, nonce: kb.nonce, sd_hash: sha256b64url(presentation) }
  let kbJwt
  try {
    kbJwt = signCompactJws(kbPayload, kb.privateKeyPem, kb.kid, 'kb+jwt')
  } catch (err) {
    return { ok: false, reason: `kb-sign-failed:${err.message}` }
  }
  return { ok: true, sd_jwt: `${presentation}${kbJwt}`, disclosed: names, kb_payload: kbPayload }
}

/**
 * 验证 SD-JWT（并可验证 Key Binding JWT）。
 *
 * @param {string} sdJwt `<issuer-jwt>~<d1>~…~<kb-jwt?>` 或 `<issuer-jwt>~<d1>~…~`
 * @param {string} publicKeyPem 签发者（或 mandate 签发方）公钥
 * @param {{ kb?: { publicKeyPem?: string, aud?: string, nonce?: string, now?: number, maxAgeSeconds?: number, require?: boolean } }} [options]
 * @returns {{ ok: boolean, errors: Array<{code: string, message: string, details?: object}>, payload: object|null, claims: object|null, disclosed: string[], kb: { present: boolean, verified: boolean, aud?: string|null, nonce?: string|null, iat?: number|null } | null }}
 */
export function verifySdJwt(sdJwt, publicKeyPem, options = {}) {
  const errors = []
  const warnings = []
  const fail = (code, message, details) => errors.push({ code, message, details: details ?? {} })
  const out = () => ({ ok: false, errors, warnings, payload: null, claims: null, disclosed: [], kb: null })
  const parsed = splitSdJwt(sdJwt)
  if (!parsed) {
    fail(MANDATE_ERRORS.CHAIN_BROKEN, 'SD-JWT 格式非法')
    return out()
  }
  if (typeof publicKeyPem !== 'string' || publicKeyPem === '') {
    fail(MANDATE_ERRORS.AGENT_MISSING_KEY, '缺少 SD-JWT 验签公钥')
    return out()
  }
  const issuer = verifyCompactJws(parsed.jwt, publicKeyPem)
  if (!issuer.ok) {
    fail(MANDATE_ERRORS.INVALID_SIGNATURE, `SD-JWT 签发者验签失败：${issuer.reason}`)
    return out()
  }
  const payload = issuer.payload
  const claims = { ...payload }
  const digestList = Array.isArray(payload._sd) ? payload._sd : []
  if (digestList.length > 0 && payload._sd_alg !== SD_DIGEST_ALG) {
    fail(MANDATE_ERRORS.DISCLOSURE_INVALID, `SD-JWT 的 _sd_alg 必须为 ${SD_DIGEST_ALG}`, { actual: payload._sd_alg ?? null })
  }
  const seen = new Set()
  const disclosed = []
  for (const enc of parsed.disclosures) {
    const d = parseDisclosure(enc)
    if (!d) {
      fail(MANDATE_ERRORS.DISCLOSURE_INVALID, '披露内容格式非法')
      continue
    }
    const digest = sdDigestOf(enc)
    if (!digestList.includes(digest)) {
      fail(MANDATE_ERRORS.DISCLOSURE_INVALID, `披露内容（${d.name}）不在 _sd 摘要列表中`, { name: d.name })
      continue
    }
    if (seen.has(digest)) {
      fail(MANDATE_ERRORS.DISCLOSURE_INVALID, `重复的披露内容：${d.name}`, { name: d.name })
      continue
    }
    if (Object.prototype.hasOwnProperty.call(payload, d.name)) {
      fail(MANDATE_ERRORS.DISCLOSURE_INVALID, `披露内容与明文声明同名：${d.name}`, { name: d.name })
      continue
    }
    seen.add(digest)
    claims[d.name] = d.value
    disclosed.push(d.name)
  }

  const kbCfg = options.kb ?? null
  let kb = null
  if (parsed.kbJwt) {
    if (!kbCfg?.publicKeyPem) {
      if (kbCfg?.require === true) fail(MANDATE_ERRORS.KB_INVALID, 'SD-JWT 含 kb-jwt，但未提供 Key Binding 验签公钥')
      kb = { present: true, verified: false }
    } else {
      const before = errors.length
      const kbv = verifyCompactJws(parsed.kbJwt, kbCfg.publicKeyPem)
      if (!kbv.ok) fail(MANDATE_ERRORS.KB_INVALID, `kb-jwt 验签失败：${kbv.reason}`)
      else if (kbv.header.typ !== 'kb+jwt') fail(MANDATE_ERRORS.KB_INVALID, 'kb-jwt 的 typ 必须为 kb+jwt', { typ: kbv.header.typ ?? null })
      else {
        const p = kbv.payload
        if (p.sd_hash !== sha256b64url(parsed.presentation)) fail(MANDATE_ERRORS.KB_INVALID, 'kb-jwt 的 sd_hash 与展示串不一致')
        if (typeof kbCfg.aud === 'string' && p.aud !== kbCfg.aud) {
          fail(MANDATE_ERRORS.KB_INVALID, 'kb-jwt 的 aud 与期望不一致', { expected: kbCfg.aud, actual: p.aud ?? null })
        }
        if (typeof kbCfg.nonce === 'string' && p.nonce !== kbCfg.nonce) {
          fail(MANDATE_ERRORS.KB_INVALID, 'kb-jwt 的 nonce 与期望不一致', { expected: kbCfg.nonce, actual: p.nonce ?? null })
        }
        const nowS = Math.floor((kbCfg.now ?? Date.now()) / 1000)
        const maxAge = Number.isFinite(kbCfg.maxAgeSeconds) ? kbCfg.maxAgeSeconds : 300
        if (typeof p.iat !== 'number' || !Number.isFinite(p.iat)) fail(MANDATE_ERRORS.KB_INVALID, 'kb-jwt 缺少有效 iat')
        else if (p.iat > nowS + 60) fail(MANDATE_ERRORS.KB_INVALID, 'kb-jwt 的 iat 在未来', { iat: p.iat })
        else if (nowS - p.iat > maxAge) fail(MANDATE_ERRORS.KB_INVALID, 'kb-jwt 已超过有效窗口', { iat: p.iat, max_age_seconds: maxAge })
        kb = { present: true, verified: errors.length === before, aud: p.aud ?? null, nonce: p.nonce ?? null, iat: p.iat ?? null }
      }
    }
  } else if (kbCfg?.require === true) {
    fail(MANDATE_ERRORS.KB_INVALID, '要求 Key Binding，但 SD-JWT 不含 kb-jwt')
  }

  return { ok: errors.length === 0, errors, warnings, payload, claims, disclosed, kb }
}

const nowSec = (now = Date.now()) => Math.floor(now / 1000)

/**
 * 商家对订单对象签名（merchant_authorization 的简化形态：JWS Detached Payload）。
 * 规范要求签名覆盖订单业务内容；此处传入完整 order 对象。
 */
export function buildMerchantAuthorization(order, privateKeyPem, kid) {
  return signDetachedJws({ order }, privateKeyPem, kid)
}

/**
 * Checkout Mandate：买方对「商家已签的订单」的授权。
 * @param {{ checkout_jwt: string, cart?: object, privateKeyPem: string, kid: string, ttlSeconds?: number, now?: number }} input
 */
export function buildCheckoutMandate({ checkout_jwt, cart, privateKeyPem, kid, ttlSeconds = 900, now = Date.now(), disclose }) {
  const iat = nowSec(now)
  const payload = {
    vct: MANDATE_VCT.checkout,
    checkout_jwt,
    checkout_hash: checkoutHashOf(checkout_jwt),
    iat,
    exp: iat + ttlSeconds,
  }
  if (cart !== undefined) payload.cart = cart
  if (Array.isArray(disclose)) {
    const sd = makeSdJwt(payload, { disclose, privateKeyPem, kid, typ: 'sd+jwt' })
    return { mandate: sd.sd_jwt, payload, sd: sd.ok, disclosures: sd.disclosures ?? [] }
  }
  return { mandate: signDetachedJws(payload, privateKeyPem, kid), payload }
}

/**
 * Payment Mandate：绑定 checkout_hash 的支付授权。
 * @param {{ checkout_hash: string, payee: {id: string, name?: string}, amount: string, currency: string,
 *           instrument: {id: string, type: string, description?: string}, execution_date?: string,
 *           risk_data?: object, privateKeyPem: string, kid: string, ttlSeconds?: number, now?: number }} input
 */
export function buildPaymentMandate({
  checkout_hash,
  payee,
  amount,
  currency,
  instrument,
  execution_date,
  risk_data,
  privateKeyPem,
  kid,
  ttlSeconds = 900,
  now = Date.now(),
  disclose,
}) {
  const iat = nowSec(now)
  const payload = {
    vct: MANDATE_VCT.payment,
    transaction_id: checkout_hash,
    payee,
    payment_amount: { amount: String(amount), currency: String(currency).toUpperCase() },
    payment_instrument: instrument,
    iat,
    exp: iat + ttlSeconds,
  }
  if (execution_date) payload.execution_date = execution_date
  if (risk_data) payload.risk_data = risk_data
  if (Array.isArray(disclose)) {
    const sd = makeSdJwt(payload, { disclose, privateKeyPem, kid, typ: 'sd+jwt' })
    return { mandate: sd.sd_jwt, payload, sd: sd.ok, disclosures: sd.disclosures ?? [] }
  }
  return { mandate: signDetachedJws(payload, privateKeyPem, kid), payload }
}

/**
 * Operation Mandate：对单个操作的额外授权，约束只能收窄。
 * @param {{ operation: string, subject_ref: {type: string, id: string}, parent_mandate_refs?: string[],
 *           constraints?: object, privateKeyPem: string, kid: string, ttlSeconds?: number, now?: number }} input
 */
export function buildOperationMandate({
  operation,
  subject_ref,
  parent_mandate_refs = [],
  constraints = {},
  privateKeyPem,
  kid,
  ttlSeconds = 900,
  now = Date.now(),
  disclose,
}) {
  const iat = nowSec(now)
  const payload = {
    vct: MANDATE_VCT.operation,
    operation,
    subject_ref,
    parent_mandate_refs,
    constraints,
    iat,
    exp: iat + ttlSeconds,
  }
  if (Array.isArray(disclose)) {
    const sd = makeSdJwt(payload, { disclose, privateKeyPem, kid, typ: 'sd+jwt' })
    return { mandate: sd.sd_jwt, payload, sd: sd.ok, disclosures: sd.disclosures ?? [] }
  }
  return { mandate: signDetachedJws(payload, privateKeyPem, kid), payload }
}

/** 从 detached JWS 里取不到载荷，调用方必须自己传；这里只做形状校验。 */
export function assertDetachedShape(jws) {
  return typeof jws === 'string' && jws.split('.').length === 3 && jws.split('.')[1] === ''
}

/**
 * 校验 Mandate Chain（规范 8 步中的 1/2/4/5/6/7）。
 *
 * @param {{ checkout_mandate: string, checkout_payload: object, payment_mandate: string, payment_payload: object,
 *           operation_mandate?: string, operation_payload?: object }} chain
 * @param {{ merchant_id: string, amount: string, currency: string, operation?: string, now?: number }} expected
 * @param {{ checkoutPublicKey: string, paymentPublicKey?: string, operationPublicKey?: string }} keys
 */
export function verifyMandateChain(chain, expected, keys) {
  const errors = []
  const warnings = []
  const fail = (code, message, details) => errors.push({ code, message, details: details ?? {} })
  const now = expected.now ?? Date.now()
  const nowS = nowSec(now)

  // 1. 齐全性：支持两种 Mandate 载体
  //    - 旧形态：detached JWS + 外部 payload
  //    - SD-JWT：自包含串（含 `~`，可带 kb-jwt），payload 从披露内容重建
  if (!chain || typeof chain !== 'object') {
    return { ok: false, errors: [{ code: MANDATE_ERRORS.REQUIRED, message: '缺少 mandate chain', details: {} }], warnings, checkout_hash: null }
  }
  const isSd = (v) => typeof v === 'string' && v.includes('~')
  const checkoutSd = isSd(chain.checkout_mandate)
  const paymentSd = isSd(chain.payment_mandate)
  if (!chain.checkout_mandate || (!checkoutSd && !chain.checkout_payload)) {
    fail(MANDATE_ERRORS.REQUIRED, '缺少 Checkout Mandate')
  }
  if (!chain.payment_mandate || (!paymentSd && !chain.payment_payload)) {
    fail(MANDATE_ERRORS.REQUIRED, '缺少 Payment Mandate')
  }
  if (errors.length > 0) return { ok: false, errors, warnings, checkout_hash: null }

  const kbOptsOf = (kind) => {
    const key = keys?.[`${kind}KeyBindingKey`]
    if (!key) return expected.requireKeyBinding === true ? { missing: true } : undefined
    return {
      publicKeyPem: key,
      aud: expected.aud ?? expected.merchant_id,
      nonce: expected.nonce,
      now,
      maxAgeSeconds: expected.kbMaxAgeSeconds,
      require: expected.requireKeyBinding === true,
    }
  }
  const resolveSd = (mandate, publicKey, kind) => {
    const kb = kbOptsOf(kind)
    if (kb?.missing) {
      fail(MANDATE_ERRORS.AGENT_MISSING_KEY, `缺少 ${kind} Key Binding 验签公钥（${kind}KeyBindingKey）`)
      return null
    }
    const v = verifySdJwt(mandate, publicKey, { kb })
    if (!v.ok) {
      for (const e of v.errors) fail(e.code, `${kind === 'checkout' ? 'Checkout' : 'Payment'} ${e.message}`, e.details)
      return null
    }
    return v.claims
  }

  // 2. 验签
  let cp = chain.checkout_payload ?? null
  let pp = chain.payment_payload ?? null
  if (!keys?.checkoutPublicKey) {
    fail(MANDATE_ERRORS.AGENT_MISSING_KEY, '缺少验签公钥（checkoutPublicKey）')
  } else if (checkoutSd) {
    cp = resolveSd(chain.checkout_mandate, keys.checkoutPublicKey, 'checkout')
  } else {
    const c = verifyDetachedJws(chain.checkout_mandate, chain.checkout_payload, keys.checkoutPublicKey)
    if (!c.ok) fail(MANDATE_ERRORS.INVALID_SIGNATURE, `Checkout Mandate 验签失败：${c.reason}`)
  }
  const paymentKey = keys?.paymentPublicKey ?? keys?.checkoutPublicKey
  if (paymentKey) {
    if (paymentSd) {
      pp = resolveSd(chain.payment_mandate, paymentKey, 'payment')
    } else {
      const p = verifyDetachedJws(chain.payment_mandate, chain.payment_payload, paymentKey)
      if (!p.ok) fail(MANDATE_ERRORS.INVALID_SIGNATURE, `Payment Mandate 验签失败：${p.reason}`)
    }
  }
  if (expected.requireKeyBinding === true) {
    if (!checkoutSd) fail(MANDATE_ERRORS.KB_INVALID, '要求 Key Binding，但 Checkout Mandate 不是 SD-JWT 形态')
    if (!paymentSd) fail(MANDATE_ERRORS.KB_INVALID, '要求 Key Binding，但 Payment Mandate 不是 SD-JWT 形态')
  }
  if (errors.length > 0 || !cp || !pp) {
    return { ok: false, errors, warnings, checkout_hash: null }
  }

  // 3. vct 与结构
  if (cp.vct !== MANDATE_VCT.checkout) fail(MANDATE_ERRORS.CHAIN_BROKEN, `Checkout vct 必须为 ${MANDATE_VCT.checkout}`, { actual: cp.vct })
  if (pp.vct !== MANDATE_VCT.payment) fail(MANDATE_ERRORS.CHAIN_BROKEN, `Payment vct 必须为 ${MANDATE_VCT.payment}`, { actual: pp.vct })

  // 4. 绑定：checkout_hash 必须由 checkout_jwt 重算得出，且等于 payment.transaction_id
  const recomputed = checkoutHashOf(cp.checkout_jwt)
  if (cp.checkout_hash !== recomputed) {
    fail(MANDATE_ERRORS.CHAIN_BROKEN, 'Checkout Mandate 的 checkout_hash 与 checkout_jwt 不一致', {
      expected: recomputed,
      actual: cp.checkout_hash,
    })
  }
  if (pp.transaction_id !== cp.checkout_hash) {
    fail(MANDATE_ERRORS.CHAIN_BROKEN, 'Payment Mandate 未绑定同一 checkout_hash', {
      checkout_hash: cp.checkout_hash,
      actual: pp.transaction_id,
    })
  }

  // 4.1 商家签名（checkout_jwt / merchant_authorization）可选或强制校验
  if (keys?.merchantPublicKey) {
    if (!cp.checkout_jwt) {
      fail(MANDATE_ERRORS.MERCHANT_AUTHORIZATION_MISSING, '缺少 checkout_jwt（商家签名授权）')
    } else {
      const mRes = verifyCompactJws(cp.checkout_jwt, keys.merchantPublicKey)
      if (!mRes.ok) {
        fail(MANDATE_ERRORS.MERCHANT_AUTHORIZATION_INVALID, `checkout_jwt 商家签名校验失败：${mRes.reason}`)
      }
    }
  } else if (expected.requireMerchantSignature === true) {
    fail(MANDATE_ERRORS.MERCHANT_AUTHORIZATION_MISSING, '要求校验商家签名，但未配置 merchantPublicKey')
  }

  // 5. 条款一致：收款方、金额、币种
  if (!pp.payee || pp.payee.id !== expected.merchant_id) {
    fail(MANDATE_ERRORS.SCOPE_MISMATCH, 'Payment Mandate 的收款方不是当前商家', {
      expected: expected.merchant_id,
      actual: pp.payee?.id ?? null,
    })
  }
  if (String(pp.payment_amount?.amount ?? '') !== String(expected.amount ?? '')) {
    fail(MANDATE_ERRORS.SCOPE_MISMATCH, 'Payment Mandate 金额与订单不一致', {
      expected: String(expected.amount ?? ''),
      actual: pp.payment_amount?.amount ?? null,
    })
  }
  if (String(pp.payment_amount?.currency ?? '').toUpperCase() !== String(expected.currency ?? '').toUpperCase()) {
    fail(MANDATE_ERRORS.SCOPE_MISMATCH, 'Payment Mandate 币种与订单不一致', {
      expected: expected.currency ?? null,
      actual: pp.payment_amount?.currency ?? null,
    })
  }
  if (!pp.payment_instrument?.id || !pp.payment_instrument?.type) {
    fail(MANDATE_ERRORS.REQUIRED, 'Payment Mandate 缺少 payment_instrument{id,type}（令牌化后的支付工具）')
  }

  // 6. 时效
  for (const [name, p] of Object.entries({ checkout: cp, payment: pp })) {
    if (typeof p.exp !== 'number' || p.exp <= nowS) {
      fail(MANDATE_ERRORS.EXPIRED, `${name} Mandate 已过期或缺少 exp`, { exp: p.exp ?? null })
    }
    if (typeof p.iat !== 'number') fail(MANDATE_ERRORS.REQUIRED, `${name} Mandate 缺少 iat`)
  }

  // 7. Operation Mandate（可选）：操作一致性 + 约束只能收窄（同样支持 SD-JWT）
  if (chain.operation_mandate) {
    const opSd = isSd(chain.operation_mandate)
    const opKey = keys?.operationPublicKey ?? keys?.checkoutPublicKey
    let op = chain.operation_payload ?? null
    if (opSd) {
      if (!opKey) {
        fail(MANDATE_ERRORS.AGENT_MISSING_KEY, '缺少 Operation Mandate 验签公钥')
      } else {
        const kb = kbOptsOf('operation')
        const v = kb?.missing
          ? { ok: false, errors: [{ code: MANDATE_ERRORS.AGENT_MISSING_KEY, message: '缺少 operation Key Binding 验签公钥', details: {} }] }
          : verifySdJwt(chain.operation_mandate, opKey, { kb })
        if (!v.ok) for (const e of v.errors) fail(e.code, `Operation ${e.message}`, e.details)
        else op = v.claims
      }
    } else if (op && opKey) {
      const o = verifyDetachedJws(chain.operation_mandate, op, opKey)
      if (!o.ok) fail(MANDATE_ERRORS.INVALID_SIGNATURE, `Operation Mandate 验签失败：${o.reason}`)
    }
    if (op) {
      if (op.vct !== MANDATE_VCT.operation) fail(MANDATE_ERRORS.CHAIN_BROKEN, 'Operation Mandate vct 不匹配')
      if (expected.operation && op.operation !== expected.operation) {
        fail(MANDATE_ERRORS.SCOPE_MISMATCH, 'Operation Mandate 的 operation 与当前请求不一致', {
          expected: expected.operation,
          actual: op.operation,
        })
      }
      const max = op.constraints?.max_amount_effect
      if (max && max.amount !== undefined && max.amount !== null) {
        try {
          if (BigInt(String(max.amount)) < BigInt(String(expected.amount ?? '0'))) {
            fail(MANDATE_ERRORS.SCOPE_MISMATCH, '本次金额超出 Operation Mandate 的 max_amount_effect', {
              max: String(max.amount),
              amount: String(expected.amount ?? ''),
            })
          }
        } catch {
          fail(MANDATE_ERRORS.SCOPE_MISMATCH, 'Operation Mandate 的 max_amount_effect 不是合法整数', { max: max.amount })
        }
      }
      if (typeof op.exp !== 'number' || op.exp <= nowS) {
        fail(MANDATE_ERRORS.EXPIRED, 'Operation Mandate 已过期')
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checkout_hash: cp.checkout_hash ?? null,
    transaction_id: cp.checkout_hash ?? null,
  }
}
