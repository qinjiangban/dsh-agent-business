import test from 'node:test'
import assert from 'node:assert/strict'
import { toErrorEnvelope } from '../lib/errors.js'

test('错误信封：补齐 UTP 标准字段并保留旧顶层字段', () => {
  const r = toErrorEnvelope(
    { ok: false, code: 'OUT_OF_STOCK', message: '缺货', details: { item_id: 'demo-ebook' } },
    { requestId: 'req-1' },
  )
  assert.equal(r.ok, false)
  assert.equal(r.code, 'OUT_OF_STOCK')
  assert.equal(r.error.code, 'OUT_OF_STOCK')
  assert.equal(r.error.severity, 'warning')
  assert.equal(r.error.retryable, true)
  assert.equal(r.error.retry_after, 60)
  assert.equal(r.error.request_id, 'req-1')
  assert.match(r.error.timestamp, /^\d{4}-\d{2}-\d{2}T/)
  assert.deepEqual(r.error.details, { item_id: 'demo-ebook' })
})

test('错误信封：成功结果原样返回，不擅自加 error', () => {
  const ok = { ok: true, order: { order_id: 'ord_1' } }
  assert.equal(toErrorEnvelope(ok), ok)
})

test('错误信封：未知错误码默认 error 且不可重试', () => {
  const r = toErrorEnvelope({ ok: false, code: 'SOMETHING_NEW', message: 'x' }, { requestId: 'req-2' })
  assert.equal(r.error.severity, 'error')
  assert.equal(r.error.retryable, false)
  assert.equal(r.error.retry_after, null)
  assert.equal(r.error.request_id, 'req-2')
})

test('错误信封：Mandate 错误按规范码透出且不可重试', () => {
  const r = toErrorEnvelope({ ok: false, code: 'MANDATE_SCOPE_MISMATCH', message: '金额不一致' }, { requestId: 'req-3' })
  assert.equal(r.error.code, 'MANDATE_SCOPE_MISMATCH')
  assert.equal(r.error.retryable, false)
  assert.equal(r.error.severity, 'error')
})
