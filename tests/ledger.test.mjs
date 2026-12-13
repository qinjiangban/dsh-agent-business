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
  // checkout_redirect 能收款就要能完成退款闭环：出账不再是档位闸门，
  // 真正的防线是工具层的强制人工审批（见 approvalFor）
  const C = make('checkout_redirect')
  C.createOrder({ client_order_id: 'c1', item_id: 'demo-ebook', quantity: 1 })
  const r2 = C.issueRefund({ refund_id: 'rf_x' })
  assert.equal(r2.code, 'UNKNOWN_REFUND')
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

// ---------- 库存占用（下单即锁，取消/退款释放） ----------

test('库存：下单即占用，取消后释放，杜绝超卖', () => {
  const L = make()
  const inv0 = L.checkInventory({ item_id: 'demo-physical' })
  assert.equal(inv0.stock, 3)
  assert.equal(inv0.committed, 0)
  assert.equal(inv0.available, 3)

  const a = L.createOrder({ client_order_id: 'inv-1', item_id: 'demo-physical', quantity: 2 })
  assert.ok(a.ok)
  const inv1 = L.checkInventory({ item_id: 'demo-physical' })
  assert.equal(inv1.stock, 3) // 商家申报总量不变
  assert.equal(inv1.committed, 2)
  assert.equal(inv1.available, 1)

  // 只剩 1 件，要 2 件必须拒绝（修复前会放行，导致超卖）
  const b = L.createOrder({ client_order_id: 'inv-2', item_id: 'demo-physical', quantity: 2 })
  assert.equal(b.ok, false)
  assert.equal(b.code, 'OUT_OF_STOCK')
  assert.equal(b.details.available, 1)

  // 取消 → 释放
  assert.ok(L.cancelOrder({ order_id: a.order.order_id }).ok)
  const inv2 = L.checkInventory({ item_id: 'demo-physical' })
  assert.equal(inv2.committed, 0)
  assert.equal(inv2.available, 3)
})

test('库存：已成交继续占用，退款出账后才回补', () => {
  const L = make()
  const o = L.createOrder({ client_order_id: 'inv-3', item_id: 'demo-physical', quantity: 2 })
  assert.ok(o.ok)
  const chk = L.createCheckout({ order_id: o.order.order_id })
  assert.ok(chk.ok)
  const ev = {
    event_id: 'evt-inv-3',
    checkout_id: chk.checkout.checkout_id,
    amount: '118.00',
    currency: 'CNY',
    status: 'paid',
    occurred_at: '2026-12-10T10:00:00+08:00',
  }
  assert.ok(L.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, secret) } }).ok)
  assert.equal(L.checkInventory({ item_id: 'demo-physical' }).available, 1)

  const rf = L.requestRefund({ order_id: o.order.order_id, client_refund_id: 'rf-inv-3' })
  assert.ok(rf.ok)
  // 申请中仍占用：钱还没退，货还没回来
  assert.equal(L.checkInventory({ item_id: 'demo-physical' }).available, 1)

  const issued = L.issueRefund({ refund_id: rf.refund.refund_id, actor: 'owner' })
  assert.ok(issued.ok)
  assert.equal(L.checkInventory({ item_id: 'demo-physical' }).available, 3)
})

test('库存：非 fixed 库存源不由账本裁定', () => {
  const L = make()
  // demo-ebook 是 realtime_tool 源，账本不介入
  const inv = L.checkInventory({ item_id: 'demo-ebook' })
  assert.equal(inv.available, null)
  assert.equal(inv.committed, null)
  assert.equal(inv.bookable, true)
  // 无库存上限：数量只受订单金额限额约束（2×199=398 < 500）
  assert.ok(L.createOrder({ client_order_id: 'rt-1', item_id: 'demo-ebook', quantity: 2 }).ok)
})

// ---------- 报价条款约束 ----------

