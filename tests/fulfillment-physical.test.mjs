import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { normalizeMerchant, validateMerchant, TRACKING_STATUSES } from '../lib/schema.js'
import { Ledger } from '../lib/ledger.js'
import { signEvent } from '../lib/payments.js'

const here = dirname(fileURLToPath(import.meta.url))
const rawFixture = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
const secret = 'test-secret'

function makeMerchant(logistics) {
  const m = structuredClone(rawFixture)
  m.capabilities.tier = 'full_transaction'
  if (logistics !== undefined) m.dsh.delivery.logistics = logistics
  return normalizeMerchant(m)
}

function makeLedger(dir = null, logistics = undefined) {
  return Ledger.open({ merchant: makeMerchant(logistics), dir, secret })
}

function paidPhysicalOrder(L, clientOrderId = 'ship-1') {
  const o = L.createOrder({ client_order_id: clientOrderId, item_id: 'demo-physical', quantity: 1 })
  assert.equal(o.ok, true)
  const c = L.createCheckout({ order_id: o.order.order_id })
  assert.equal(c.ok, true)
  const ev = {
    event_id: `evt-${c.checkout.checkout_id}`,
    checkout_id: c.checkout.checkout_id,
    amount: '59.00',
    currency: 'CNY',
    status: 'paid',
    occurred_at: '2026-12-18T09:00:00+08:00',
  }
  const p = L.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, secret) } })
  assert.equal(p.ok, true)
  return o.order.order_id
}

