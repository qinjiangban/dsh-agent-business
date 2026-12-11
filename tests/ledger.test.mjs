import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ledger, approvalFor } from '../lib/ledger.js'
import { normalizeMerchant } from '../lib/schema.js'
import { signEvent } from '../lib/payments.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = normalizeMerchant(JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')))
const secret = 'test-secret'

const make = (tier = 'full_transaction') => {
  const m = structuredClone(fixture)
  m.capabilities.tier = tier
  return Ledger.open({ merchant: m, dir: null, secret })
}

const paidEvent = (checkout_id, amount = '199.00') => ({
  event_id: `evt-${checkout_id}`,
  checkout_id,
  amount,
  currency: 'CNY',
  status: 'paid',
  occurred_at: '2026-12-10T10:00:00+08:00',
})

test('报价：折扣四舍五入与限额校验', () => {
  const L = make()
  const q = L.calculateQuote({ item_id: 'demo-ebook', quantity: 2, discount_pct: 5 })
  assert.ok(q.ok)
  assert.equal(q.quote.subtotal, '398.00')
  assert.equal(q.quote.discount, '19.90')
  assert.equal(q.quote.total, '378.10')
  const over = L.calculateQuote({ item_id: 'demo-ebook', quantity: 1, discount_pct: 50 })
  assert.equal(over.ok, false)
  assert.equal(over.code, 'DISCOUNT_EXCEEDS_LIMIT')
})

test('订单：幂等键去重，超限拒绝', () => {
  const L = make()
  const o1 = L.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  assert.ok(o1.ok)
  assert.equal(o1.order.status, 'created')
  const o2 = L.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  assert.ok(o2.ok && o2.duplicate === true)
  assert.equal(o2.order.order_id, o1.order.order_id)
  assert.equal(L.createOrder({ client_order_id: 'c2' }).ok, false)
  const over = L.createOrder({ client_order_id: 'c3', item_id: 'demo-ebook', quantity: 3 })
  assert.equal(over.ok, false)
  assert.equal(over.code, 'ORDER_EXCEEDS_LIMIT')
})

test('库存：fixed 库存不足拒绝', () => {
  const L = make()
  const r = L.createOrder({ client_order_id: 'c1', item_id: 'demo-physical', quantity: 4 })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'OUT_OF_STOCK')
})

test('收银台：复用未支付收银台', () => {
  const L = make()
  L.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  const o = L.collections.orders[0]
  const chk1 = L.createCheckout({ order_id: o.order_id })
  assert.ok(chk1.ok)
  assert.equal(chk1.checkout.kind, 'dry_run')
  const chk2 = L.createCheckout({ order_id: o.order_id })
  assert.ok(chk2.ok && chk2.duplicate === true)
  assert.equal(chk2.checkout.checkout_id, chk1.checkout.checkout_id)
})

test('支付核验：验签失败/金额不符拒绝入账', () => {
  const L = make()
  L.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  const o = L.collections.orders[0]
  L.createCheckout({ order_id: o.order_id })
  const chk = L.collections.checkouts[0]
  const event = paidEvent(chk.checkout_id)
  const badSig = L.verifyPaymentEvent({ payload: event, headers: {} })
  assert.equal(badSig.ok, false)
  assert.equal(badSig.code, 'EVENT_SIGNATURE_INVALID')
  const badAmountEvent = { ...paidEvent(chk.checkout_id, '1.00'), event_id: 'evt-bad-amount' }
  const badAmt = L.verifyPaymentEvent({ payload: badAmountEvent, headers: { 'x-dsh-signature': signEvent(badAmountEvent, secret) } })
  assert.equal(badAmt.ok, false)
  assert.equal(badAmt.code, 'EVENT_AMOUNT_MISMATCH')
  assert.equal(L.collections.events.filter(e => e.status === 'rejected').length, 2)
})

test('支付核验：正确事件入账且幂等', () => {
  const L = make()
  L.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  const o = L.collections.orders[0]
  L.createCheckout({ order_id: o.order_id })
  const chk = L.collections.checkouts[0]
  const event = paidEvent(chk.checkout_id)
  const r1 = L.verifyPaymentEvent({ payload: event, headers: { 'x-dsh-signature': signEvent(event, secret) } })
  assert.ok(r1.ok)
  assert.equal(r1.order_status, 'paid')
  const r2 = L.verifyPaymentEvent({ payload: event, headers: { 'x-dsh-signature': signEvent(event, secret) } })
  assert.ok(r2.ok && r2.duplicate === true)
  assert.equal(L.collections.events.filter(e => e.status === 'verified').length, 1)
})

