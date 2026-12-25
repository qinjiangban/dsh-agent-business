/**
 * 支付宝 AI 付发出端与回调中继桥接器（零外部依赖，复用 lib/alipay.js + lib/payments.js）。
 *
 * 解决的问题：
 * 插件核心账本只负责构造已签名 prepay 请求、验签回调与记账，不直接把 HTTP 打到支付宝网关。
 * 本桥接器补齐「发出端」三件事：
 *   1. prepay()              → 把 alipay.trade.order.prepay POST 到支付宝网关，拿回 prepay_id；
 *   2. queryAndRelay()       → 主动查单（alipay.trade.query），若已支付/已关闭则签内部事件推给店头 /webhook/payments；
 *   3. verifyAndRelayNotify()→ 接收支付宝异步通知（form-urlencoded），RSA2 验签 + app_id/seller_id 校验后中继到店头。
 *
 * 约束：
 * - 密钥只从 env:// 解析（沿用 lib/alipay.js），绝不写入 merchant.json 或日志；
 * - 支付宝 AI 付官方不支持沙箱，联调需真实签约环境；
 * - 所有对店头 /webhook/payments 的推送都用 HMAC-SHA256（x-dsh-signature）签名。
 *
 * @module dsh-agent-business/extensions/bridge-alipay
 */

import {
  configOf as alipayConfigOf,
  resolveSecretRef,
  requestPrepay,
  queryTrade,
  requestRefund,
  queryRefund,
  closeTrade,
  verifyNotify,
  notifyToEvent,
} from '../../lib/alipay.js'
import { signEvent } from '../../lib/payments.js'

const DEFAULT_TIMEOUT_MS = 10_000

/**
 * 构造支付宝 AI 付桥接器实例。
 *
 * @param {object} opts
 * @param {object} opts.rail          merchant.json 里 kind=alipay_aipay 的 rail 对象
 * @param {object} opts.merchant      完整 merchant 对象
 * @param {string} [opts.webhookUrl]  店头内部支付回调地址，如 https://shop.example.com/webhook/payments
 * @param {string} [opts.webhookSecret] 与店头共享的 HMAC 密钥（DSH_WEBHOOK_SECRET）
 * @param {typeof fetch} [opts.fetchImpl] 可注入 mock fetch 供单测使用
 */
