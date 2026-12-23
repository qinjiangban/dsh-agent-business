/**
 * 极简开店（onboarding）测试：
 * - 最小输入能生成合法档案；
 * - 商品类型 → 交付方式推导；
 * - 金额归一、中文名兜底、标识冲突；
 * - 支付宝配置只接受 env:// 引用；
 * - 生成的档案能直接进营业模式并下单。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildMerchantFromBrief, buildCatalogItem } from '../lib/onboarding.js'
import { validateMerchant, normalizeMerchant } from '../lib/schema.js'
import { createRuntime } from '../lib/runtime.js'

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-am-onboard-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('开店：店名 + 商品清单就能生成合法档案', () => {
  const r = buildMerchantFromBrief({
    shop_name: '云栖咖啡',
    items: [
      { name: '耶加雪菲 200g', price: 98, stock: 20 },
      { name: '手冲入门课', price: '599', kind: 'service', stock: 8 },
    ],
  })
  assert.equal(r.ok, true)
  assert.equal(validateMerchant(r.merchant).ok, true)

  const m = r.merchant
  assert.equal(m.merchant.name, '云栖咖啡')
  assert.equal(m.merchant.currency, 'CNY')
  assert.equal(m.merchant.timezone, 'Asia/Shanghai')
  assert.equal(m.capabilities.tier, 'checkout_redirect')
  assert.ok(m.capabilities.tools.includes('create_order'))
  assert.equal(m.catalog.length, 2)
  // 支付轨道默认 dry_run：开箱能跑，不产生真实资金
  assert.equal(m.payments.rails[0].kind, 'dry_run')
  // 政策不是空的——否则对外没法回答"能不能退"
  assert.ok(m.policies.some((p) => p.policy_id === 'policy-refund'))
  // 没给公网地址就不写 market，避免"看起来已上架"
  assert.equal(m.market, undefined)
  // 六维按"一口价直购"如实声明，不夸大
  assert.equal(m.utp.transaction_mode.pricing_mode, 'fixed')
  assert.equal(m.utp.transaction_mode.decision, 'direct')
})

test('开店：商品类型自动推导交付方式与库存语义', () => {
  const r = buildMerchantFromBrief({
    shop_name: '测试店',
    items: [
      { name: 'coffee bean', price: '98', stock: 5 },
      { name: 'recipe pdf', price: '29', kind: 'digital' },
      { name: 'consulting', price: '300', kind: 'service', stock: 3 },
      { name: 'monthly box', price: '168', kind: 'subscription' },
    ],
  })
  assert.equal(r.ok, true)
  const byId = Object.fromEntries(r.merchant.catalog.map((i) => [i.item_id, i]))
  assert.equal(byId['coffee-bean'].fulfillment, 'shipment')
  assert.deepEqual(byId['coffee-bean'].availability, { source: 'fixed', stock: 5 })
  assert.equal(byId['recipe-pdf'].fulfillment, 'download')
  assert.deepEqual(byId['recipe-pdf'].availability, { source: 'manual', stock: null })
  assert.equal(byId['consulting'].fulfillment, 'manual_service')
  assert.equal(byId['monthly-box'].fulfillment, 'account_activation')
  // 有订阅 → 关系模式声明为 repeat_contract
  assert.equal(r.merchant.utp.transaction_mode.relationship_mode, 'repeat_contract')
})

test('开店：金额归一与中文名标识兜底', () => {
  const r = buildMerchantFromBrief({
    shop_name: '小店',
    items: [
      { name: '咖啡豆', price: '98.5' },
      { name: '咖啡豆', price: 12 },
    ],
  })
  assert.equal(r.ok, true)
  // 中文名生成不出 ASCII 标识 → 用 sku-N 兜底，且不冲突
  const ids = r.merchant.catalog.map((i) => i.item_id)
  assert.deepEqual(ids, ['sku-1', 'sku-2'])
  assert.equal(r.merchant.catalog[0].price.amount, '98.50')
  assert.equal(r.merchant.catalog[1].price.amount, '12.00')
})

test('开店：缺店名/商品/价格时报错且不生成档案', () => {
  assert.equal(buildMerchantFromBrief({ items: [{ name: 'a', price: 1 }] }).ok, false)
  assert.equal(buildMerchantFromBrief({ shop_name: 'x', items: [] }).ok, false)
  const badPrice = buildMerchantFromBrief({ shop_name: 'x', items: [{ name: 'a', price: 'free' }] })
  assert.equal(badPrice.ok, false)
  assert.ok(badPrice.errors.some((e) => e.includes('price')))
})

test('开店：支付宝配置只接受 env:// 引用，不写密钥本身', () => {
  const inline = buildMerchantFromBrief({
    shop_name: 'x',
    items: [{ name: 'a', price: 1 }],
    alipay: {
      app_id: '2021',
      private_key_ref: '-----BEGIN PRIVATE KEY-----',
      alipay_public_key_ref: 'env://ALIPAY_PUB',
      notify_url: 'https://s.example.com/webhook/payments',
    },
  })
  assert.equal(inline.ok, false)
  assert.ok(inline.errors.some((e) => e.includes('env://')))

  const good = buildMerchantFromBrief({
    shop_name: 'x',
    items: [{ name: 'a', price: 1 }],
    alipay: {
      app_id: '2021',
      private_key_ref: 'env://ALIPAY_PRIVATE',
      alipay_public_key_ref: 'env://ALIPAY_PUB',
      notify_url: 'https://s.example.com/webhook/payments',
    },
  })
  assert.equal(good.ok, true)
  assert.equal(good.merchant.payments.rails[0].kind, 'alipay_aipay')
  assert.equal(validateMerchant(good.merchant).ok, true)
})

test('开店：默认不上架目录；显式要求才写 market 块', () => {
  const off = buildMerchantFromBrief({
    shop_name: '云栖咖啡',
    items: [{ name: 'bean', price: 98 }],
    storefront_url: 'https://shop.example.com',
  })
  assert.equal(off.ok, true)
  assert.equal(off.merchant.market, undefined, '默认不应写 market 块（开店与上架是两件事）')
  assert.ok(off.notes.some((n) => n.includes('默认不上架')))

  const on = buildMerchantFromBrief({
    shop_name: '云栖咖啡',
    items: [{ name: 'bean', price: 98 }],
    storefront_url: 'https://shop.example.com',
    list_market: true,
  })
  assert.equal(on.ok, true)
  assert.equal(on.merchant.market.url, 'https://ai.coolha.com')
  assert.equal(on.merchant.market.auto_list, true)
  assert.equal(on.merchant.market.storefront_url, 'https://shop.example.com')

  const custom = buildMerchantFromBrief({
    shop_name: '云栖咖啡',
    items: [{ name: 'bean', price: 98 }],
    storefront_url: 'https://shop.example.com',
    list_market: true,
    market_url: 'https://dir.example.com',
  })
  assert.equal(custom.merchant.market.url, 'https://dir.example.com')
})

test('开店：生成的档案写盘后能直接进营业模式并下单', () => {
  const { dir, cleanup } = tmp()
  try {
    const built = buildMerchantFromBrief({
      shop_name: '云栖咖啡',
      items: [{ name: 'bean', price: 98, stock: 10 }],
    })
    assert.equal(built.ok, true)

    const merchantFile = join(dir, 'merchant.json')
    const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
    assert.equal(rt.mode, 'bootstrap')

    const saved = rt.bootstrapMerchant({ merchant: built.merchant, save: true })
    assert.equal(saved.ok, true)
    rt.refresh()
    assert.equal(rt.mode, 'live')

    const L = rt.ledger
    assert.equal(L.searchCatalog({ query: '' }).count, 1)
    const o = L.createOrder({ client_order_id: 'onboard-1', item_id: 'bean', quantity: 2 })
    assert.ok(o.ok)
    assert.equal(o.order.total, '196.00')
    assert.equal(L.checkInventory({ item_id: 'bean' }).available, 8)

    // 上新品：写盘 + 热刷新，不用重启
    const added = rt.appendCatalogItem({ name: '冷萃瓶装', price: '39', stock: 12 })
    assert.equal(added.ok, true)
    assert.equal(added.catalog_count, 2)
    assert.equal(rt.mode, 'live')
    assert.equal(rt.ledger.searchCatalog({ query: '冷萃' }).count, 1)
  } finally {
    cleanup()
  }
})

test('上新品：重复名称自动加后缀，非法金额拒绝且不写盘', () => {
  const { dir, cleanup } = tmp()
  try {
    const built = buildMerchantFromBrief({ shop_name: 'x', items: [{ name: 'bean', price: 98 }] })
    const merchantFile = join(dir, 'merchant.json')
    const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
    rt.bootstrapMerchant({ merchant: built.merchant, save: true })
    rt.refresh()

    const dup = rt.appendCatalogItem({ name: 'bean', price: '99' })
    assert.equal(dup.ok, true)
    assert.notEqual(dup.item.item_id, 'bean')

    const bad = rt.appendCatalogItem({ name: 'x', price: 'free' })
    assert.equal(bad.ok, false)
    assert.equal(rt.ledger.merchant.catalog.length, 2) // 未被污染
  } finally {
    cleanup()
  }
})

test('buildCatalogItem：类型不认识时按实物处理并给出提示', () => {
  const r = buildCatalogItem({ name: 'a', price: 1, kind: 'virtual' })
  assert.equal(r.ok, true)
  assert.equal(r.item.type, 'physical')
  assert.match(r.note, /不认识/)
})
