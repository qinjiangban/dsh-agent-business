/**
 * 微信支付 API v3 轨道适配器（可选，零外部依赖）—— 商家侧 Native 扫码支付。
 *
 * 适用场景：
 *   1. 人类买家在购物卡页/电脑端扫码付款（POST /v3/pay/transactions/native 返回 code_url）；
 *   2. 主动查单（GET /v3/pay/transactions/out-trade-no/{out_trade_no}?mchid={mchid}）；
 *   3. 异步通知验签（Wechatpay-Signature，RSA-SHA256）+ AES-256-GCM 解密 + 事件归一化。
 *
 * 约束：
 * - 仅使用 Node.js 内置 node:crypto 与 fetch，不引入微信支付 SDK；
 * - 密钥（商户私钥、APIv3 密钥、平台证书/公钥）一律走 env:// 引用，绝不写入 merchant.json；
 * - 微信支付无公开沙箱，真实收款须商户签约开通 Native 支付并实测回调。
 *
 * @module dsh-agent-business/lib/wechatpay
 */

import { createDecipheriv, createSign, createVerify, randomBytes } from 'node:crypto'
import { toCents, fromCents } from './money.js'

export const WECHAT_GATEWAY = 'https://api.mch.weixin.qq.com'
export const NATIVE_PAY_PATH = '/v3/pay/transactions/native'
export const REFUND_PATH = '/v3/refund/domestic/refunds'

/** 解析 env://VAR 引用；未设置时抛错（不静默降级）。 */
export function resolveSecretRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) throw new Error('缺少密钥引用')
  if (!ref.startsWith('env://')) throw new Error(`不支持的密钥引用格式：${ref.split(':')[0]}://（只允许 env://）`)
  const name = ref.slice('env://'.length)
  const value = process.env[name]
  if (!value) throw new Error(`环境变量 ${name} 未设置`)
  return value.replace(/\\n/g, '\n')
}

/** 从 rail.config 读取微信支付配置。 */
export function configOf(rail) {
  const c = rail?.config ?? {}
  return {
    mchid: c.mchid ?? null,
    appid: c.appid ?? null,
    serial_no: c.serial_no ?? null,
    private_key_ref: c.private_key_ref ?? null,
    apiv3_key_ref: c.apiv3_key_ref ?? null,
    platform_cert_ref: c.platform_cert_ref ?? null,
    notify_url: c.notify_url ?? null,
    gateway: (typeof c.gateway === 'string' && c.gateway.trim() ? c.gateway.trim() : WECHAT_GATEWAY).replace(/\/+$/, ''),
    bridge_url: typeof c.bridge_url === 'string' && c.bridge_url.trim() ? c.bridge_url.trim().replace(/\/+$/, '') : null,
    bridge_token_ref: c.bridge_token_ref ?? null,
  }
}

/**
 * 构造微信支付 v3 Authorization 请求头：
 *   WECHATPAY2-SHA256-RSA2048 mchid="...",nonce_str="...",signature="...",timestamp="...",serial_no="..."
 */
export function buildAuthorization({
  method,
  urlPath,
  body = '',
  mchid,
  serialNo,
  privateKeyPem,
  timestamp = Math.floor(Date.now() / 1000),
  nonce = randomBytes(16).toString('hex'),
}) {
  const message = `${String(method).toUpperCase()}\n${urlPath}\n${timestamp}\n${nonce}\n${body}\n`
  const signer = createSign('RSA-SHA256')
  signer.update(message, 'utf8')
  const signature = signer.sign(privateKeyPem, 'base64')
  return (
    `WECHATPAY2-SHA256-RSA2048 ` +
    `mchid="${mchid}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${serialNo}",signature="${signature}"`
  )
}

/**
 * 构造 Native 下单请求载荷（POST /v3/pay/transactions/native）。
 * 金额严格以整数分传给微信支付，绝不用浮点。
 */
