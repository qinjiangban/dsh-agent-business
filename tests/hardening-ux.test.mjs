import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { createRuntime } from '../lib/runtime.js'
import { createBackendHandler, registerBackendApi } from '../lib/backend.js'
import { signCardToken } from '../lib/cards.js'
import { authorize } from '../lib/auth.js'
import { renderStandaloneAdminHtml } from '../deploy/admin-page.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const makeRsaPair = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })

const withTmp = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hard-ux-'))
  try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function setup(dir, mutate) {
  const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
  if (typeof mutate === 'function') mutate(raw)
  const merchantFile = join(dir, 'merchant.json')
  writeFileSync(merchantFile, JSON.stringify(raw, null, 2))
  const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
  return { rt, h: createBackendHandler(rt) }
}

test('购物车防刷单占库存：同 IP 同商品超 3 笔返回 429 TOO_MANY_OPEN_ORDERS', async () => {
  await withTmp(async (dir) => {
    const { rt, h } = setup(dir, (raw) => {
      raw.limits.max_order_amount = '1000.00'
      const phys = raw.catalog.find((i) => i.item_id === 'demo-physical')
      if (phys) phys.availability = { source: 'fixed', stock: 20 }
    })
    const tok = signCardToken(rt.secret, '__cart__')
    for (let i = 1; i <= 3; i++) {
      const r = await h({
        path: '/cards/cart/order',
        method: 'POST',
        clientIp: '198.51.100.7',
        body: JSON.stringify({
          client_order_id: `cart-lim-${i}`,
          card_token: tok,
          items: [{ item_id: 'demo-physical', quantity: 1 }],
        }),
      })
      assert.equal(r.status, 200)
    }
    const blocked = await h({
      path: '/cards/cart/order',
      method: 'POST',
      clientIp: '198.51.100.7',
      body: JSON.stringify({
        client_order_id: 'cart-lim-4',
        card_token: tok,
        items: [{ item_id: 'demo-physical', quantity: 1 }],
      }),
    })
    assert.equal(blocked.status, 429)
    assert.equal(blocked.body.code, 'TOO_MANY_OPEN_ORDERS')
  })
})

test('公开只读实时算价 POST /cards/quote（单品/多品/优惠码/运费，不写订单）', async () => {
  await withTmp(async (dir) => {
    const { rt, h } = setup(dir, (raw) => {
      raw.limits.max_order_amount = '1000.00'
      raw.promotions = { coupons: [{ code: 'WELCOME10', type: 'fixed', value: '10.00', active: true }] }
      raw.shipping = { default_fee: '12.00', free_shipping_above: '500.00', regions: [] }
    })
    // 鉴权放行公开读
    assert.equal(authorize({ path: '/cards/quote', method: 'POST', headers: { 'x-forwarded-for': '203.0.113.5' } }, { apiKey: null, adminToken: null, requireReadAuth: false }).ok, true)

    const q = await h({
      path: '/cards/quote',
      method: 'POST',
      body: JSON.stringify({
        items: [
          { item_id: 'demo-ebook', quantity: 1 },
          { item_id: 'demo-physical', quantity: 1 },
        ],
        coupon_code: 'WELCOME10',
        shipping_region: '上海',
      }),
    })
    assert.equal(q.status, 200)
    assert.equal(q.body.quote.coupon.code, 'WELCOME10')
    assert.equal(q.body.quote.shipping_fee, '12.00')
    assert.equal(rt.ledger.collections.orders.length, 0)
  })
})

