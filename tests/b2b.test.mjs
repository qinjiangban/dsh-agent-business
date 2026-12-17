import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { normalizeMerchant, validateMerchant } from '../lib/schema.js'
import { Ledger } from '../lib/ledger.js'

const here = dirname(fileURLToPath(import.meta.url))
const rawFixture = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
const secret = 'test-secret'

const B2B = {
  invoice: { enabled: true, type: 'digital_invoice' },
  bank_transfer: {
    enabled: true,
    account_name: '星点科技有限公司',
    bank_name: '招商银行上海分行',
    account_no: '6225880000000000',
    terms_days: 15,
  },
  contract: { required_above: '150.00' },
}

function makeRaw(withB2b = true) {
  const m = structuredClone(rawFixture)
  m.capabilities.tier = 'full_transaction'
  if (withB2b) {
    m.b2b = structuredClone(B2B)
    m.payments.rails.push({ rail_id: 'bank', kind: 'bank_transfer', status: 'connected', currencies: ['CNY'] })
  }
  return m
}

function makeLedger(dir = null, withB2b = true) {
  return Ledger.open({ merchant: normalizeMerchant(makeRaw(withB2b)), dir, secret })
}

test('schema：b2b 合法配置通过、缺项/非法枚举报错、税号格式只告警', () => {
  assert.equal(validateMerchant(makeRaw()).ok, true)

  const missingAccount = makeRaw()
  delete missingAccount.b2b.bank_transfer.account_no
  const r1 = validateMerchant(missingAccount)
  assert.equal(r1.ok, false)
  assert.ok(r1.errors.some((e) => e.path === 'b2b.bank_transfer.account_no'))

  const badInv = makeRaw()
  badInv.b2b.invoice.type = 'paper'
  assert.equal(validateMerchant(badInv).ok, false)

  const badContract = makeRaw()
  badContract.b2b.contract.required_above = 'abc'
  assert.equal(validateMerchant(badContract).ok, false)

  const badTax = makeRaw()
  badTax.b2b.invoice.tax_no = 'too-short'
  const rTax = validateMerchant(badTax)
  assert.equal(rTax.ok, true)
  assert.ok(rTax.warnings.some((w) => w.path === 'b2b.invoice.tax_no'))

  // bank_transfer 轨道不应被要求 callback_verified
  const rRail = validateMerchant(makeRaw())
  assert.equal(rRail.warnings.some((w) => w.path.includes('callback_verified')), false)
})

test('归一化：b2b 缺省字段补齐，不给无 b2b 的商家凭空造配置', () => {
  const m = normalizeMerchant(makeRaw())
  assert.equal(m.b2b.invoice.enabled, true)
  assert.equal(m.b2b.invoice.type, 'digital_invoice')
  assert.equal(m.b2b.bank_transfer.terms_days, 15)
  assert.equal(m.b2b.contract.required_above, '150.00')

  const plain = normalizeMerchant(rawFixture)
  assert.equal(plain.b2b, undefined)
})

test('合同门槛：达到 required_above 缺 contract_ref 返回 B2B.CONTRACT_REQUIRED，提供后成功', () => {
  const L = makeLedger()
  // demo-ebook 199.00 ≥ 150.00
  const blocked = L.createOrder({ client_order_id: 'b2b-c1', item_id: 'demo-ebook', quantity: 1 })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'B2B.CONTRACT_REQUIRED')
  assert.equal(blocked.details.required_above, '150.00')

  const ok = L.createOrder({ client_order_id: 'b2b-c2', item_id: 'demo-ebook', quantity: 1, contract_ref: 'HT-2026-001' })
  assert.equal(ok.ok, true)
  assert.equal(ok.order.contract_ref, 'HT-2026-001')
  assert.equal(L.getOrder({ order_id: ok.order.order_id }).order.contract_ref, 'HT-2026-001')

  // 低于门槛（59.00）不要求合同
  const low = L.createOrder({ client_order_id: 'b2b-c3', item_id: 'demo-physical', quantity: 1 })
  assert.equal(low.ok, true)
  assert.equal(low.order.contract_ref, null)
})