export function buildNativePayRequest({ rail, merchant, order, checkout, now = new Date() }) {
  const cfg = configOf(rail)
  if (!cfg.mchid) throw new Error('rail.config.mchid 未配置（微信商户号）')
  if (!cfg.appid) throw new Error('rail.config.appid 未配置（关联公众号/小程序/移动应用 APPID）')
  if (!cfg.serial_no) throw new Error('rail.config.serial_no 未配置（商户 API 证书序列号）')
  if (!cfg.private_key_ref) throw new Error('rail.config.private_key_ref 未配置（env://VAR）')
  if (!cfg.notify_url) throw new Error('rail.config.notify_url 未配置（微信支付异步通知地址）')

  const totalCents = toCents(checkout.amount)
  if (totalCents === null || totalCents <= 0) throw new Error(`订单金额非法：${checkout.amount}`)

  const privateKey = resolveSecretRef(cfg.private_key_ref)
  const payload = {
    appid: cfg.appid,
    mchid: cfg.mchid,
    description: `${merchant?.merchant?.name ?? '商家'} 订单 ${order.order_id}`.slice(0, 127),
    out_trade_no: checkout.checkout_id,
    notify_url: cfg.notify_url,
    amount: {
      total: totalCents,
      currency: 'CNY',
    },
  }
  if (checkout.expires_at) payload.time_expire = checkout.expires_at

  const body = JSON.stringify(payload)
  const authorization = buildAuthorization({
    method: 'POST',
    urlPath: NATIVE_PAY_PATH,
    body,
    mchid: cfg.mchid,
    serialNo: cfg.serial_no,
    privateKeyPem: privateKey,
    timestamp: Math.floor(now.getTime() / 1000),
  })

  return {
    endpoint: `${cfg.gateway}${NATIVE_PAY_PATH}`,
    path: NATIVE_PAY_PATH,
    headers: {
      authorization,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    payload,
    body,
  }
}

/** 调微信支付 Native 下单接口，返回 code_url（用于生成付款二维码）。 */
export async function requestNativePay({ rail, merchant, order, checkout, fetchImpl = fetch }) {
  const req = buildNativePayRequest({ rail, merchant, order, checkout })
  const res = await fetchImpl(req.endpoint, {
    method: 'POST',
    headers: req.headers,
    body: req.body,
  })
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`微信支付返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`)
  }
  if (!res.ok) {
    throw new Error(`微信支付下单失败（HTTP ${res.status}）：${json.code ?? ''} ${json.message ?? ''}`.trim())
  }
  if (!json.code_url) throw new Error('微信支付响应缺少 code_url')
  return { ok: true, code_url: json.code_url, raw: json }
}

