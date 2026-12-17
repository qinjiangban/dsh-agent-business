import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Ledger } from '../lib/ledger.js'
import { normalizeMerchant } from '../lib/schema.js'
import { signEvent } from '../lib/payments.js'
import {
  buildEvidenceBundle,
  verifyEvidenceBundle,
  normalizeEvidenceItems,
  readEvidenceBundle,
} from '../lib/evidence-bundle.js'
import { createBackendHandler } from '../lib/backend.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = normalizeMerchant(JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')))
const secret = 'test-secret'
const merchant = fixture

const paidEvent = (checkout_id, amount = '199.00') => ({
  event_id: `evt-${checkout_id}`,
  checkout_id,
  amount,
  currency: 'CNY',
  status: 'paid',
  occurred_at: '2026-12-10T10:00:00+08:00',
})

test('证据包：规范化、去重与非法输入', () => {
  const items = normalizeEvidenceItems({
    evidence_refs: ['log://order/timeline'],
    evidence_items: [
      { ref: 'https://cdn.example.com/a.jpg', kind: 'photo', sha256: 'A'.repeat(64), captured_at: '2026-12-17T10:00:00Z', note: '开箱' },
      { ref: 'log://order/timeline' }, // 与 evidence_refs 重复，应去重
    ],
  })
  assert.equal(items.length, 2)
  assert.equal(items[0].kind, 'photo')
  assert.equal(items[0].sha256, 'a'.repeat(64))
  assert.equal(items[1].ref, 'log://order/timeline')

  assert.throws(() => normalizeEvidenceItems({ evidence_refs: [{ ref: 'x', kind: 'audio' }] }), (e) => e.code === 'EVIDENCE.INVALID')
  assert.throws(() => normalizeEvidenceItems({ evidence_refs: [{ ref: 'x', sha256: 'not-hex' }] }), (e) => e.code === 'EVIDENCE.INVALID')
  assert.throws(() => normalizeEvidenceItems({ evidence_refs: ['  '] }), (e) => e.code === 'EVIDENCE.INVALID')
})

test('证据包：生成 → 校验 → 篡改任一字段被拒', () => {
  const b = buildEvidenceBundle({
    order_id: 'ord_1',
    dispute_id: 'dsp_1',
    evidence_refs: ['log://order/timeline'],
    evidence_items: [{ ref: 'https://cdn.example.com/a.jpg', kind: 'photo', sha256: 'a'.repeat(64) }],
    secret,
    merchant,
    now: '2026-12-17T12:00:00.000Z',
  })
  assert.match(b.bundle_id, /^evb_[a-f0-9]{16}$/)
  assert.equal(b.item_count, 2)
  assert.equal(b.created_by.merchant_id, 'dryrun-demo')
  assert.ok(b.bundle_hash.startsWith('sha256:'))
  assert.ok(b.signature.value.startsWith('sha256='))

  const ok = verifyEvidenceBundle(b, secret)
  assert.equal(ok.ok, true)
  assert.equal(ok.item_count, 2)

  // 改证据项 → 哈希不匹配
  const tampered = structuredClone(b)
  tampered.items[0].ref = 'https://cdn.example.com/other.jpg'
  const v1 = verifyEvidenceBundle(tampered, secret)
  assert.equal(v1.ok, false)
  assert.equal(v1.reason, 'hash-mismatch')

  // 用错误 secret 校验正常包 → 签名不匹配
  const v2 = verifyEvidenceBundle(b, 'wrong-secret')
  assert.equal(v2.ok, false)
  assert.equal(v2.reason, 'signature-mismatch')

  // schema 不对
  assert.equal(verifyEvidenceBundle({ ...b, schema: 'x' }, secret).ok, false)
})

test('争议证据包：raiseDispute 自动打包落盘，可读取并验签', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-evidence-'))
  try {
    const L = Ledger.open({ merchant, dir, secret })
    const o = L.createOrder({ client_order_id: 'ev-1', item_id: 'demo-ebook' })
    const c = L.createCheckout({ order_id: o.order.order_id })
    const ev = paidEvent(c.checkout.checkout_id)
    L.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, secret) } })

    const d = L.raiseDispute({
      order_id: o.order.order_id,
      reason: '文件损坏无法打开',
      claim_amount: '199.00',
      evidence_refs: ['log://download/attempts'],
      evidence_items: [{ ref: 'https://cdn.example.com/screenshot.png', kind: 'photo', sha256: 'b'.repeat(64), captured_at: '2026-12-17T11:00:00Z' }],
    })
    assert.equal(d.ok, true)
    assert.equal(d.dispute.evidence_items.length, 2)
    assert.equal(d.evidence_bundle.bundle_id, d.dispute.evidence_bundle.bundle_id)
    assert.equal(verifyEvidenceBundle(d.evidence_bundle, secret).ok, true)

    // 落盘文件存在且可读
    const file = join(dir, 'evidence', `${d.evidence_bundle.bundle_id}.json`)
    assert.equal(existsSync(file), true)
    const read = readEvidenceBundle(dir, d.evidence_bundle.bundle_id)
    assert.equal(read.bundle_hash, d.evidence_bundle.bundle_hash)

    // 幂等：重复发起返回同一争议与同一证据包
    const again = L.raiseDispute({ order_id: o.order.order_id, reason: '重复提交' })
    assert.equal(again.duplicate, true)
    assert.equal(again.evidence_bundle.bundle_id, d.evidence_bundle.bundle_id)

    // 管理面端点可取回并验签（handler 纯函数）
    const handler = createBackendHandler({ config: { dataDir: dir }, secret, ledger: L, mode: 'live' })
    const res = await handler({ path: `/evidence/${d.evidence_bundle.bundle_id}`, method: 'GET' })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.verify.ok, true)
    assert.equal(res.body.bundle.bundle_id, d.evidence_bundle.bundle_id)

    // 不存在 → 404
    const miss = await handler({ path: '/evidence/evb_0000000000000000', method: 'GET' })
    assert.equal(miss.status, 404)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('争议证据包：非法证据项使 raiseDispute 返回 EVIDENCE.INVALID 且不建争议', () => {
  const L = Ledger.open({ merchant, dir: null, secret })
  const o = L.createOrder({ client_order_id: 'ev-bad', item_id: 'demo-ebook' })
  const c = L.createCheckout({ order_id: o.order.order_id })
  const ev = paidEvent(c.checkout.checkout_id)
  L.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, secret) } })
  const r = L.raiseDispute({ order_id: o.order.order_id, reason: 'x', evidence_items: [{ ref: 'x', kind: 'audio' }] })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'EVIDENCE.INVALID')
  assert.equal(L.collections.disputes.length, 0)
})