test('交付：未付款拒绝，付款后签发并核销计数', () => {
  const L = make()
  L.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  const o = L.collections.orders[0]
  assert.equal(L.deliverDigitalGood({ order_id: o.order_id }).code, 'ORDER_NOT_PAID')
  L.createCheckout({ order_id: o.order_id })
  const event = paidEvent(L.collections.checkouts[0].checkout_id)
  L.verifyPaymentEvent({ payload: event, headers: { 'x-dsh-signature': signEvent(event, secret) } })
  const d = L.deliverDigitalGood({ order_id: o.order_id })
  assert.ok(d.ok)
  assert.ok(d.token.includes('.'))
  const r1 = L.redeemDownloadToken({ token: d.token })
  assert.ok(r1.ok)
  assert.equal(r1.redemptions, 1)
  const r2 = L.redeemDownloadToken({ token: d.token })
  assert.ok(r2.ok)
  assert.equal(r2.redemptions, 2)
  const r3 = L.redeemDownloadToken({ token: d.token })
  assert.ok(r3.ok)
  const r4 = L.redeemDownloadToken({ token: d.token })
  assert.equal(r4.ok, false)
  assert.equal(r4.code, 'DELIVERY_DEPLETED')
  assert.equal(L.collections.orders[0].status, 'completed')
})

test('退款：已交付拒绝，未交付按限额标记审批', () => {
  const L = make()
  L.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  const o = L.collections.orders[0]
  L.createCheckout({ order_id: o.order_id })
  const event = paidEvent(L.collections.checkouts[0].checkout_id)
  L.verifyPaymentEvent({ payload: event, headers: { 'x-dsh-signature': signEvent(event, secret) } })
  const d = L.deliverDigitalGood({ order_id: o.order_id })
  L.redeemDownloadToken({ token: d.token })
  const denied = L.requestRefund({ order_id: o.order_id, client_refund_id: 'r1' })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'REFUND_DENIED')

  // 未交付订单：小额退款无需审批，超额标记审批
  L.createOrder({ client_order_id: 'c2', item_id: 'demo-ebook', quantity: 1 })
  const o2 = L.collections.orders.find(o => o.client_order_id === 'c2')
  L.createCheckout({ order_id: o2.order_id })
  const event2 = paidEvent(L.collections.checkouts.find(c => c.order_id === o2.order_id).checkout_id)
  L.verifyPaymentEvent({ payload: event2, headers: { 'x-dsh-signature': signEvent(event2, secret) } })
  const small = L.requestRefund({ order_id: o2.order_id, client_refund_id: 'r2', amount: '30.00' })
  assert.ok(small.ok)
  assert.equal(small.refund.approval_required, false)
  const big = L.requestRefund({ order_id: o2.order_id, client_refund_id: 'r3', amount: '100.00' })
  assert.ok(big.ok)
  assert.equal(big.refund.approval_required, true)
})

test('退款出账：审批后记账、订单回滚、权益撤销', () => {
  const L = make()
  L.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  const o = L.collections.orders[0]
  L.createCheckout({ order_id: o.order_id })
  const event = paidEvent(L.collections.checkouts[0].checkout_id)
  L.verifyPaymentEvent({ payload: event, headers: { 'x-dsh-signature': signEvent(event, secret) } })
  const req = L.requestRefund({ order_id: o.order_id, client_refund_id: 'r1', amount: '199.00' })
  const issue = L.issueRefund({ refund_id: req.refund.refund_id, actor: 'tester' })
  assert.ok(issue.ok)
  assert.equal(L.collections.orders[0].status, 'refunded')
  assert.equal(L.collections.checkouts[0].status, 'refunded')
  assert.equal(issue.refund.status, 'processed')
  const again = L.issueRefund({ refund_id: req.refund.refund_id })
  assert.equal(again.ok, false)
  assert.equal(again.code, 'REFUND_NOT_PROCESSABLE')
})

