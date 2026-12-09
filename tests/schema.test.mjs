import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateMerchant, normalizeMerchant, ALL_TOOLS, TIER_TOOLS, TIER_GATES } from '../lib/schema.js'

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
  assert.ok(!TIER_TOOLS.checkout_redirect.includes('issue_refund'))
  assert.equal(TIER_GATES.create_order, 'checkout_redirect')
  assert.equal(TIER_GATES.issue_refund, 'full_transaction')
  assert.ok(ALL_TOOLS.length >= 24)
})