test('报价条款：未锁定/范围不符/过期一律拒绝，条款价成交且不叠加折扣', () => {
  let t = Date.parse('2026-12-10T10:00:00Z')
  const m = structuredClone(fixture)
  m.capabilities.tier = 'full_transaction'
  const L = Ledger.open({ merchant: m, dir: null, secret, now: () => t })

  const q = L.requestQuote({ client_quote_id: 'q-1', item_id: 'demo-physical', quantity: 1, target_price: '50.00' })
  assert.ok(q.ok)
  const qid = q.quote.quote_id

  // 1) 未锁定条款不能下单
  const notBound = L.createOrder({ client_order_id: 'qo-1', item_id: 'demo-physical', quantity: 1, quote_ref: qid })
  assert.equal(notBound.code, 'NEGOTIATE.QUOTE.NOT_OPEN')

  // 2) 商家还价后锁定
  assert.ok(L.counterOfferQuote({ quote_id: qid, price: '50.00', side: 'seller' }).ok)
  const bound = L.bindQuote({ quote_id: qid, expires_in_seconds: 600 })
  assert.ok(bound.ok)
  assert.equal(bound.binding_terms.unit_price, '50.00')

  // 3) 数量与条款不符
  const wrongQty = L.createOrder({ client_order_id: 'qo-2', item_id: 'demo-physical', quantity: 2, quote_ref: qid })
  assert.equal(wrongQty.code, 'NEGOTIATE.QUOTE.SCOPE_MISMATCH')

  // 4) 条款价成交，且不允许再叠加折扣
  const stacked = L.createOrder({ client_order_id: 'qo-3', item_id: 'demo-physical', quantity: 1, quote_ref: qid, discount_pct: 5 })
  assert.equal(stacked.ok, false)
  assert.equal(stacked.code, 'INVALID_AMOUNT')

  const okOrder = L.createOrder({ client_order_id: 'qo-4', item_id: 'demo-physical', quantity: 1, quote_ref: qid })
  assert.ok(okOrder.ok)
  assert.equal(okOrder.order.unit_price, '50.00') // 不是 list price 59.00
  assert.equal(okOrder.order.total, '50.00')
  assert.equal(okOrder.order.quote_terms.unit_price, '50.00')

  // 5) 过期后拒绝
  t += 601 * 1000
  const expired = L.createOrder({ client_order_id: 'qo-5', item_id: 'demo-physical', quantity: 1, quote_ref: qid })
  assert.equal(expired.code, 'NEGOTIATE.QUOTE.EXPIRED')
})

test('报价条款：即时报价（不落库）的 quote_id 只作溯源，不拦截下单', () => {
  const L = make()
  const q = L.calculateQuote({ item_id: 'demo-ebook', quantity: 1 })
  assert.ok(q.ok)
  const o = L.createOrder({ client_order_id: 'trace-1', item_id: 'demo-ebook', quantity: 1, quote_ref: q.quote.quote_id })
  assert.ok(o.ok)
  assert.equal(o.order.quote_terms, null)
  assert.equal(o.order.total, '199.00')
})

test('库存：草案也占库存，且必须可取消（否则永久锁死）', () => {
  const L = make()
  const draft = L.createOrder({
    client_order_id: 'draft-1',
    item_id: 'demo-physical',
    quantity: 2,
    defer_complete: true,
  })
  assert.ok(draft.ok)
  assert.equal(draft.order.status, 'draft')
  assert.equal(draft.order.transaction_id, null)
  // 草案同样占用，防止两段式下单期间被超卖
  assert.equal(L.checkInventory({ item_id: 'demo-physical' }).available, 1)

  const cancelled = L.cancelOrder({ order_id: draft.order.order_id, reason: '买家放弃' })
  assert.ok(cancelled.ok)
  assert.equal(L.checkInventory({ item_id: 'demo-physical' }).available, 3)
})

// ---------- 规格定价：绝对价与相对加价两种写法 ----------

test('规格：price_delta 相对基价加价，支持负加价', () => {
  const L = make()
  const m = L.merchant
  const item = m.catalog.find((i) => i.item_id === 'demo-physical')
  item.variants = [
    { variant_id: 'v-small', name: '小份', price_delta: '-10.00' },
    { variant_id: 'v-large', name: '大份', price_delta: '20.00' },
    { variant_id: 'v-abs', name: '绝对价', price: { amount: '99.00', currency: 'CNY' } },
  ]
  const base = L.calculateQuote({ item_id: 'demo-physical', quantity: 1 })
  assert.equal(base.quote.total, '59.00')
  assert.equal(L.calculateQuote({ item_id: 'demo-physical', quantity: 1, variant_id: 'v-small' }).quote.total, '49.00')
  assert.equal(L.calculateQuote({ item_id: 'demo-physical', quantity: 1, variant_id: 'v-large' }).quote.total, '79.00')
  assert.equal(L.calculateQuote({ item_id: 'demo-physical', quantity: 1, variant_id: 'v-abs' }).quote.total, '99.00')

  const o = L.createOrder({ client_order_id: 'var-1', item_id: 'demo-physical', quantity: 2, variant_id: 'v-large' })
  assert.ok(o.ok)
  assert.equal(o.order.total, '158.00')
})
