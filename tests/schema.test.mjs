import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateMerchant, normalizeMerchant, ALL_TOOLS, TIER_TOOLS, TIER_GATES } from '../lib/schema.js'
import { buildUtpProfile } from '../lib/a2a.js'

const here = dirname(fileURLToPath(import.meta.url))
const load = name => JSON.parse(readFileSync(join(here, 'fixtures', name), 'utf8'))

test('校验：dryrun 夹具 0 错误', () => {
  const r = validateMerchant(load('merchant.dryrun.json'))
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors))
})

test('校验：examples/merchant.example.json 0 错误', () => {
  const r = validateMerchant(JSON.parse(readFileSync(join(here, '..', 'examples', 'merchant.example.json'), 'utf8')))
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors))
})

test('校验：非对象 / 空商品 / 非法币种报错', () => {
  assert.equal(validateMerchant(null).ok, false)
  const base = load('merchant.dryrun.json')
  assert.equal(validateMerchant({ ...base, catalog: [] }).ok, false)
  const badCurrency = structuredClone(base)
  badCurrency.merchant.currency = 'CNY1'
  assert.equal(validateMerchant(badCurrency).ok, false)
})

test('校验：重复 item_id 报错', () => {
  const base = load('merchant.dryrun.json')
  const dup = structuredClone(base)
  dup.catalog.push(structuredClone(dup.catalog[0]))
  const r = validateMerchant(dup)
  assert.ok(r.errors.some(e => e.path.includes('item_id')))
})

test('校验：未知工具报错，超档位工具告警', () => {
  const base = load('merchant.dryrun.json')
  const bad = structuredClone(base)
  bad.capabilities.tools = ['search_catalog', 'not_a_tool']
  const r1 = validateMerchant(bad)
  assert.ok(r1.errors.some(e => e.path === 'capabilities.tools'))

  const guided = structuredClone(base)
  guided.capabilities.tier = 'guided_sales'
  guided.capabilities.tools = ['create_order']
  const r2 = validateMerchant(guided)
  assert.equal(r2.errors.length, 0)
  assert.ok(r2.warnings.some(w => w.path === 'capabilities.tools'))
})

test('校验：密钥必须是 env:// 引用', () => {
  const base = load('merchant.dryrun.json')
  const bad = structuredClone(base)
  bad.dsh.secrets.webhook_secret = 'plain-secret-value'
  const r = validateMerchant(bad)
  assert.ok(r.errors.some(e => e.path === 'dsh.secrets.webhook_secret'))
})

test('校验：非法金额与折扣报错', () => {
  const base = load('merchant.dryrun.json')
  const b1 = structuredClone(base)
  b1.limits.max_order_amount = 'abc'
  assert.equal(validateMerchant(b1).ok, false)
  const b2 = structuredClone(base)
  b2.limits.max_discount_pct = 150
  assert.equal(validateMerchant(b2).ok, false)
})

test('归一化：补齐默认值', () => {
  const m = normalizeMerchant(load('merchant.dryrun.json'))
  assert.ok(m.limits.max_order_amount)
  assert.ok(m.audit.order_log === true)
  assert.equal(m.utp.role, 'merchant')
  assert.ok(m.dsh.delivery.digital.max_redemptions > 0)
})

test('档位：白名单与闸门一致', () => {
  assert.ok(TIER_TOOLS.guided_sales.includes('calculate_quote'))
  assert.ok(!TIER_TOOLS.guided_sales.includes('create_order'))
  assert.ok(TIER_TOOLS.checkout_redirect.includes('deliver_digital_good'))
  // 可收款档位就应能完成退款（审批闸门在工具层兜底）
  assert.ok(TIER_TOOLS.checkout_redirect.includes('issue_refund'))
  assert.equal(TIER_GATES.create_order, 'checkout_redirect')
  assert.equal(TIER_GATES.issue_refund, 'checkout_redirect')
  assert.ok(ALL_TOOLS.length >= 24)
})

// ---------- 规格与库存源别名 ----------

test('规格：必须给出 price.amount 或 price_delta，且 variant_id 唯一', () => {
  const base = () => normalizeMerchant(structuredClone(JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))))
  const m = base()
  m.catalog[0].variants = [{ variant_id: 'v1', name: 'A' }]
  const noPrice = validateMerchant(m)
  assert.equal(noPrice.ok, false)
  assert.ok(noPrice.errors.some((e) => e.path.endsWith('.variants[0]')))

  const dup = base()
  dup.catalog[0].variants = [
    { variant_id: 'v1', price_delta: '0.00' },
    { variant_id: 'v1', price_delta: '5.00' },
  ]
  const dupReport = validateMerchant(dup)
  assert.equal(dupReport.ok, false)
  assert.ok(dupReport.errors.some((e) => e.message.includes('重复的 variant_id')))

  const ok = base()
  ok.catalog[0].variants = [
    { variant_id: 'v1', price_delta: '0.00' },
    { variant_id: 'v2', price_delta: '-5.00' },
  ]
  assert.equal(validateMerchant(ok).ok, true)
})

test('库存源：static_catalog 是 fixed 的别名，归一化后统一为 fixed', () => {
  const m = normalizeMerchant(JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')))
  m.catalog[1].availability = { source: 'static_catalog', stock: null }
  const report = validateMerchant(m)
  assert.equal(report.ok, true)
  assert.ok(report.warnings.some((w) => w.path.endsWith('.availability.source')))
  const normalized = normalizeMerchant(m)
  assert.equal(normalized.catalog[1].availability.source, 'fixed')
})

test('六维 transaction_mode：文档写法能映射到 L 档，写错值被拦截', () => {
  const base = () => JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))

  // 文档/示例里的全名（rule_based / bargain / letter_of_credit）必须能映射
  const docStyle = base()
  docStyle.utp = {
    ...docStyle.utp,
    transaction_mode: {
      pricing_mode: 'rule_based',
      decision: 'bargain',
      payment_structure: 'letter_of_credit',
      fulfillment_structure: 'staged',
      relationship_mode: 'framework',
      compliance_level: 'credential_check',
    },
  }
  assert.equal(validateMerchant(docStyle).ok, true)
  const range = buildUtpProfile(normalizeMerchant(docStyle)).utp.supported_mode_range
  assert.deepEqual(range.pricing_mode, ['L2'])
  assert.deepEqual(range.decision_path, ['L2'])
  assert.deepEqual(range.payment_structure, ['L3'])
  assert.deepEqual(range.compliance_level, ['L1'])

  // 写错值必须报错，不能静默落 L0
  const bad = base()
  bad.utp = { ...bad.utp, transaction_mode: { pricing_mode: 'auction_price' } }
  const r = validateMerchant(bad)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.path === 'utp.transaction_mode.pricing_mode'))
})
