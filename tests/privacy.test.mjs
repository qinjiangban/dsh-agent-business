/**
 * 数据安全与保留：PII 加密、保留期清理、审计流、库存展示策略。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { Ledger, approvalFor } from '../lib/ledger.js'
import { normalizeMerchant } from '../lib/schema.js'
import { buildProductCard } from '../lib/cards.js'
import { encryptPII, decryptPII, maskPII, isEncrypted } from '../lib/pii.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = () => normalizeMerchant(JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')))
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-am-priv-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

// ---------- PII 加解密 ----------

test('PII：AES-256-GCM 往返，密文不出现明文', () => {
  const secret = 'merchant-secret'
  const ct = encryptPII('buyer@example.com', secret)
  assert.ok(isEncrypted(ct))
  assert.equal(ct.includes('buyer@example.com'), false)
  assert.equal(decryptPII(ct, secret), 'buyer@example.com')

  // 换密钥解不出来（返回 null，不抛错）
  assert.equal(decryptPII(ct, 'other-secret'), null)
  // 篡改密文解不出来
  assert.equal(decryptPII(ct.slice(0, -2) + 'xx', secret), null)
  // 明文（老数据）原样返回
  assert.equal(decryptPII('plain@example.com', secret), 'plain@example.com')
  // 空值不加密
  assert.equal(encryptPII(null, secret), null)
  assert.equal(encryptPII('', secret), '')
})

test('PII：脱敏展示保留可识别片段', () => {
  assert.equal(maskPII('buyer@example.com'), 'bu***@example.com')
  assert.equal(maskPII('13800001234'), '138****1234')
  assert.equal(maskPII('张三'), '***')
})

test('PII：订单落盘时买家联系方式是密文，读出时能还原', () => {
  const { dir, cleanup } = tmp()
  try {
    const L = Ledger.open({ merchant: fixture(), dir, secret: 's3cret' })
    const o = L.createOrder({
      client_order_id: 'pii-1',
      item_id: 'demo-ebook',
      quantity: 1,
      buyer: { user_id: 'u1', name: '张三', contact: 'buyer@example.com' },
    })
    assert.ok(o.ok)

    // 磁盘上是密文
    const raw = JSON.parse(readFileSync(join(dir, 'ledger', 'orders.json'), 'utf8'))
    assert.ok(isEncrypted(raw[0].buyer.contact))
    assert.ok(isEncrypted(raw[0].buyer.name))
    assert.equal(JSON.stringify(raw).includes('buyer@example.com'), false)
    assert.equal(JSON.stringify(raw).includes('张三'), false)

    // 账本读出时还原（店主面板要用）
    const got = L.getOrder({ order_id: o.order.order_id })
    assert.equal(got.order.buyer.contact, 'buyer@example.com')
    assert.equal(got.order.buyer.name, '张三')

    // 工具返回值也是明文（Agent 需要回访），但磁盘始终是密文
    assert.equal(o.order.buyer.contact, 'buyer@example.com')
  } finally {
    cleanup()
  }
})

// ---------- 保留期清理 ----------

test('保留期：只清理终态且过期的订单，在途订单不动', () => {
  let clock = Date.parse('2026-01-01T00:00:00Z')
  const { dir, cleanup } = tmp()
  try {
    const L = Ledger.open({ merchant: fixture(), dir, secret: 's', now: () => clock })
    const done = L.createOrder({ client_order_id: 'old-done', item_id: 'demo-ebook', quantity: 1 })
    L.cancelOrder({ order_id: done.order.order_id })
    const live = L.createOrder({ client_order_id: 'old-live', item_id: 'demo-ebook', quantity: 1 })

    // 默认 retention_days = 180
    clock += 200 * 86400_000
    const r = L.purgeOlderThan()
    assert.equal(r.removed, 1)
    assert.equal(r.retention_days, 180)
    assert.equal(L.collections.orders.length, 1)
    // 在途订单保留
    assert.equal(L.collections.orders[0].order_id, live.order.order_id)

    // 关掉保留期（0）时不清理
    const off = L.purgeOlderThan(0)
    assert.equal(off.removed, 0)
    assert.equal(off.skipped, 'retention_disabled')
  } finally {
    cleanup()
  }
})

// ---------- 审计流 ----------

test('审计：写操作留痕，且绝不记录 PII 原文', () => {
  const { dir, cleanup } = tmp()
  try {
    const L = Ledger.open({ merchant: fixture(), dir, secret: 's' })
    const o = L.createOrder({
      client_order_id: 'audit-1',
      item_id: 'demo-ebook',
      quantity: 1,
      buyer: { contact: 'buyer@example.com', name: '张三' },
    })
    L.cancelOrder({ order_id: o.order.order_id, reason: '买家改主意' })

    const auditDir = join(dir, 'audit')
    const files = readdirSync(auditDir)
    assert.equal(files.length, 1)
    const lines = readFileSync(join(auditDir, files[0]), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))

    assert.ok(lines.some((l) => l.action === 'order.created'))
    assert.ok(lines.some((l) => l.action === 'order.cancelled'))
    // 审计只记事实，不记联系方式
    assert.equal(JSON.stringify(lines).includes('buyer@example.com'), false)
    assert.equal(JSON.stringify(lines).includes('张三'), false)
    const created = lines.find((l) => l.action === 'order.created')
    assert.equal(created.order_id, o.order.order_id)
    assert.equal(created.amount, '199.00')
    assert.ok(created.ts)
  } finally {
    cleanup()
  }
})

// ---------- 库存展示策略 ----------

test('库存展示：exact 给数字，coarse 只给有货/售罄，hidden 完全不给', () => {
  const m = fixture()
  const item = m.catalog.find((i) => i.item_id === 'demo-physical')

  const exact = buildProductCard(m, item, { availableStock: 5 })
  assert.equal(exact.product.stock, 5)
  assert.equal(exact.product.availability, null)

  const coarse = structuredClone(m)
  coarse.dsh.privacy = { stock_display: 'coarse' }
  const c5 = buildProductCard(coarse, item, { availableStock: 5 })
  assert.equal(c5.product.stock, null)
  assert.equal(c5.product.availability, 'in_stock')
  const c0 = buildProductCard(coarse, item, { availableStock: 0 })
  assert.equal(c0.product.availability, 'sold_out')

  const hidden = structuredClone(m)
  hidden.dsh.privacy = { stock_display: 'hidden' }
  const h = buildProductCard(hidden, item, { availableStock: 5 })
  assert.equal(h.product.stock, null)
  assert.equal(h.product.availability, null)
})

// ---------- 退款审批 ----------

test('退款审批：Agent 发起的退款默认一律人工确认', () => {
  const m = fixture()
  // 人工渠道：低于阈值免审批
  assert.equal(approvalFor(m, 'request_refund', { amountCents: 1000, actor: 'human' }).needs, false)
  // Agent 渠道：默认额度 0，任何金额都要确认
  const agent = approvalFor(m, 'request_refund', { amountCents: 1000, actor: 'agent' })
  assert.equal(agent.needs, true)
  assert.match(agent.reason, /Agent/)

  // 商家调高自动额度后放行
  const loose = structuredClone(m)
  loose.limits.agent_refund_auto_approve_max = '20.00'
  assert.equal(approvalFor(loose, 'request_refund', { amountCents: 1000, actor: 'agent' }).needs, false)
  assert.equal(approvalFor(loose, 'request_refund', { amountCents: 3000, actor: 'agent' }).needs, true)
})
