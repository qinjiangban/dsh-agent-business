/**
 * UTP Mandate：SD-JWT+kb 形态（简化实现）。
 *
 * 依据：ut-protocol.com/specification/latest/protocol-core/identity-authorization
 *
 * 已实现：
 * - RFC 8785 JCS 规范化（JSON 可表示值）
 * - JWS Detached Payload + ES256（header 含 alg/kid）
 * - 三类 vct：mandate.checkout.1 / mandate.payment.1 / mandate.operation.1
 * - checkout_jwt → checkout_hash → payment.transaction_id 同值绑定
 * - 规范错误码与验证顺序
 *
 * 未实现（不假装）：
 * - SD-JWT 选择性披露（`_sd` / `_sd_alg`）与 Key Binding JWT（kb-jwt）
 * - 远程证明 / TEE、PSP 侧令牌发行方校验
 * 因此对外的表述是「字段、绑定与签名对齐规范；选择性披露未实现」。
 *
 * @module dsh-agent-business/lib/mandate-sd-jwt
 */

import { createHash, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'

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
export function buildCheckoutMandate({ checkout_jwt, cart, privateKeyPem, kid, ttlSeconds = 900, now = Date.now() }) {
  const iat = nowSec(now)
  const payload = {
    vct: MANDATE_VCT.checkout,
    checkout_jwt,
    checkout_hash: checkoutHashOf(checkout_jwt),
    iat,
    exp: iat + ttlSeconds,
  }
  if (cart !== undefined) payload.cart = cart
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

  // 1. 齐全性
  if (!chain || typeof chain !== 'object') {
    return { ok: false, errors: [{ code: MANDATE_ERRORS.REQUIRED, message: '缺少 mandate chain', details: {} }], warnings, checkout_hash: null }
  }
  if (!chain.checkout_mandate || !chain.checkout_payload) {
    fail(MANDATE_ERRORS.REQUIRED, '缺少 Checkout Mandate')
  }
  if (!chain.payment_mandate || !chain.payment_payload) {
    fail(MANDATE_ERRORS.REQUIRED, '缺少 Payment Mandate')
  }
  if (errors.length > 0) return { ok: false, errors, warnings, checkout_hash: null }

  // 2. 验签
  if (!keys?.checkoutPublicKey) {
    fail(MANDATE_ERRORS.AGENT_MISSING_KEY, '缺少验签公钥（checkoutPublicKey）')
  } else {
    const c = verifyDetachedJws(chain.checkout_mandate, chain.checkout_payload, keys.checkoutPublicKey)
    if (!c.ok) fail(MANDATE_ERRORS.INVALID_SIGNATURE, `Checkout Mandate 验签失败：${c.reason}`)
  }
  const paymentKey = keys?.paymentPublicKey ?? keys?.checkoutPublicKey
  if (paymentKey) {
    const p = verifyDetachedJws(chain.payment_mandate, chain.payment_payload, paymentKey)
    if (!p.ok) fail(MANDATE_ERRORS.INVALID_SIGNATURE, `Payment Mandate 验签失败：${p.reason}`)
  }
  if (errors.length > 0) return { ok: false, errors, warnings, checkout_hash: null }

  const cp = chain.checkout_payload
  const pp = chain.payment_payload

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

  // 7. Operation Mandate（可选）：操作一致性 + 约束只能收窄
  if (chain.operation_mandate && chain.operation_payload) {
    const opKey = keys?.operationPublicKey ?? keys?.checkoutPublicKey
    if (opKey) {
      const o = verifyDetachedJws(chain.operation_mandate, chain.operation_payload, opKey)
      if (!o.ok) fail(MANDATE_ERRORS.INVALID_SIGNATURE, `Operation Mandate 验签失败：${o.reason}`)
    }
    const op = chain.operation_payload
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

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checkout_hash: cp.checkout_hash ?? null,
    transaction_id: cp.checkout_hash ?? null,
  }
}
