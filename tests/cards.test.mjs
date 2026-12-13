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
import { buildProductCard, renderProductCardPage, renderStorefrontHtml, esc, signCardToken } from '../lib/cards.js'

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
    const token = signCardToken(rt.secret, 'demo-ebook')

    // 无卡令牌 → 拒绝（防跨站刷单），但商家不需要配任何 key
    const noTok = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: JSON.stringify({ quantity: 1 }) })
    assert.equal(noTok.status, 403)
    assert.equal(noTok.body.code, 'CARD_TOKEN_INVALID')

    // 拿 A 商品的令牌去下 B 商品 → 拒绝
    const wrongItem = await h({ path: '/cards/demo-physical/order', method: 'POST', body: JSON.stringify({ quantity: 1, card_token: token }) })
    assert.equal(wrongItem.status, 403)

    const r1 = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: JSON.stringify({ client_order_id: 'card-t-1', quantity: 2, contact: 'buyer@example.com', card_token: token }) })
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
    const r2 = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: JSON.stringify({ client_order_id: 'card-t-1', quantity: 2, card_token: token }) })
    assert.equal(r2.status, 200)
    assert.equal(r2.body.duplicate, true)
    assert.equal(r2.body.order.order_id, r1.body.order.order_id)
    assert.equal(r2.body.checkout.checkout_id, r1.body.checkout.checkout_id)

    // 缺 client_order_id → 服务端自动生成
    const r3 = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: JSON.stringify({ quantity: 1, card_token: token }) })
    assert.equal(r3.status, 200)
    assert.ok(r3.body.order.client_order_id.startsWith('card_'))

    // 坏 JSON
    const bad = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: '{nope' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'BAD_BODY')

    // 数量非法
    const q = await h({ path: '/cards/demo-ebook/order', method: 'POST', body: JSON.stringify({ quantity: 0, card_token: token }) })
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

test('买家侧：catalog.json 自带下单令牌与机器可读指引', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const h = createBackendHandler(rt)
    const r = await h({ path: '/cards/catalog.json', method: 'GET' })
    assert.equal(r.status, 200)
    assert.ok(r.body.count >= 2)
    // 每张卡都带令牌，买家一次请求就够，不用逐张 GET
    for (const c of r.body.cards) assert.equal(typeof c.order_token, 'string')
    // 指引要写清怎么调、要带什么、怎么付
    assert.equal(r.body.order_request.method, 'POST')
    assert.ok(r.body.order_request.body.card_token)
    assert.ok(r.body.order_request.payment)
    assert.ok(Array.isArray(r.body.order_request.rules))
  } finally {
    cleanup()
  }
})

test('买家侧：凭 order_status.token 自查订单，且不泄露联系方式', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const h = createBackendHandler(rt)
    const token = signCardToken(rt.secret, 'demo-ebook')

    const order = await h({
      path: '/cards/demo-ebook/order',
      method: 'POST',
      body: JSON.stringify({ quantity: 1, contact: 'buyer@example.com', card_token: token }),
    })
    assert.equal(order.status, 200)
    const status = order.body.order_status
    assert.equal(typeof status.token, 'string')

    const ok = await h({ path: `/cards/orders/${order.body.order.order_id}`, method: 'GET', query: { token: status.token } })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.order.order_id, order.body.order.order_id)
    assert.equal(ok.body.order.status, 'created')
    // 买家可见摘要不含联系方式与内部字段
    assert.equal(JSON.stringify(ok.body).includes('buyer@example.com'), false)

    const bad = await h({ path: `/cards/orders/${order.body.order.order_id}`, method: 'GET', query: { token: 'nope' } })
    assert.equal(bad.status, 403)
    assert.equal(bad.body.code, 'ORDER_TOKEN_INVALID')

    // 拿 A 单的令牌查 B 单 → 拒绝
    const other = await h({
      path: '/cards/demo-physical/order',
      method: 'POST',
      body: JSON.stringify({ quantity: 1, card_token: signCardToken(rt.secret, 'demo-physical') }),
    })
    const cross = await h({ path: `/cards/orders/${other.body.order.order_id}`, method: 'GET', query: { token: status.token } })
    assert.equal(cross.status, 403)
  } finally {
    cleanup()
  }
})