export function createAlipayBridge({
  rail,
  merchant,
  webhookUrl = null,
  webhookSecret = null,
  fetchImpl = fetch,
} = {}) {
  if (!rail || rail.kind !== 'alipay_aipay') {
    throw new Error('需要 kind 为 alipay_aipay 的支付轨道配置')
  }
  const cfg = alipayConfigOf(rail)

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

  /**
   * 1) 向支付宝网关发起预下单（alipay.trade.order.prepay），返回 prepay_id。
   */
  async function prepay({ order, checkout }) {
    if (!order || !checkout) {
      return { ok: false, code: 'BAD_INPUT', message: 'prepay 需要 order 与 checkout 对象' }
    }
    try {
      const r = await requestPrepay({ rail, merchant, order, checkout, fetchImpl })
      return {
        ok: true,
        prepay_id: r.prepay_id,
        checkout_id: checkout.checkout_id,
        order_id: order.order_id,
        gateway: cfg.gateway,
        raw: r.raw,
      }
    } catch (err) {
      return { ok: false, code: 'ALIPAY_PREPAY_FAILED', message: err?.message ?? String(err) }
    }
  }

  /**
   * 2) 主动查单（alipay.trade.query），已支付或关闭时中继到店头 /webhook/payments。
   */
  async function queryAndRelay({ checkoutId, amount = null, currency = 'CNY', relay = true } = {}) {
    if (!checkoutId) {
      return { ok: false, code: 'BAD_INPUT', message: 'queryAndRelay 需要 checkoutId' }
    }
    let q
    try {
      q = await queryTrade({ rail, checkoutId, fetchImpl })
    } catch (err) {
      return { ok: false, code: 'ALIPAY_QUERY_FAILED', message: err?.message ?? String(err) }
    }
    const tradeStatus = q.trade_status
    const mapped =
      tradeStatus === 'TRADE_SUCCESS' || tradeStatus === 'TRADE_FINISHED'
        ? 'paid'
        : tradeStatus === 'TRADE_CLOSED'
          ? 'refunded'
          : null

    if (!mapped) {
      return {
        ok: true,
        relayed: false,
        checkout_id: checkoutId,
        trade_status: tradeStatus,
        code: q.code,
        note: '交易尚未进入终态（paid / refunded），不触发入账',
      }
    }

    const totalAmount = q.raw?.total_amount ?? amount
    if (!totalAmount) {
      return {
        ok: false,
        relayed: false,
        code: 'MISSING_AMOUNT',
        message: '查单响应缺少 total_amount，且调用方未提供 amount',
      }
    }

    const event = {
      event_id: `aq_${q.raw?.trade_no || checkoutId}_${mapped}`,
      checkout_id: checkoutId,
      amount: String(totalAmount),
      currency,
      status: mapped,
      occurred_at: q.raw?.send_pay_date ?? new Date().toISOString(),
    }

    if (!relay) {
      return { ok: true, relayed: false, trade_status: tradeStatus, event }
    }
    const relayed = await relayEvent(event)
    return { ...relayed, trade_status: tradeStatus, event }
  }

  /**
   * 3) 接收支付宝 form-urlencoded 异步通知：RSA2 验签 + 应用/商户校验 → 中继签名事件到店头。
   * 返回 { httpStatus, body: 'success' | 'fail', ... }，可直接回给支付宝网关。
   */
  async function verifyAndRelayNotify({ rawForm, contentType = 'application/x-www-form-urlencoded' } = {}) {
    if (!String(contentType).includes('application/x-www-form-urlencoded')) {
      return { ok: false, httpStatus: 415, body: 'fail', code: 'UNSUPPORTED_MEDIA_TYPE', message: '支付宝通知必须是 form-urlencoded' }
    }
    if (!cfg.alipay_public_key_ref) {
      return { ok: false, httpStatus: 500, body: 'fail', code: 'MISSING_PUBLIC_KEY_REF', message: 'rail.config.alipay_public_key_ref 未配置' }
    }
    let publicKey
    try {
      publicKey = resolveSecretRef(cfg.alipay_public_key_ref)
    } catch (err) {
      return { ok: false, httpStatus: 500, body: 'fail', code: 'PUBLIC_KEY_UNAVAILABLE', message: err.message }
    }

    const form = typeof rawForm === 'string'
      ? Object.fromEntries(new URLSearchParams(rawForm))
      : (rawForm && typeof rawForm === 'object' ? rawForm : {})

    const verified = verifyNotify(form, publicKey)
    if (!verified.ok) {
      return { ok: false, httpStatus: 401, body: 'fail', code: 'SIGNATURE_INVALID', reason: verified.reason }
    }
    if (cfg.app_id && form.app_id && form.app_id !== cfg.app_id) {
      return { ok: false, httpStatus: 400, body: 'fail', code: 'APP_ID_MISMATCH', message: 'app_id 与轨道配置不一致' }
    }
    if (cfg.seller_id && form.seller_id && form.seller_id !== cfg.seller_id) {
      return { ok: false, httpStatus: 400, body: 'fail', code: 'SELLER_ID_MISMATCH', message: 'seller_id 与轨道配置不一致' }
    }

    const mapped = notifyToEvent(form)
    if (!mapped.ok) {
      // 已验签的非终态通知（如 WAIT_BUYER_PAY）按支付宝规范回 success，避免无意义重试
      return { ok: true, httpStatus: 200, body: 'success', relayed: false, ignored: true, reason: mapped.reason }
    }

    const relayed = await relayEvent(mapped.event)
    if (!relayed.ok) {
      return { ...relayed, httpStatus: 502, body: 'fail' }
    }
    return { ...relayed, httpStatus: 200, body: 'success', channel: mapped.channel }
  }

  /**
   * 4) 原路退款（alipay.trade.refund）：outRequestNo 为幂等键，重试必复用同一值。
   */
  async function refund({ checkoutId = null, tradeNo = null, refundAmount, outRequestNo, refundReason = null } = {}) {
    try {
      return await requestRefund({
        rail,
        checkoutId,
        tradeNo,
        refundAmount,
        outRequestNo,
        refundReason,
        fetchImpl,
      })
    } catch (err) {
      return { ok: false, settled: false, status: 'failed', code: 'ALIPAY_REFUND_FAILED', message: err?.message ?? String(err) }
    }
  }

  /**
   * 5) 查询退款状态（alipay.trade.fastpay.refund.query）。
   */
  async function queryRefundStatus({ checkoutId = null, tradeNo = null, outRequestNo } = {}) {
    try {
      return await queryRefund({
        rail,
        checkoutId,
        tradeNo,
        outRequestNo,
        fetchImpl,
      })
    } catch (err) {
      return { ok: false, settled: false, status: 'failed', code: 'ALIPAY_REFUND_QUERY_FAILED', message: err?.message ?? String(err) }
    }
  }

  /**
   * 6) 关闭未付款交易（alipay.trade.close）。
   */
  async function close({ checkoutId = null, tradeNo = null } = {}) {
    try {
      return await closeTrade({ rail, checkoutId, tradeNo, fetchImpl })
    } catch (err) {
      return { ok: false, code: 'ALIPAY_CLOSE_FAILED', message: err?.message ?? String(err) }
    }
  }

  return { prepay, queryAndRelay, verifyAndRelayNotify, refund, queryRefundStatus, close, config: cfg }
}