test('schema：物流配置校验（模板须 http(s) 且建议含 {tracking_no}）', () => {
  assert.deepEqual(TRACKING_STATUSES, ['picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'exception'])

  const ok = validateMerchant({
    ...rawFixture,
    dsh: { ...rawFixture.dsh, delivery: { ...rawFixture.dsh.delivery, logistics: { carrier: '顺丰', tracking_url_template: 'https://track.example.com/?no={tracking_no}' } } },
  })
  assert.equal(ok.ok, true)

  const badUrl = validateMerchant({
    ...rawFixture,
    dsh: { ...rawFixture.dsh, delivery: { ...rawFixture.dsh.delivery, logistics: { tracking_url_template: 'ftp://x' } } },
  })
  assert.equal(badUrl.ok, false)

  const noPlaceholder = validateMerchant({
    ...rawFixture,
    dsh: { ...rawFixture.dsh, delivery: { ...rawFixture.dsh.delivery, logistics: { tracking_url_template: 'https://track.example.com/query' } } },
  })
  assert.equal(noPlaceholder.ok, true)
  assert.ok(noPlaceholder.warnings.some((w) => w.path === 'dsh.delivery.logistics.tracking_url_template'))
})

test('物流时间线：逐节点追加、批量 events、默认承运商与查询链接', () => {
  const logistics = { carrier: '顺丰', tracking_url_template: 'https://track.example.com/query?no={tracking_no}' }
  const L = makeLedger(null, logistics)
  const orderId = paidPhysicalOrder(L)

  const t1 = L.trackShipment({
    order_id: orderId,
    tracking_no: 'SF123456',
    status: 'picked_up',
    location: '上海仓',
    note: '已揽收',
    event_at: '2026-12-18T08:00:00.000Z',
  })
  assert.equal(t1.ok, true)
  assert.equal(t1.tracking_status, 'picked_up')
  assert.equal(t1.status, 'in_transit')
  assert.equal(t1.carrier, '顺丰')
  assert.equal(t1.tracking_events.length, 1)
  assert.equal(t1.tracking_events[0].location, '上海仓')
  assert.equal(t1.tracking_url, 'https://track.example.com/query?no=SF123456')

  const t2 = L.trackShipment({
    order_id: orderId,
    status: 'in_transit',
    events: [
      { status: 'in_transit', at: '2026-12-18T12:00:00.000Z', location: '南京转运中心' },
      { status: 'out_for_delivery', at: '2026-12-18T18:00:00.000Z', location: '上海浦东' },
    ],
  })
  assert.equal(t2.ok, true)
  assert.equal(t2.tracking_events.length, 4)
  assert.equal(t2.tracking_status, 'in_transit')

  const bad = L.trackShipment({ order_id: orderId, status: 'teleported' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'FULFILLMENT.INVALID_TRACKING_STATUS')

  const t3 = L.trackShipment({ order_id: orderId, status: 'delivered', note: '已签收' })
  assert.equal(t3.tracking_status, 'delivered')
  assert.equal(t3.status, 'delivered')

  const view = L.getFulfillmentStatus({ order_id: orderId })
  assert.equal(view.deliveries.length, 1)
  assert.equal(view.deliveries[0].tracking_events.length, 5)
  assert.equal(view.deliveries[0].tracking_url, 'https://track.example.com/query?no=SF123456')
  assert.equal(view.deliveries[0].tracking_status, 'delivered')
})

test('签收回执：confirm_receipt 记录 POD，审计只记是否带签收回执（不含签收人原文）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pod-'))
  try {
    const L = makeLedger(dir)
    const orderId = paidPhysicalOrder(L)
    L.trackShipment({ order_id: orderId, carrier: '中通', tracking_no: 'ZT888', status: 'delivered' })

    const r = L.confirmReceipt({
      order_id: orderId,
      signature_ref: 'https://cdn.example.com/pod/ZT888.jpg',
      received_by: '前台王女士',
      received_at: '2026-12-18T15:00:00.000Z',
      note: '本人签收',
    })
    assert.equal(r.ok, true)
    assert.equal(r.order_status, 'completed')
    assert.equal(r.proof_of_delivery.signature_ref, 'https://cdn.example.com/pod/ZT888.jpg')
    assert.equal(r.proof_of_delivery.received_by, '前台王女士')
    assert.equal(r.proof_of_delivery.received_at, '2026-12-18T15:00:00.000Z')
    assert.equal(r.proof_of_delivery.note, '本人签收')

    const view = L.getFulfillmentStatus({ order_id: orderId })
    assert.equal(view.deliveries[0].status, 'confirmed')
    assert.equal(view.deliveries[0].proof_of_delivery.signature_ref, 'https://cdn.example.com/pod/ZT888.jpg')
    assert.equal(L.getOrder({ order_id: orderId }).order.state_view.state, 'SETTLED')

    const auditDir = join(dir, 'audit')
    const auditText = readdirSync(auditDir).map((f) => readFileSync(join(auditDir, f), 'utf8')).join('\n')
    const rec = auditText.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.action === 'delivery.confirmed')
    assert.ok(rec)
    assert.equal(rec.has_signature, true)
    assert.equal(auditText.includes('前台王女士'), false, '审计不得包含签收人原文')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('拒收：记录拒收原因与证据引用，审计留痕，可转争议', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-reject-'))
  try {
    const L = makeLedger(dir)
    const orderId = paidPhysicalOrder(L, 'reject-1')
    L.trackShipment({ order_id: orderId, tracking_no: 'YZ0001', status: 'delivered' })
    const r = L.rejectReceipt({ order_id: orderId, reason: '外包装破损', evidence_ref: 'photo://broken-box-1' })
    assert.equal(r.ok, true)
    assert.equal(r.status, 'rejected')
    const view = L.getFulfillmentStatus({ order_id: orderId })
    assert.equal(view.deliveries[0].reject_reason, '外包装破损')
    assert.equal(view.deliveries[0].evidence_ref, 'photo://broken-box-1')
    assert.equal(view.deliveries[0].rejection.reason, '外包装破损')
    assert.equal(L.getOrder({ order_id: orderId }).order.state_view.state, 'FULFILLING')

    const auditText = readdirSync(join(dir, 'audit')).map((f) => readFileSync(join(dir, 'audit', f), 'utf8')).join('\n')
    assert.ok(auditText.includes('"action":"delivery.rejected"'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
