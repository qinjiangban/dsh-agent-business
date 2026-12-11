/**
 * 购物卡（Product Card）测试：
 * - buildProductCard 卡片协议（字段、政策摘要、fixed 库存）；
 * - renderProductCardPage / renderStorefrontHtml 渲染与转义；
 * - HTTP 路由：/storefront、/cards/catalog.json、/cards/:id、/cards/:id.html；
 * - POST /cards/:id/order 下单（建单 + 收银台、幂等、坏请求）；
 * - bootstrap 模式下的优雅降级。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRuntime } from '../lib/runtime.js'
import { createBackendHandler, API_PATH } from '../lib/backend.js'
import { buildProductCard, renderProductCardPage, renderStorefrontHtml, esc } from '../lib/cards.js'

const here = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(here, 'fixtures', 'merchant.dryrun.json')

function liveRuntime(dir) {
  const merchantFile = join(dir, 'merchant.json')
  writeFileSync(merchantFile, readFileSync(FIXTURE, 'utf8'))
  return createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
}

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-am-cards-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('buildProductCard：协议字段、政策摘要与 fixed 库存', () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const m = rt.ledger.merchant
    const ebook = m.catalog.find((i) => i.item_id === 'demo-ebook')
    const physical = m.catalog.find((i) => i.item_id === 'demo-physical')
    const card = buildProductCard(m, ebook, { basePath: API_PATH })

    assert.equal(card.schema, 'dsh-product-card/1.0')
    assert.equal(card.card_id, 'dryrun-demo:demo-ebook')
    assert.equal(card.merchant.name, '联调演示店')
    assert.equal(card.product.name, '演示电子书')
    assert.equal(card.product.price.amount, '199.00')
    assert.equal(card.product.type_label, '数字商品')
    assert.equal(card.product.stock, null) // realtime_tool 无 fixed 库存
    assert.ok(card.product.terms.includes('下载令牌')) // terms_ref → 政策摘要
    assert.equal(card.actions.card_html, `${API_PATH}/cards/demo-ebook.html`)
    assert.equal(card.actions.order, `${API_PATH}/cards/demo-ebook/order`)
    assert.equal(card.actions.storefront, `${API_PATH}/storefront`)

    const phys = buildProductCard(m, physical, { basePath: API_PATH })
    assert.equal(phys.product.stock, 3)
    assert.equal(phys.product.fulfillment_label, '物流发货')
  } finally {
    cleanup()
  }
})

test('renderProductCardPage：内容、数量输入、购买按钮与 HTML 转义', () => {
  const fake = {
    schema: 'dsh-product-card/1.0',
    card_id: 'x:evil',
    merchant: { name: '商家<>"&' },
    product: {
      item_id: 'evil',
      name: '<脚本> 课程 & "特价"',
      description: '描述 <b>加粗</b>',
      price: { amount: '9.90', currency: 'CNY', pricing_type: 'fixed' },
      type_label: '数字商品',
      fulfillment_label: '数字下载（付款后自动交付）',
      stock: null,
      variants: [],
      terms: '政策摘要',
    },
  }
  const htmlStr = renderProductCardPage(fake, { orderEndpoint: 'evil/order' })
  assert.ok(htmlStr.includes('&lt;脚本&gt; 课程 &amp; &quot;特价&quot;'))
  assert.ok(!htmlStr.includes('<脚本>'))
  assert.ok(htmlStr.includes('立即购买'))
  assert.ok(htmlStr.includes('dpc-qty'))
  assert.ok(htmlStr.includes('evil/order'))
  assert.ok(htmlStr.includes('9.90'))
})

test('renderStorefrontHtml：商家名、在售卡片与相对链接；closed 引导页', () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const m = rt.ledger.merchant
    const cards = m.catalog.map((i) => buildProductCard(m, i, { basePath: API_PATH }))
    const page = renderStorefrontHtml(m, cards)
    assert.ok(page.includes('联调演示店'))
    assert.ok(page.includes('演示电子书'))
    assert.ok(page.includes('演示实物'))
    assert.ok(page.includes('cards/demo-ebook.html'))

    const closed = renderStorefrontHtml(null, [], { closed: true })
    assert.ok(closed.includes('店铺筹备中'))
    assert.ok(!closed.includes('演示电子书'))
  } finally {
    cleanup()
  }
})

test('esc：五种字符全部转义', () => {
  assert.equal(esc('<a b="c">&\'d'), '&lt;a b=&quot;c&quot;&gt;&amp;&#39;d')
})

test('购物卡路由：storefront / catalog.json / 单卡 JSON / 单卡 HTML', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const h = createBackendHandler(rt)

    const sf = await h({ path: '/storefront', method: 'GET' })
    assert.equal(sf.status, 200)
    assert.equal(sf.contentType, 'text/html')
    assert.ok(String(sf.body).includes('联调演示店'))
    assert.ok(String(sf.body).includes('查看并购买'))

    const cat = await h({ path: '/cards/catalog.json', method: 'GET' })
    assert.equal(cat.status, 200)
    assert.equal(cat.body.ok, true)
    assert.equal(cat.body.count, 2)
    assert.equal(cat.body.cards[0].schema, 'dsh-product-card/1.0')

    const one = await h({ path: '/cards/demo-ebook', method: 'GET' })
    assert.equal(one.status, 200)
    assert.equal(one.body.card.card_id, 'dryrun-demo:demo-ebook')

    const oneHtml = await h({ path: '/cards/demo-ebook.html', method: 'GET' })
    assert.equal(oneHtml.status, 200)
    assert.equal(oneHtml.contentType, 'text/html')
    assert.ok(String(oneHtml.body).includes('演示电子书'))
    assert.ok(String(oneHtml.body).includes('demo-ebook/order'))

    const nf = await h({ path: '/cards/nope.html', method: 'GET' })
    assert.equal(nf.status, 404)
    assert.equal(nf.body.code, 'UNKNOWN_ITEM')
  } finally {
    cleanup()
  }
})

test('POST /cards/:id/order：建单 + 收银台、幂等、坏请求', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const h = createBackendHandler(rt)

    const r1 = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: JSON.stringify({ client_order_id: 'card-t-1', quantity: 2, contact: 'buyer@example.com' }) })
    assert.equal(r1.status, 200)
    assert.equal(r1.body.ok, true)
    assert.equal(r1.body.duplicate, false)
    assert.equal(r1.body.order.total, '398.00')
    assert.equal(r1.body.order.channel, 'human')
    assert.equal(r1.body.order.buyer.contact, 'buyer@example.com')
    assert.equal(r1.body.checkout.status, 'pending')
    assert.equal(r1.body.checkout.kind, 'dry_run')
    assert.ok(r1.body.checkout.payload.kind_payload.payment_link)

    // 同幂等键重发 → 同一订单，不重复建
    const r2 = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: JSON.stringify({ client_order_id: 'card-t-1', quantity: 2 }) })
    assert.equal(r2.status, 200)
    assert.equal(r2.body.duplicate, true)
    assert.equal(r2.body.order.order_id, r1.body.order.order_id)
    assert.equal(r2.body.checkout.checkout_id, r1.body.checkout.checkout_id)

    // 缺 client_order_id → 服务端自动生成
    const r3 = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: JSON.stringify({ quantity: 1 }) })
    assert.equal(r3.status, 200)
    assert.ok(r3.body.order.client_order_id.startsWith('card_'))

    // 坏 JSON
    const bad = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: '{nope' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'BAD_BODY')

    // 数量非法
    const q = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: JSON.stringify({ quantity: 0 }) })
    assert.equal(q.status, 400)

    // 未知商品
    const nf = await h({ path: '/cards/nope/order', method: 'POST', body: JSON.stringify({}) })
    assert.equal(nf.status, 404)
    assert.equal(nf.body.code, 'UNKNOWN_ITEM')
  } finally {
    cleanup()
  }
})

test('购物卡在 bootstrap 模式下优雅降级', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = createRuntime({ baseDir: dir, config: { merchantFile: join(dir, 'merchant.json'), dataDir: join(dir, 'data') } })
    const h = createBackendHandler(rt)

    const sf = await h({ path: '/storefront', method: 'GET' })
    assert.equal(sf.status, 200)
    assert.ok(String(sf.body).includes('店铺筹备中'))

    const cat = await h({ path: '/cards/catalog.json', method: 'GET' })
    assert.equal(cat.status, 409)
    assert.equal(cat.body.code, 'BOOTSTRAP')

    const order = await h({ path: '/cards/x/order', method: 'POST', body: JSON.stringify({}) })
    assert.equal(order.status, 409)
    assert.equal(order.body.code, 'BOOTSTRAP')
  } finally {
    cleanup()
  }
})
