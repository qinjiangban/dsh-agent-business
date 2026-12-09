/**
 * 端到端 dry-run：真实 fixture + 磁盘账本，走完整营业链路并验证持久化。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { Ledger } from '../lib/ledger.js'
import { normalizeMerchant } from '../lib/schema.js'
import { signEvent } from '../lib/payments.js'

const here = dirname(fileURLToPath(import.meta.url))
const secret = 'e2e-secret'
const fixture = () => normalizeMerchant(JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')))

test('e2e：报价→订单→收银台→核验→交付→核销→审计，重启后账本一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-am-e2e-'))
  try {
    const L = Ledger.open({ merchant: fixture(), dir, secret })

    // 报价
    const q = L.calculateQuote({ item_id: 'demo-ebook', quantity: 1 })
    assert.ok(q.ok)
    assert.equal(q.quote.total, '199.00')

    // 订单 + 收银台
    const o = L.createOrder({ client_order_id: 'e2e-1', item_id: 'demo-ebook', quantity: 1, quote_ref: q.quote.quote_id, buyer: { user_id: 'u1' } })
    assert.ok(o.ok)
    const chk = L.createCheckout({ order_id: o.order.order_id })
    assert.ok(chk.ok)

    // 支付核验
    const event = { event_id: 'evt-e2e-1', checkout_id: chk.checkout.checkout_id, amount: '199.00', currency: 'CNY', status: 'paid', occurred_at: '2026-12-10T10:00:00+08:00' }
    const v = L.verifyPaymentEvent({ payload: event, headers: { 'x-dsh-signature': signEvent(event, secret) } })
    assert.ok(v.ok)

    // 交付 + 核销
    const d = L.deliverDigitalGood({ order_id: o.order.order_id })
    assert.ok(d.ok)
    const r = L.redeemDownloadToken({ token: d.token })
    assert.ok(r.ok)

    // 审计
    const audit = L.audit()
    assert.equal(audit.report.stats.orders_total, 1)
    assert.equal(audit.report.stats.orders_paid, 1)
    assert.equal(audit.report.stats.events_verified, 1)
    assert.equal(audit.report.stats.deliveries_issued, 1)
    assert.equal(audit.report.stats.refunds_pending, 0)

    // 持久化：重新打开账本，状态一致
    assert.ok(existsSync(join(dir, 'ledger', 'orders.json')))
    const L2 = Ledger.open({ merchant: fixture(), dir, secret })
    assert.equal(L2.collections.orders.length, 1)
    assert.equal(L2.collections.orders[0].status, 'completed')
    assert.equal(L2.collections.deliveries[0].redemptions, 1)

    // 幂等重放：同一事件再次注入 → duplicate
    const dup = L2.verifyPaymentEvent({ payload: event, headers: { 'x-dsh-signature': signEvent(event, secret) } })
    assert.ok(dup.ok && dup.duplicate === true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('e2e：工单与转人工全程可用', () => {
  const L = Ledger.open({ merchant: fixture(), dir: null, secret })
  const t = L.createSupportTicket({ subject: '支付后没收到货', order_id: 'ord_none' })
  // 不存在的订单号 → 结构化失败，不抛异常
  assert.equal(t.ok, false)
  const t2 = L.createSupportTicket({ subject: '咨询课程内容' })
  assert.ok(t2.ok)
  assert.equal(t2.ticket.status, 'open')
  const h = L.handoffToHuman({ reason: '客户要求人工' })
  assert.ok(h.ok)
  assert.ok(h.channel)
  assert.ok(h.reference)
})