test('取消：未支付可取消，已支付拒绝', () => {
  const L = make()
  L.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  const o = L.collections.orders[0]
  assert.ok(L.cancelOrder({ order_id: o.order_id, reason: '不要了' }).ok)
  assert.equal(L.collections.orders[0].status, 'cancelled')
  assert.equal(L.cancelOrder({ order_id: o.order_id }).code, 'ORDER_NOT_CANCELLABLE')
})

test('档位闸门：低档位拒绝建单与出账', () => {
  const G = make('guided_sales')
  const r1 = G.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook' })
  assert.equal(r1.ok, false)
  assert.equal(r1.code, 'TIER_DENIED')
  const C = make('checkout_redirect')
  C.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  const r2 = C.issueRefund({ refund_id: 'rf_x' })
  assert.equal(r2.code, 'TIER_DENIED')
})

test('审批判定：出账必审批，超额退款需审批', () => {
  const m = structuredClone(fixture)
  assert.ok(approvalFor(m, 'issue_refund').needs)
  assert.ok(approvalFor(m, 'request_refund', { amountCents: 10000 }).needs)
  assert.ok(!approvalFor(m, 'request_refund', { amountCents: 3000 }).needs)
  assert.ok(!approvalFor(m, 'create_order', { amountCents: 10000 }).needs)
})

test('物流：登记与确认收货', () => {
  const L = make()
  L.createOrder({ client_order_id: 'c1', item_id: 'demo-physical', quantity: 1 })
  const o = L.collections.orders[0]
  L.createCheckout({ order_id: o.order_id })
  const event = paidEvent(L.collections.checkouts[0].checkout_id, '59.00')
  L.verifyPaymentEvent({ payload: event, headers: { 'x-dsh-signature': signEvent(event, secret) } })
  const t = L.trackShipment({ order_id: o.order_id, carrier: '顺丰', tracking_no: 'SF123' })
  assert.ok(t.ok)
  assert.equal(t.status, 'in_transit')
  assert.ok(L.confirmReceipt({ order_id: o.order_id }).ok)
  assert.equal(L.collections.orders[0].status, 'completed')
})

test('UTP 两级标识：草案无 transaction_id，complete 后生成', () => {
  const L = make()
  const draft = L.createOrder({ client_order_id: 'ctx-1', item_id: 'demo-ebook', defer_complete: true })
  assert.equal(draft.ok, true)
  assert.equal(draft.order.status, 'draft')
  assert.match(draft.order.trade_context_id, /^utp-ctx-[0-9a-f-]{36}$/)
  assert.equal(draft.order.transaction_id, null)

  const blocked = L.createCheckout({ order_id: draft.order.order_id })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'PURCHASE.COMPLETE.REQUIRED')

  const done = L.completeOrder({ order_id: draft.order.order_id })
  assert.equal(done.ok, true)
  assert.match(done.order.transaction_id, /^utp-txn-[0-9a-f-]{36}$/)
  assert.equal(done.order.status, 'created')

  const again = L.completeOrder({ order_id: draft.order.order_id })
  assert.equal(again.duplicate, true)
  assert.equal(again.order.transaction_id, done.order.transaction_id)
})

test('StateView：状态单调递增，valid_next_actions 跟随状态', () => {
  const L = make()
  const o = L.createOrder({ client_order_id: 'sv-1', item_id: 'demo-ebook' })
  assert.equal(o.order.state_view.state, 'PURCHASING')
  assert.equal(o.order.state_view.state_version, 1)
  assert.equal(o.order.state_view.transaction_id, o.order.transaction_id)
  assert.match(o.order.state_view.trade_context_id, /^utp-ctx-/)

  const got = L.getOrder({ order_id: o.order.order_id })
  assert.deepEqual(got.valid_next_actions, ['utp.pay.initiate', 'utp.purchase.cancel'])

  const c = L.createCheckout({ order_id: o.order.order_id })
  const ev = paidEvent(c.checkout.checkout_id)
  L.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, secret) } })
  const paid = L.getOrder({ order_id: o.order.order_id })
  assert.equal(paid.order.state_view.state, 'PAYING')
  assert.equal(paid.order.state_view.state_version, 2)
})