test('支付宝一键体检 POST /setup/alipay-test（通过/坏 PEM 报错且不泄露密钥原文）', async () => {
  const keys = makeRsaPair()
  process.env.TEST_ST_PRIV = keys.privateKey
  process.env.TEST_ST_PUB = keys.publicKey
  try {
    await withTmp(async (dir) => {
      const { h } = setup(dir, (raw) => {
        raw.payments.rails.unshift({
          rail_id: 'alipay',
          kind: 'alipay_aipay',
          status: 'connected',
          currencies: ['CNY'],
          config: {
            app_id: '2026008',
            private_key_ref: 'env://TEST_ST_PRIV',
            alipay_public_key_ref: 'env://TEST_ST_PUB',
            notify_url: 'https://shop.example.com/webhook/payments',
            sandbox: true,
          },
        })
      })
      const ok = await h({ path: '/setup/alipay-test', method: 'POST', body: '{}' })
      assert.equal(ok.status, 200)
      assert.equal(ok.body.ok, true)
      assert.equal(ok.body.sandbox, true)
      assert.ok(ok.body.sample_payment_link.includes('openapi-sandbox.dl.alipaydev.com'))
      assert.equal(JSON.stringify(ok.body).includes('BEGIN PRIVATE KEY'), false)

      process.env.TEST_ST_PRIV = 'not-a-pem'
      const bad = await h({ path: '/setup/alipay-test', method: 'POST', body: '{}' })
      assert.equal(bad.status, 200)
      assert.equal(bad.body.ok, false)
      assert.equal(bad.body.checks.find((c) => c.id === 'private_key').ok, false)
    })
  } finally {
    delete process.env.TEST_ST_PRIV
    delete process.env.TEST_ST_PUB
  }
})

test('CSV 导出（UTF-8 BOM、公式注入转义、PII 脱敏、日期过滤）与独立管理页对齐检查', async () => {
  await withTmp(async (dir) => {
    const { rt, h } = setup(dir)
    const ord = rt.ledger.createOrder({
      client_order_id: 'csv-1',
      item_id: 'demo-ebook',
      quantity: 1,
      buyer: { contact: '13800138000' },
      contract_ref: '=SUM(1+1)',
    })
    assert.equal(ord.ok, true)

    const exp = await h({ path: '/export/orders.csv', method: 'GET' })
    assert.equal(exp.status, 200)
    assert.ok(exp.contentType.startsWith('text/csv'))
    assert.equal(exp.headers['x-content-type-options'], 'nosniff')
    assert.ok(exp.body.startsWith('\uFEFF'))
    // 原始手机号不能出现在导出里
    assert.equal(exp.body.includes('13800138000'), false)
    // 公式注入被前缀单引号中和
    assert.ok(exp.body.includes("'=SUM(1+1)"))

    const rfCsv = await h({ path: '/export/refunds.csv', method: 'GET' })
    assert.equal(rfCsv.status, 200)
    assert.ok(rfCsv.body.startsWith('\uFEFF'))

    const auCsv = await h({ path: '/export/audit.csv', method: 'GET' })
    assert.equal(auCsv.status, 200)
    assert.ok(auCsv.body.startsWith('\uFEFF'))

    // 日期范围过滤掉未来范围
    const empty = await h({ path: '/export/orders.csv', method: 'GET', query: { from: '2099-01-01' } })
    assert.equal(empty.status, 200)
    assert.equal(empty.body.trim().split(/\r?\n/).length, 1)

    // 独立管理页包含对齐的功能入口
    const adm = renderStandaloneAdminHtml()
    for (const marker of ['upload-image', 'alipay-test', 'close-payment', 'sync-refund', 'export/orders.csv', '/quotes']) {
      assert.ok(adm.includes(marker), `standalone admin 缺少 ${marker}`)
    }
  })
})

