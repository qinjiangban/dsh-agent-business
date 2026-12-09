import test from 'node:test'
import assert from 'node:assert/strict'
import { signEvent, verifyWebhookSignature, normalizePaymentEvent, buildCheckoutPayload } from '../lib/payments.js'

const secret = 'test-secret'
const event = {
  event_id: 'evt-1',
  checkout_id: 'chk-1',
  amount: '199.00',
  currency: 'CNY',
  status: 'paid',
  occurred_at: '2026-12-10T10:00:00+08:00',
}

test('验签：正确签名通过', () => {
  const headers = { 'x-dsh-signature': signEvent(event, secret) }
  assert.deepEqual(verifyWebhookSignature(event, headers, secret), { ok: true })
})

test('验签：缺签名头拒绝', () => {
  const r = verifyWebhookSignature(event, {}, secret)
  assert.equal(r.ok, false)
})

test('验签：篡改事件拒绝', () => {
  const headers = { 'x-dsh-signature': signEvent(event, secret) }
  const tampered = { ...event, amount: '1.00' }
  assert.equal(verifyWebhookSignature(tampered, headers, secret).ok, false)
})

test('验签：错误密钥拒绝', () => {
  const headers = { 'x-dsh-signature': signEvent(event, 'other-secret') }
  assert.equal(verifyWebhookSignature(event, headers, secret).ok, false)
})

test('归一化：内部形状直通', () => {
  const r = normalizePaymentEvent(event)
  assert.ok(r.ok)
  assert.equal(r.event.event_id, 'evt-1')
})

test('归一化：缺字段拒绝', () => {
  assert.equal(normalizePaymentEvent({ event_id: 'x' }).ok, false)
  assert.equal(normalizePaymentEvent({ event_id: 'x', checkout_id: 'y', status: 'pending' }).ok, false)
  assert.equal(normalizePaymentEvent(null).ok, false)
})

test('收银台载荷：dry_run 生成支付链接占位', () => {
  const rail = { rail_id: 'r1', kind: 'dry_run', checkout_mode: 'payment_link', status: 'connected' }
  const checkout = { checkout_id: 'chk-1', order_id: 'ord-1', amount: '199.00', currency: 'CNY', created_at: '2026-12-10T10:00:00Z' }
  const payload = buildCheckoutPayload(rail, checkout, null)
  assert.equal(payload.kind, 'dry_run')
  assert.match(payload.kind_payload.payment_link, /dry-run/)
})