test('报价链：询盘 → 还价 → 锁定条款', () => {
  const L = make()
  const q = L.requestQuote({ client_quote_id: 'q-1', item_id: 'demo-ebook', quantity: 1, target_price: '80.00' })
  assert.equal(q.ok, true)
  assert.equal(q.quote.status, 'inquiry')
  assert.match(q.quote.trade_context_id, /^utp-ctx-/)

  const dup = L.requestQuote({ client_quote_id: 'q-1', item_id: 'demo-ebook', quantity: 1 })
  assert.equal(dup.duplicate, true)

  const c = L.counterOfferQuote({ quote_id: q.quote.quote_id, price: '90.00', side: 'seller' })
  assert.equal(c.rounds, 1)

  const b = L.bindQuote({ quote_id: q.quote.quote_id })
  assert.equal(b.binding_terms.unit_price, '90.00')
  assert.equal(b.quote.status, 'bound')

  const again = L.bindQuote({ quote_id: q.quote.quote_id })
  assert.equal(again.duplicate, true)
})

test('拒收：登记后仍在 FULFILLING 并可转争议', () => {
  const L = make()
  const o = L.createOrder({ client_order_id: 'rj-1', item_id: 'demo-ebook' })
  const c = L.createCheckout({ order_id: o.order.order_id })
  const ev = paidEvent(c.checkout.checkout_id)
  L.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, secret) } })
  L.deliverDigitalGood({ order_id: o.order.order_id })

  const r = L.rejectReceipt({ order_id: o.order.order_id, reason: '文件损坏' })
  assert.equal(r.ok, true)
  assert.equal(r.status, 'rejected')
  assert.deepEqual(r.valid_next_actions, ['utp.resolve.raise'])
  assert.equal(L.getOrder({ order_id: o.order.order_id }).order.state_view.state, 'FULFILLING')
})

test('幂等冲突：同键不同内容返回 TRANSPORT.IDEMPOTENCY_CONFLICT', () => {
  const L = make()
  L.createOrder({ client_order_id: 'dup-1', item_id: 'demo-ebook', quantity: 1 })
  const r = L.createOrder({ client_order_id: 'dup-1', item_id: 'demo-ebook', quantity: 2 })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'TRANSPORT.IDEMPOTENCY_CONFLICT')
})

test('争议链：发起 → DISPUTED 记 previous_state，调解后恢复', () => {
  const L = make()
  const o = L.createOrder({ client_order_id: 'dsp-1', item_id: 'demo-ebook' })
  const c = L.createCheckout({ order_id: o.order.order_id })
  const ev = paidEvent(c.checkout.checkout_id)
  L.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, secret) } })

  const d = L.raiseDispute({ order_id: o.order.order_id, reason: '未收到货', claim_amount: '199.00' })
  assert.equal(d.ok, true)
  assert.equal(d.dispute.previous_state, 'PAYING')

  const after = L.getOrder({ order_id: o.order.order_id })
  assert.equal(after.order.state_view.state, 'DISPUTED')
  assert.equal(after.order.state_view.previous_state, 'PAYING')

  const m = L.mediateDispute({ dispute_id: d.dispute.dispute_id, resolution: '补发', compensation_amount: '10.00' })
  assert.equal(m.ok, true)
  assert.equal(m.dispute.compensation_amount, '10.00')
  assert.equal(L.getOrder({ order_id: o.order.order_id }).order.state_view.state, 'PAYING')
})

test('争议链：仲裁买家胜诉 → 订单退款收敛为 CANCELLED', () => {
  const L = make()
  const o = L.createOrder({ client_order_id: 'dsp-2', item_id: 'demo-ebook' })
  const c = L.createCheckout({ order_id: o.order.order_id })
  const ev = paidEvent(c.checkout.checkout_id)
  L.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, secret) } })
  const d = L.raiseDispute({ order_id: o.order.order_id, reason: '质量问题' })
  const a = L.arbitrateDispute({ dispute_id: d.dispute.dispute_id, ruling: 'buyer' })
  assert.equal(a.ok, true)
  const after = L.getOrder({ order_id: o.order.order_id })
  assert.equal(after.order.status, 'refunded')
  assert.equal(after.order.state_view.state, 'CANCELLED')
})