test('安全：同一来源对同一商品最多 3 笔未支付订单', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const h = createBackendHandler(rt)
    const token = signCardToken(rt.secret, 'demo-ebook')
    const ip = '203.0.113.9'

    for (let i = 1; i <= 3; i++) {
      const r = await h({
        path: '/cards/demo-ebook/order',
        method: 'POST',
        body: JSON.stringify({ quantity: 1, card_token: token }),
        clientIp: ip,
      })
      assert.equal(r.status, 200, `第 ${i} 单应该成功`)
    }

    const fourth = await h({
      path: '/cards/demo-ebook/order',
      method: 'POST',
      body: JSON.stringify({ quantity: 1, card_token: token }),
      clientIp: ip,
    })
    assert.equal(fourth.status, 429)
    assert.equal(fourth.body.code, 'TOO_MANY_OPEN_ORDERS')

    // 换个来源不受影响（不是全局限流）
    const other = await h({
      path: '/cards/demo-ebook/order',
      method: 'POST',
      body: JSON.stringify({ quantity: 1, card_token: token }),
      clientIp: '198.51.100.7',
    })
    assert.equal(other.status, 200)
  } finally {
    cleanup()
  }
})

test('安全：订单查询令牌可以放请求头，避免进访问日志', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const h = createBackendHandler(rt)
    const order = await h({
      path: '/cards/demo-ebook/order',
      method: 'POST',
      body: JSON.stringify({ quantity: 1, card_token: signCardToken(rt.secret, 'demo-ebook') }),
    })
    const { url, token } = order.body.order_status
    // handler 收的是去掉 API 前缀后的路径
    const path = url.replace(API_PATH, '')

    const viaHeader = await h({ path, method: 'GET', headers: { 'x-order-token': token } })
    assert.equal(viaHeader.status, 200)
    assert.equal(viaHeader.body.order.order_id, order.body.order.order_id)

    // 错误令牌依旧拒绝
    const bad = await h({ path, method: 'GET', headers: { 'x-order-token': 'nope' } })
    assert.equal(bad.status, 403)
  } finally {
    cleanup()
  }
})

test('数字交付：下载链接由插件门禁，验令牌、核销次数、跳商家文件地址', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    // 给数字商品配一个文件地址 + 公网基址（否则拼不出链接）
    rt.merchant.dsh.agent.public_base_url = 'https://shop.example.com'
    rt.merchant.catalog.find((i) => i.item_id === 'demo-ebook').delivery_url = 'https://cdn.example.com/ebook.pdf'
    const h = createBackendHandler(rt)

    // 未支付 → 拒绝
    const o = rt.ledger.createOrder({ client_order_id: 'dl-1', item_id: 'demo-ebook', quantity: 1 })
    const unpaid = await h({ path: '/download', method: 'GET', query: { token: 'x.y' } })
    assert.equal(unpaid.status, 410)

    // 支付后签发令牌
    const chk = rt.ledger.createCheckout({ order_id: o.order.order_id })
    const ev = {
      event_id: 'evt-dl-1',
      checkout_id: chk.checkout.checkout_id,
      amount: '199.00',
      currency: 'CNY',
      status: 'paid',
      occurred_at: '2026-12-13T10:00:00Z',
    }
    const { signEvent } = await import('../lib/payments.js')
    assert.ok(rt.ledger.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, rt.secret) } }).ok)
    const dl = rt.ledger.deliverDigitalGood({ order_id: o.order.order_id })
    assert.match(dl.download_url, /\/dsh-agent-business-api\/download\?token=/)

    const token = new URL(dl.download_url).searchParams.get('token')
    const ok = await h({ path: '/download', method: 'GET', query: { token } })
    assert.equal(ok.status, 200)
    assert.ok(ok.body.includes('https://cdn.example.com/ebook.pdf'))
    assert.ok(ok.body.includes(`剩余 ${dl.max_redemptions - 1} 次`))

    // 再访问一次 → 计数增加
    await h({ path: '/download', method: 'GET', query: { token } })
    assert.equal(rt.ledger.collections.deliveries[0].redemptions, 2)

    // 无效令牌
    const bad = await h({ path: '/download', method: 'GET', query: { token: 'garbage' } })
    assert.equal(bad.status, 410)
  } finally {
    cleanup()
  }
})
