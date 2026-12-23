/**
 * 微信支付 v3 发出端与回调中继桥接器（可选扩展，零外部依赖）。
 *
 * 复用 lib/wechatpay.js + lib/payments.js，补齐三件事：
 *   1. prepay()               → 调 /v3/pay/transactions/native 返回 code_url；
 *   2. queryAndRelay()        → 主动查单，终态时签名中继到店头 /webhook/payments；
 *   3. verifyAndRelayNotify() → 校验 Wechatpay-Signature + AES-256-GCM 解密 + mchid/appid 核对 → 中继至店头。
 *
 * @module dsh-agent-business/extensions/bridge-wechat
 */

import {
  configOf as wechatConfigOf,
  resolveSecretRef,
  requestNativePay,
  queryOrder,
  requestRefund,
  queryRefund,
  verifyNotifySignature,
  decryptResource,
  notifyToEvent,
} from '../../lib/wechatpay.js'
import { fromCents } from '../../lib/money.js'
import { signEvent } from '../../lib/payments.js'

const DEFAULT_TIMEOUT_MS = 10_000

export function createWechatBridge({
  rail,
  merchant,
  webhookUrl = null,
  webhookSecret = null,
  fetchImpl = fetch,
} = {}) {
  if (!rail || rail.kind !== 'wechat_aipay') {
    throw new Error('需要 kind 为 wechat_aipay 的支付轨道配置')
  }
  const cfg = wechatConfigOf(rail)

  async function relayEvent(event) {
    if (!webhookUrl) {
      return { ok: false, relayed: false, code: 'WEBHOOK_NOT_CONFIGURED', message: '未配置 webhookUrl，事件未推送' }
    }
    if (!webhookSecret) {
      return { ok: false, relayed: false, code: 'WEBHOOK_SECRET_MISSING', message: '未配置 webhookSecret（DSH_WEBHOOK_SECRET）' }
    }
    const raw = JSON.stringify(event)
    const signature = signEvent(raw, webhookSecret)
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-dsh-signature': signature,
      },
      body: raw,
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    })
    const data = await res.json().catch(() => ({ ok: res.ok, status: res.status }))
    if (!res.ok || data?.ok === false) {
      return {
        ok: false,
        relayed: false,
        code: data?.code ?? 'RELAY_FAILED',
        status: res.status,
        message: data?.message ?? `店头回调返回 HTTP ${res.status}`,
      }
    }
    return { ok: true, relayed: true, status: res.status, event_id: event.event_id, response: data }
  }

  async function prepay({ order, checkout }) {
    if (!order || !checkout) return { ok: false, code: 'BAD_INPUT', message: 'prepay 需要 order 与 checkout 对象' }
    try {
      const r = await requestNativePay({ rail, merchant, order, checkout, fetchImpl })
      return {
        ok: true,
        code_url: r.code_url,
        checkout_id: checkout.checkout_id,
        order_id: order.order_id,
        raw: r.raw,
      }
    } catch (err) {
      return { ok: false, code: 'WECHAT_PREPAY_FAILED', message: err?.message ?? String(err) }
    }
  }

  async function queryAndRelay({ checkoutId, amount = null, currency = 'CNY', relay = true } = {}) {
    if (!checkoutId) return { ok: false, code: 'BAD_INPUT', message: 'queryAndRelay 需要 checkoutId' }
    let q
    try {
      q = await queryOrder({ rail, checkoutId, fetchImpl })
    } catch (err) {
      return { ok: false, code: 'WECHAT_QUERY_FAILED', message: err?.message ?? String(err) }
    }
    if (!q.ok) {
      return { ok: false, code: q.code ?? 'WECHAT_QUERY_FAILED', message: q.message ?? '查单失败', raw: q.raw }
    }
    const mapped =
      q.trade_state === 'SUCCESS'
        ? 'paid'
        : q.trade_state === 'REFUND'
          ? 'refunded'
          : null
    if (!mapped) {
      return {
        ok: true,
        relayed: false,
        checkout_id: checkoutId,
        trade_state: q.trade_state,
        note: '交易尚未进入终态（SUCCESS / REFUND），不触发入账',
      }
    }
    const resolvedAmount = q.amount_total !== null ? fromCents(q.amount_total) : amount
    if (!resolvedAmount) return { ok: false, code: 'MISSING_AMOUNT', message: '查单响应缺少金额，请传入 amount' }
    const event = {
      event_id: String(q.transaction_id ?? `wxq_${checkoutId}_${mapped}`),
      checkout_id: checkoutId,
      amount: String(resolvedAmount),
      currency,
      status: mapped,
      occurred_at: q.raw?.success_time ?? new Date().toISOString(),
    }
    if (!relay) return { ok: true, relayed: false, trade_state: q.trade_state, event }
    const relayed = await relayEvent(event)
    return { ...relayed, trade_state: q.trade_state, event }
  }

  async function verifyAndRelayNotify({ headers = {}, rawBody = '' } = {}) {
    let platformKey
    let apiV3Key
    try {
      platformKey = resolveSecretRef(cfg.platform_cert_ref)
      apiV3Key = resolveSecretRef(cfg.apiv3_key_ref)
    } catch (err) {
      return { ok: false, status: 500, body: { code: 'FAIL', message: err.message } }
    }
    const sig = verifyNotifySignature({ headers, rawBody, platformPublicKeyPem: platformKey })
    if (!sig.ok) {
      return { ok: false, status: 401, body: { code: 'FAIL', message: `验签失败：${sig.reason}` } }
    }
    let envelope
    try {
      envelope = JSON.parse(rawBody)
    } catch {
      return { ok: false, status: 400, body: { code: 'FAIL', message: '通知体非 JSON' } }
    }
    let decrypted
    try {
      decrypted = decryptResource(envelope.resource, apiV3Key)
    } catch (err) {
      return { ok: false, status: 400, body: { code: 'FAIL', message: `解密失败：${err.message}` } }
    }
    if (cfg.mchid && decrypted.mchid && decrypted.mchid !== cfg.mchid) {
      return { ok: false, status: 400, body: { code: 'FAIL', message: 'mchid 不匹配' } }
    }
    if (cfg.appid && decrypted.appid && decrypted.appid !== cfg.appid) {
      return { ok: false, status: 400, body: { code: 'FAIL', message: 'appid 不匹配' } }
    }
    const mapped = notifyToEvent(decrypted, envelope.id ?? null)
    if (!mapped.ok) {
      return { ok: true, status: 200, relayed: false, body: { code: 'SUCCESS', message: '成功' }, note: mapped.reason }
    }
    const relayed = await relayEvent(mapped.event)
    if (!relayed.ok) {
      return { ok: false, status: 500, relayed: false, body: { code: 'FAIL', message: relayed.message } }
    }
    return { ok: true, status: 200, relayed: true, event: mapped.event, body: { code: 'SUCCESS', message: '成功' } }
  }

  async function refund({ checkoutId = null, transactionId = null, outRefundNo, refundAmount, totalAmount, reason = null, notifyUrl = null } = {}) {
    try {
      return await requestRefund({
        rail,
        checkoutId,
        transactionId,
        outRefundNo,
        refundAmount,
        totalAmount,
        reason,
        notifyUrl,
        fetchImpl,
      })
    } catch (err) {
      return { ok: false, settled: false, status: 'failed', code: 'WECHAT_REFUND_FAILED', message: err?.message ?? String(err) }
    }
  }

  async function queryRefundStatus({ outRefundNo } = {}) {
    try {
      return await queryRefund({ rail, outRefundNo, fetchImpl })
    } catch (err) {
      return { ok: false, settled: false, status: 'failed', code: 'WECHAT_REFUND_QUERY_FAILED', message: err?.message ?? String(err) }
    }
  }

  return { prepay, queryAndRelay, verifyAndRelayNotify, refund, queryRefundStatus, relayEvent }
}