test('用户可读短链接 /shop/* 路由、setup 输出、order_status.html_url 与面板/管理页链接', async () => {
  await withTmp(async (dir) => {
    const { rt, h } = setup(dir, (raw) => {
      raw.dsh = { ...(raw.dsh ?? {}), agent: { ...(raw.dsh?.agent ?? {}), public_base_url: 'https://shop.example.com' } }
    })

    // 1) GET /setup 返回可读店铺链接与付款回跳地址
    const st = await h({ path: '/setup', method: 'GET' })
    assert.equal(st.status, 200)
    assert.equal(st.body.endpoints.storefront, 'https://shop.example.com/shop')
    assert.equal(st.body.endpoints.alipay_return, 'https://shop.example.com/shop/payment-return')
    assert.equal(st.body.return_url_suggestion, 'https://shop.example.com/shop/payment-return')

    // 2) 下单响应附带可读 html_url，且保留旧 url 兼容字段
    const tok = signCardToken(rt.secret, 'demo-ebook')
    const ordRes = await h({
      path: '/cards/demo-ebook/order',
      method: 'POST',
      body: JSON.stringify({ client_order_id: 'shop-link-1', quantity: 1, card_token: tok }),
    })
    assert.equal(ordRes.status, 200)
    const oid = ordRes.body.order.order_id
    const orderTok = ordRes.body.order_status.token
    assert.equal(ordRes.body.order_status.html_url, `/shop/orders/${encodeURIComponent(oid)}`)
    assert.ok(ordRes.body.order_status.url.startsWith('/dsh-agent-business-api/cards/orders/'))

    // 3) 通过 registerBackendApi 挂载 /shop 前缀路由验证各类可读路径
    const routes = new Map()
    const fakeCtx = {
      get: (name) => (name === 'webServer' ? { register: (def) => { routes.set(def.path, def.handler); return () => {} } } : undefined),
    }
    registerBackendApi(fakeCtx, rt)
    const shop = routes.get('/shop')
    assert.ok(shop, '必须注册 /shop 路由')

    const callShop = async (url, method = 'GET') => {
      const res = new EventEmitter()
      let statusCode = 0
      let headers = {}
      let body = ''
      res.writeHead = (code, hdrs) => { statusCode = code; headers = hdrs ?? {} }
      res.end = (buf) => { body = buf === undefined ? '' : String(buf) }
      await shop({ url, method, headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res)
      return { statusCode, headers, body }
    }

    const sf = await callShop('/shop')
    assert.equal(sf.statusCode, 200)
    assert.ok(sf.body.includes('href="/shop/demo-ebook"'))

    const item = await callShop('/shop/demo-ebook')
    assert.equal(item.statusCode, 200)
    assert.ok(item.body.includes('/dsh-agent-business-api/cards/demo-ebook/order'))
    assert.ok(item.body.includes('/dsh-agent-business-api/cards/quote'))

    const ordOk = await callShop(`/shop/orders/${encodeURIComponent(oid)}?token=${encodeURIComponent(orderTok)}`)
    assert.equal(ordOk.statusCode, 200)
    assert.ok(ordOk.body.includes(oid))

    const ordBad = await callShop(`/shop/orders/${encodeURIComponent(oid)}?token=bad`)
    assert.equal(ordBad.statusCode, 403)

    const ret = await callShop('/shop/payment-return')
    assert.equal(ret.statusCode, 200)
    assert.ok(ret.body.includes('href="/shop"'))

    const cat = await callShop('/shop/catalog.json')
    assert.equal(cat.statusCode, 200)
    assert.ok(Array.isArray(JSON.parse(cat.body).cards))

    const post = await callShop('/shop', 'POST')
    assert.equal(post.statusCode, 405)

    // 4) 商家后台与独立管理页都使用 /shop 可读链接
    const adm = renderStandaloneAdminHtml()
    assert.ok(adm.includes("var SHOP='/shop'"))
    assert.equal(adm.includes("API+'/storefront'"), false)
    assert.ok(adm.includes('店铺分享链接（发给客户）'))
    assert.ok(adm.includes('对外协议端点（给外部 AI / Agent 与支付网关）'))
    assert.ok(adm.includes('复制链接'))

    const clientSrc = readFileSync(join(here, '..', 'client.js'), 'utf8')
    assert.ok(clientSrc.includes('const SHOP_PATH = "/shop"'))
    assert.ok(clientSrc.includes('window.open(SHOP_ROOT, "_blank", "noopener")'))
    assert.equal(clientSrc.includes('window.open(API_ROOT + "/storefront"'), false)
    assert.ok(clientSrc.includes('店铺分享链接（发给客户）'))
    assert.ok(clientSrc.includes('对外协议端点（给外部 AI / Agent 与支付网关）'))
  })
})