/** 主动查单（GET /v3/pay/transactions/out-trade-no/{out_trade_no}?mchid={mchid}）。 */
export async function queryOrder({ rail, checkoutId, fetchImpl = fetch }) {
  const cfg = configOf(rail)
  if (!cfg.mchid || !cfg.serial_no || !cfg.private_key_ref) {
    throw new Error('rail.config 缺少 mchid / serial_no / private_key_ref')
  }
  const privateKey = resolveSecretRef(cfg.private_key_ref)
  const urlPath = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(checkoutId)}?mchid=${encodeURIComponent(cfg.mchid)}`
  const authorization = buildAuthorization({
    method: 'GET',
    urlPath,
    body: '',
    mchid: cfg.mchid,
    serialNo: cfg.serial_no,
    privateKeyPem: privateKey,
  })
  const res = await fetchImpl(`${cfg.gateway}${urlPath}`, {
    method: 'GET',
    headers: {
      authorization,
      accept: 'application/json',
    },
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : {}
  if (!res.ok) {
    return {
      ok: false,
      code: json.code ?? `HTTP_${res.status}`,
      message: json.message ?? '',
      trade_state: null,
      amount_total: null,
      transaction_id: null,
      raw: json,
    }
  }
  return {
    ok: true,
    trade_state: json.trade_state ?? null,
    amount_total: typeof json.amount?.total === 'number' ? json.amount.total : null,
    transaction_id: json.transaction_id ?? null,
    raw: json,
  }
}

/**
 * 校验微信支付 v3 回调签名（RSA-SHA256）。
 * 验签串：`Wechatpay-Timestamp\nWechatpay-Nonce\nrawBody\n`
 */
export function verifyNotifySignature({ headers = {}, rawBody = '', platformPublicKeyPem }) {
  if (!platformPublicKeyPem) return { ok: false, reason: 'missing-platform-key' }
  const lower = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  const timestamp = lower['wechatpay-timestamp']
  const nonce = lower['wechatpay-nonce']
  const signature = lower['wechatpay-signature']
  if (!timestamp || !nonce || !signature) return { ok: false, reason: 'missing-signature-headers' }
  const message = `${timestamp}\n${nonce}\n${rawBody}\n`
  try {
    const verifier = createVerify('RSA-SHA256')
    verifier.update(message, 'utf8')
    const ok = verifier.verify(platformPublicKeyPem, String(signature), 'base64')
    return ok ? { ok: true } : { ok: false, reason: 'signature-mismatch' }
  } catch (err) {
    return { ok: false, reason: `verify-error: ${err.message}` }
  }
}

/**
 * 解密微信支付 v3 异步通知 resource（AEAD_AES_256_GCM）。
 * ciphertext base64 解码后最后 16 字节为 GCM authTag。
 */
export function decryptResource(resource, apiV3Key) {
  if (!resource || typeof resource !== 'object') throw new Error('缺少 resource 对象')
  if (typeof apiV3Key !== 'string' || Buffer.byteLength(apiV3Key, 'utf8') !== 32) {
    throw new Error('APIv3 密钥必须是 32 字节字符串')
  }
  const { ciphertext, nonce, associated_data: aad = '' } = resource
  if (!ciphertext || !nonce) throw new Error('resource 缺少 ciphertext 或 nonce')
  const raw = Buffer.from(ciphertext, 'base64')
  if (raw.length <= 16) throw new Error('ciphertext 长度非法')
  const authTag = raw.subarray(raw.length - 16)
  const encrypted = raw.subarray(0, raw.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(nonce, 'utf8'))
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(authTag)
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
  return JSON.parse(plain)
}

/**
 * 微信支付解密后对象 → 内部支付事件（verify_payment_event 的 payload）。
 */
export function notifyToEvent(decrypted, eventIdFallback = null) {
  if (!decrypted || typeof decrypted !== 'object') return { ok: false, reason: 'empty-decrypted' }
  const state = decrypted.trade_state
  const mapped =
    state === 'SUCCESS'
      ? 'paid'
      : state === 'REFUND' || decrypted.refund_status === 'SUCCESS'
        ? 'refunded'
        : null
  if (!mapped) return { ok: false, reason: `未映射的 trade_state：${state ?? 'unknown'}` }
  const totalCents =
    typeof decrypted.amount?.total === 'number'
      ? decrypted.amount.total
      : typeof decrypted.amount?.refund === 'number'
        ? decrypted.amount.refund
        : null
  if (totalCents === null) return { ok: false, reason: '通知缺少 amount.total' }
  const eventId = decrypted.transaction_id ?? decrypted.refund_id ?? eventIdFallback
  if (!eventId) return { ok: false, reason: '通知缺少交易号 event_id' }
  return {
    ok: true,
    event: {
      event_id: String(eventId),
      checkout_id: String(decrypted.out_trade_no ?? ''),
      amount: fromCents(totalCents),
      currency: decrypted.amount?.currency ?? 'CNY',
      status: mapped,
      occurred_at: decrypted.success_time ?? new Date().toISOString(),
    },
    channel: {
      transaction_id: decrypted.transaction_id ?? null,
      mchid: decrypted.mchid ?? null,
      appid: decrypted.appid ?? null,
    },
  }
}

/**
 * 构造微信支付 v3 申请退款请求（POST /v3/refund/domestic/refunds）。
 * 金额严格以整数分传给微信支付。
 */
export function buildRefundRequest({
  rail,
  checkoutId = null,
  transactionId = null,
  outRefundNo,
  refundAmount,
  totalAmount,
  reason = null,
  notifyUrl = null,
  now = new Date(),
}) {
  const cfg = configOf(rail)
  if (!cfg.mchid || !cfg.serial_no || !cfg.private_key_ref) {
    throw new Error('rail.config 缺少 mchid / serial_no / private_key_ref')
  }
  if (!transactionId && !checkoutId) throw new Error('缺少 transactionId 或 checkoutId（out_trade_no）')
  if (!outRefundNo) throw new Error('缺少 outRefundNo（商户退款单号）')
  const refundCents = toCents(refundAmount)
  const totalCents = toCents(totalAmount)
  if (refundCents === null || refundCents <= 0) throw new Error(`退款金额非法：${refundAmount}`)
  if (totalCents === null || totalCents <= 0) throw new Error(`原订单金额非法：${totalAmount}`)
  if (refundCents > totalCents) throw new Error(`退款金额（${fromCents(refundCents)}）不能超过原订单金额（${fromCents(totalCents)}）`)

  const privateKey = resolveSecretRef(cfg.private_key_ref)
  const payload = {
    ...(transactionId ? { transaction_id: String(transactionId) } : { out_trade_no: String(checkoutId) }),
    out_refund_no: String(outRefundNo),
    ...(reason ? { reason: String(reason).slice(0, 80) } : {}),
    ...(notifyUrl ? { notify_url: String(notifyUrl) } : {}),
    amount: {
      refund: refundCents,
      total: totalCents,
      currency: 'CNY',
    },
  }
  const body = JSON.stringify(payload)
  const authorization = buildAuthorization({
    method: 'POST',
    urlPath: REFUND_PATH,
    body,
    mchid: cfg.mchid,
    serialNo: cfg.serial_no,
    privateKeyPem: privateKey,
    timestamp: Math.floor(now.getTime() / 1000),
  })
  return {
    endpoint: `${cfg.gateway}${REFUND_PATH}`,
    path: REFUND_PATH,
    headers: {
      authorization,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    payload,
    body,
  }
}

/** 发起微信支付 v3 原路退款。 */
export async function requestRefund({ fetchImpl = fetch, ...opts }) {
  const req = buildRefundRequest(opts)
  const res = await fetchImpl(req.endpoint, {
    method: 'POST',
    headers: req.headers,
    body: req.body,
  })
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`微信支付退款返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`)
  }
  if (!res.ok) {
    return {
      ok: false,
      settled: false,
      needs_query: false,
      status: 'failed',
      code: json.code ?? `HTTP_${res.status}`,
      message: json.message ?? '',
      out_refund_no: String(opts.outRefundNo),
      raw: json,
    }
  }
  if (json.status === 'SUCCESS') {
    return {
      ok: true,
      settled: true,
      needs_query: false,
      status: 'settled',
      out_refund_no: String(opts.outRefundNo),
      refund_id: json.refund_id ?? null,
      raw: json,
    }
  }
  if (json.status === 'PROCESSING') {
    return {
      ok: true,
      settled: false,
      needs_query: true,
      status: 'pending_query',
      out_refund_no: String(opts.outRefundNo),
      refund_id: json.refund_id ?? null,
      raw: json,
      note: '微信支付退款处理中，请稍后查询退款结果确认',
    }
  }
  return {
    ok: false,
    settled: false,
    needs_query: false,
    status: json.status ?? 'failed',
    code: json.status ?? 'REFUND_FAILED',
    message: json.message ?? `微信退款状态异常：${json.status ?? 'unknown'}`,
    out_refund_no: String(opts.outRefundNo),
    refund_id: json.refund_id ?? null,
    raw: json,
  }
}

/** 查询单笔微信支付 v3 退款（GET /v3/refund/domestic/refunds/{out_refund_no}）。 */
export async function queryRefund({ rail, outRefundNo, fetchImpl = fetch }) {
  const cfg = configOf(rail)
  if (!cfg.mchid || !cfg.serial_no || !cfg.private_key_ref) {
    throw new Error('rail.config 缺少 mchid / serial_no / private_key_ref')
  }
  if (!outRefundNo) throw new Error('缺少 outRefundNo（商户退款单号）')
  const privateKey = resolveSecretRef(cfg.private_key_ref)
  const urlPath = `${REFUND_PATH}/${encodeURIComponent(outRefundNo)}`
  const authorization = buildAuthorization({
    method: 'GET',
    urlPath,
    body: '',
    mchid: cfg.mchid,
    serialNo: cfg.serial_no,
    privateKeyPem: privateKey,
  })
  const res = await fetchImpl(`${cfg.gateway}${urlPath}`, {
    method: 'GET',
    headers: {
      authorization,
      accept: 'application/json',
    },
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : {}
  if (!res.ok) {
    return {
      ok: false,
      settled: false,
      status: 'failed',
      code: json.code ?? `HTTP_${res.status}`,
      message: json.message ?? '',
      out_refund_no: String(outRefundNo),
      raw: json,
    }
  }
  return {
    ok: true,
    settled: json.status === 'SUCCESS',
    status: json.status === 'SUCCESS' ? 'settled' : json.status === 'PROCESSING' ? 'pending_query' : String(json.status ?? 'failed'),
    refund_status: json.status ?? null,
    refund_id: json.refund_id ?? null,
    out_refund_no: String(outRefundNo),
    raw: json,
  }
}
