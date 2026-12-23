/**
 * 无人值守策略（autonomy）：云端 7×24 没人盯着时，Agent 该停在哪、该自动放行多少。
 *
 * 两个能力：
 * 1. **小额退款自动放行**：`dsh.autonomy.auto_refund_max`。
 *    Agent 发起的退款申请在金额 ≤ 该额度时可由 Agent 直接出账，不必等人工审批。
 *    额度为 0（默认）= 一律要人工；实际生效额度取它与
 *    `limits.refund_requires_approval_above` 的**较小值**——商家不能靠 autonomy
 *    绕过自己写的限额红线。
 * 2. **店主通知**：`dsh.autonomy.notify_webhook_url` + `notify_events`。
 *    退款待批、买家拒收、库存告警等事件发生时，向店主自己的 webhook 推一条带签名的通知。
 *
 * 纪律：
 * - autonomy 是**商家显式开启**的开关，默认全关（fail-closed 保持不变）；
 * - 只放宽"小额退款出账"这一件事，不放宽硬限额、不放宽已交付退款的禁令、不碰争议仲裁；
 * - 通知只发业务事实与链接，不发买家 PII 原文。
 *
 * @module dsh-agent-business/lib/autonomy
 */

import { createHmac } from 'node:crypto'
import { toCents, fromCents } from './money.js'

/** 可通知的事件类型（白名单，避免把任意字符串当事件名发出去）。 */
export const NOTIFY_EVENTS = ['refund.requested', 'refund.issued', 'delivery.rejected', 'stock.low']

const DEFAULT_NOTIFY_EVENTS = ['refund.requested', 'delivery.rejected', 'stock.low']

/** 解析 env:// 引用；非 env:// 的 http(s) 地址也接受（公开的店铺通知地址）。 */
function resolveUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const v = value.trim()
  if (v.startsWith('env://')) return process.env[v.slice('env://'.length)] ?? null
  if (/^https?:\/\//i.test(v)) return v
  return null
}

/**
 * 读取无人值守配置。
 * @param {object} merchant
 */
export function autonomyConfig(merchant) {
  const a = merchant?.dsh?.autonomy ?? {}
  const limits = merchant?.limits ?? {}
  const autoMax = toCents(a.auto_refund_max ?? '0.00') ?? 0
  const hardMax = toCents(limits.refund_requires_approval_above ?? '50.00') ?? 0
  return {
    /** Agent 可自动出账的单笔上限（分）。0 = 关闭。 */
    autoRefundMaxCents: Math.max(0, Math.min(autoMax, hardMax)),
    /** 商家写的原始额度（分），用于面板展示"你写了多少、实际生效多少"。 */
    requestedAutoRefundMaxCents: Math.max(0, autoMax),
    hardLimitCents: hardMax,
    notifyWebhookUrl: resolveUrl(a.notify_webhook_url),
    notifyEvents: Array.isArray(a.notify_events)
      ? a.notify_events.filter((e) => NOTIFY_EVENTS.includes(e))
      : DEFAULT_NOTIFY_EVENTS,
    notifySecretRef: typeof a.notify_secret_ref === 'string' ? a.notify_secret_ref : null,
  }
}

/**
 * 这笔退款能否由 Agent 自动出账。
 *
 * 条件（全部满足）：
 * - 商家开启 autonomy 且额度 > 0；
 * - 退款申请是 **Agent 发起**（requested_by === 'agent'）；
 * - 金额 ≤ 生效额度（不超过商家自己写的硬限额）。
 *
 * @param {object} merchant
 * @param {{ amount: string|number, requested_by?: string|null }} refund
 */
export function canAutoIssueRefund(merchant, refund) {
  const cfg = autonomyConfig(merchant)
  if (cfg.autoRefundMaxCents <= 0) return { allowed: false, reason: '未开启小额退款自动放行（dsh.autonomy.auto_refund_max = 0）' }
  if (refund?.requested_by !== 'agent') {
    return { allowed: false, reason: '只有 Agent 发起的退款可自动出账' }
  }
  const amount = toCents(refund?.amount ?? '0') ?? 0
  if (amount <= 0) return { allowed: false, reason: '退款金额非法' }
  if (amount > cfg.autoRefundMaxCents) {
    return { allowed: false, reason: `金额 ${fromCents(amount)} 超过自动放行额度 ${fromCents(cfg.autoRefundMaxCents)}` }
  }
  return { allowed: true, reason: `Agent 发起的小额退款（${fromCents(amount)} ≤ ${fromCents(cfg.autoRefundMaxCents)}），按 autonomy 自动放行` }
}

/**
 * 给店主推一条通知（fire-and-forget 语义：失败只记日志，不影响营业）。
 *
 * @param {object} runtime 插件运行时（取 merchant 与 secret）
 * @param {{ type: string, title: string, body?: string, ref?: string, level?: 'info'|'warn'|'error' }} event
 * @param {object} [logger]
 * @param {{ force?: boolean }} [opts] force=true 仅用于后台「发送测试通知」，跳过事件订阅过滤
 */
export async function notifyMerchant(runtime, event, logger, { force = false } = {}) {
  const cfg = autonomyConfig(runtime?.merchant)
  if (!cfg.notifyWebhookUrl) return { sent: false, reason: 'not_configured' }
  if (!force && !cfg.notifyEvents.includes(event?.type)) return { sent: false, reason: 'event_not_subscribed' }
  const payload = {
    type: event.type,
    level: event.level ?? 'info',
    title: event.title ?? '',
    body: event.body ?? null,
    ref: event.ref ?? null,
    merchant_id: runtime?.merchant?.merchant?.id ?? null,
    at: new Date().toISOString(),
  }
  const body = JSON.stringify(payload)
  const secret = runtime?.secret ?? ''
  const signature = createHmac('sha256', String(secret)).update(body).digest('hex')
  try {
    const res = await fetch(cfg.notifyWebhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-signature': `sha256=${signature}` },
      body,
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) {
      logger?.warn?.(`[dsh-agent-business] 店主通知发送失败（HTTP ${res.status}）：${event.type}`)
      return { sent: false, reason: `http_${res.status}` }
    }
    return { sent: true }
  } catch (err) {
    logger?.warn?.(`[dsh-agent-business] 店主通知发送异常：${err?.message ?? err}`)
    return { sent: false, reason: 'network_error' }
  }
}