test('发票：格式校验、随订单保存，审计只记是否请求发票（不含抬头/税号原文）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-b2b-inv-'))
  try {
    const L = makeLedger(dir)
    const badTitle = L.createOrder({ client_order_id: 'inv-1', item_id: 'demo-physical', invoice: { title: '' } })
    assert.equal(badTitle.ok, false)
    assert.equal(badTitle.code, 'B2B.INVOICE_INVALID')

    const badType = L.createOrder({ client_order_id: 'inv-2', item_id: 'demo-physical', invoice: { title: '某公司', type: 'paper' } })
    assert.equal(badType.code, 'B2B.INVOICE_INVALID')

    const badTax = L.createOrder({ client_order_id: 'inv-3', item_id: 'demo-physical', invoice: { title: '某公司', tax_no: '123' } })
    assert.equal(badTax.code, 'B2B.INVOICE_INVALID')

    const ok = L.createOrder({
      client_order_id: 'inv-4',
      item_id: 'demo-physical',
      invoice: { title: '上海某某科技有限公司', tax_no: '91310000MA1FL0XX0A', email: 'finance@example.com' },
    })
    assert.equal(ok.ok, true)
    assert.equal(ok.order.invoice_request.title, '上海某某科技有限公司')
    assert.equal(ok.order.invoice_request.type, 'digital_invoice')
    const got = L.getOrder({ order_id: ok.order.order_id })
    assert.equal(got.order.invoice_request.tax_no, '91310000MA1FL0XX0A')

    const auditDir = join(dir, 'audit')
    const auditText = readdirSync(auditDir)
      .map((f) => readFileSync(join(auditDir, f), 'utf8'))
      .join('\n')
    const rec = auditText.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.action === 'order.created')
    assert.equal(rec.invoice_requested, true)
    assert.equal(auditText.includes('91310000MA1FL0XX0A'), false, '审计不得包含税号原文')
    assert.equal(auditText.includes('上海某某科技有限公司'), false, '审计不得包含发票抬头原文')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('对公转账：收银台给收款账户，confirm_bank_transfer 凭流水号幂等入账', () => {
  const L = makeLedger()
  const o = L.createOrder({ client_order_id: 'bt-1', item_id: 'demo-ebook', contract_ref: 'HT-2026-002' })
  assert.equal(o.ok, true)
  const c = L.createCheckout({ order_id: o.order.order_id, rail_id: 'bank' })
  assert.equal(c.ok, true)
  assert.equal(c.checkout.kind, 'bank_transfer')
  const kp = c.checkout.payload.kind_payload
  assert.equal(kp.method, 'bank_transfer')
  assert.equal(kp.payee.account_name, '星点科技有限公司')
  assert.equal(kp.reference, o.order.order_id)
  assert.equal(kp.terms_days, 15)

  // 缺流水号
  const noRef = L.confirmBankTransfer({ order_id: o.order.order_id })
  assert.equal(noRef.ok, false)
  assert.equal(noRef.code, 'B2B.BANK_TRANSFER_REF_REQUIRED')

  // 金额不一致
  const wrongAmt = L.confirmBankTransfer({ order_id: o.order.order_id, bank_ref: 'BK-0001', amount: '100.00' })
  assert.equal(wrongAmt.ok, false)
  assert.equal(wrongAmt.code, 'EVENT_AMOUNT_MISMATCH')

  const paid = L.confirmBankTransfer({ order_id: o.order.order_id, bank_ref: 'BK-0001', amount: '199.00', actor: 'finance' })
  assert.equal(paid.ok, true)
  assert.equal(paid.order_status, 'paid')
  assert.equal(L.getOrder({ order_id: o.order.order_id }).order.status, 'paid')

  const ps = L.getPaymentStatus({ order_id: o.order.order_id })
  const ev = ps.events.find((e) => e.event_id === 'bt_BK-0001')
  assert.ok(ev)
  assert.equal(ev.method, 'bank_transfer')
  assert.equal(ev.bank_ref, 'BK-0001')

  // 幂等：同一订单重复确认
  const again = L.confirmBankTransfer({ order_id: o.order.order_id, bank_ref: 'BK-0001' })
  assert.equal(again.ok, true)
  assert.equal(again.duplicate, true)

  // 同一流水号挪用到另一笔订单 → IDEMPOTENCY_CONFLICT（不静默当成功）
  const o2 = L.createOrder({ client_order_id: 'bt-2', item_id: 'demo-ebook', contract_ref: 'HT-2026-003' })
  const c2 = L.createCheckout({ order_id: o2.order.order_id, rail_id: 'bank' })
  assert.equal(c2.ok, true)
  const reuse = L.confirmBankTransfer({ order_id: o2.order.order_id, bank_ref: 'BK-0001' })
  assert.equal(reuse.ok, false)
  assert.equal(reuse.code, 'TRANSPORT.IDEMPOTENCY_CONFLICT')
})

test('对公转账：未配置账户时收银台返回 blocked 说明，不伪造收款账户', () => {
  const m = structuredClone(rawFixture)
  m.capabilities.tier = 'full_transaction'
  m.payments.rails.push({ rail_id: 'bank', kind: 'bank_transfer', status: 'connected' })
  const L = Ledger.open({ merchant: normalizeMerchant(m), dir: null, secret })
  const o = L.createOrder({ client_order_id: 'bt-b1', item_id: 'demo-physical' })
  const c = L.createCheckout({ order_id: o.order.order_id, rail_id: 'bank' })
  assert.equal(c.ok, true)
  assert.ok(c.checkout.payload.kind_payload.blocked)
  assert.equal(c.checkout.payload.kind_payload.payee, undefined)
})
