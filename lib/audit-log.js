/**
 * 结构化审计流：append-only JSONL，按天分文件。
 *
 * 为什么单独做：账本记录的是「当前状态」，改一次就覆盖一次，
 * 事后查不到「谁在什么时候退了这笔款」。审计流只追加，用于定责与对账。
 *
 * 纪律：
 * - 只记业务事实（动作、目标、金额、结果、actor），**绝不记 PII 原文**；
 * - 写失败不影响营业（try/catch 吞掉，最多丢一条审计）；
 * - 文件 0600，与账本同级保护。
 *
 * @module dsh-agent-business/lib/audit-log
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 审计事件的动作枚举（新增动作时同步这里，便于事后聚合）。 */
export const AUDIT_ACTIONS = {
  ORDER_CREATED: 'order.created',
  ORDER_COMPLETED: 'order.completed',
  ORDER_CANCELLED: 'order.cancelled',
  ORDER_EXPIRED: 'order.expired',
  PAYMENT_VERIFIED: 'payment.verified',
  PAYMENT_REJECTED: 'payment.rejected',
  PAYMENT_CLOSED: 'payment.closed',
  BANK_TRANSFER_CONFIRMED: 'payment.bank_transfer_confirmed',
  CHECKOUT_CREATED: 'checkout.created',
  DELIVERY_ISSUED: 'delivery.issued',
  DELIVERY_REDEEMED: 'delivery.redeemed',
  DELIVERY_CONFIRMED: 'delivery.confirmed',
  DELIVERY_REJECTED: 'delivery.rejected',
  REFUND_REQUESTED: 'refund.requested',
  REFUND_ISSUED: 'refund.issued',
  REFUND_CHANNEL_SUBMITTED: 'refund.channel_submitted',
  DISPUTE_RAISED: 'dispute.raised',
  DISPUTE_MEDIATED: 'dispute.mediated',
  DISPUTE_ARBITRATED: 'dispute.arbitrated',
  MERCHANT_REFRESHED: 'merchant.refreshed',
  CATALOG_ITEM_ADDED: 'catalog.item_added',
  CATALOG_ITEM_UPDATED: 'catalog.item_updated',
  TICKET_CLOSED: 'ticket.closed',
  SETTINGS_UPDATED: 'settings.updated',
  PII_PURGED: 'pii.purged',
}

/**
 * 追加一条审计记录。
 * @param {string|null} dataDir 数据目录；null 表示内存模式（测试）不落盘
 * @param {object} event 至少包含 action；其余字段原样写入
 * @param {number} [now]
 */
export function appendAudit(dataDir, event, now = Date.now()) {
  if (!dataDir) return false
  try {
    const dir = join(dataDir, 'audit')
    mkdirSync(dir, { recursive: true })
    const iso = new Date(now).toISOString()
    const line = JSON.stringify({ ts: iso, ...event }) + '\n'
    appendFileSync(join(dir, `${iso.slice(0, 10)}.jsonl`), line, { encoding: 'utf8', mode: 0o600 })
    return true
  } catch {
    return false
  }
}

/**
 * 读最近的审计记录（按时间倒序返回）。
 * 只读当天与前一天，避免为了看最近 200 条去扫半年文件。
 *
 * @param {string|null} dataDir
 * @param {{limit?: number, now?: number}} [opts]
 * @returns {Array<object>}
 */
export function readAudit(dataDir, { limit = 200, now = Date.now() } = {}) {
  if (!dataDir) return []
  const out = []
  for (let back = 0; back <= 1 && out.length < limit; back += 1) {
    const day = new Date(now - back * 86400_000).toISOString().slice(0, 10)
    let text
    try {
      text = readFileSync(join(dataDir, 'audit', `${day}.jsonl`), 'utf8')
    } catch {
      continue
    }
    const lines = text.split('\n').filter(Boolean)
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
      try {
        out.push(JSON.parse(lines[i]))
      } catch {
        /* 跳过坏行 */
      }
    }
  }
  return out
}
