import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRuntime } from '../lib/runtime.js'
import { createBackendHandler } from '../lib/backend.js'
import { signCardToken } from '../lib/cards.js'
import { goodsDetailOf } from '../lib/alipay.js'

const here = dirname(fileURLToPath(import.meta.url))
const withTmp = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-comm-ext-'))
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

test('多商品购物车、优惠券（fixed/percent/门槛/上限/互斥）与运费模板（包邮/地区差异/数字免邮）', async () => {
  await withTmp(async (dir) => {
    const { rt, h } = setup(dir, (raw) => {
      raw.limits.max_order_amount = '1000.00'
      raw.promotions = {
        coupons: [
          { code: 'SAVE20', type: 'fixed', value: '20.00', min_spend: '100.00', max_uses: 1, active: true },
          { code: 'OFF10', type: 'percent', value: 10, item_ids: ['demo-ebook'], active: true },
          { code: 'OLD', type: 'fixed', value: '10.00', expires_at: '2020-01-01T00:00:00Z', active: true },
        ],
      }
      raw.shipping = {
        default_fee: '10.00',
        free_shipping_above: '300.00',
        regions: [{ region: '新疆', fee: '25.00', free_above: '500.00' }],
      }
    })

    // 1) 纯数字商品免运费 + 百分比券仅对 demo-ebook 生效
    const qDig = rt.ledger.calculateQuote({ item_id: 'demo-ebook', quantity: 1, coupon_code: 'OFF10', shipping_region: '新疆' })
    assert.equal(qDig.ok, true)
    assert.equal(qDig.quote.shipping_fee, '0.00')
    assert.equal(qDig.quote.discount, '19.90')
    assert.equal(qDig.quote.total, '179.10')

    // 2) 过期券与手工折扣叠加均被拒
    assert.equal(rt.ledger.calculateQuote({ item_id: 'demo-ebook', quantity: 1, coupon_code: 'OLD' }).code, 'PROMO.COUPON_EXPIRED')
    assert.equal(rt.ledger.calculateQuote({ item_id: 'demo-ebook', quantity: 1, coupon_code: 'SAVE20', discount_pct: 5 }).ok, false)

    // 3) 多商品购物车报价与下单（含实物 → 地区运费 25.00）
    const qCart = rt.ledger.calculateQuote({
      items: [
        { item_id: 'demo-ebook', quantity: 1 },
        { item_id: 'demo-physical', quantity: 2 },
      ],
      coupon_code: 'SAVE20',
      shipping_region: '新疆',
    })
    assert.equal(qCart.ok, true)
    assert.equal(qCart.quote.items.length, 2)
    assert.equal(qCart.quote.shipping_fee, '25.00')

    // 通过 HTTP 购物车下单端点 POST /cards/cart/order
    const cartTok = signCardToken(rt.secret, '__cart__')
    const ordRes = await h({
      path: '/cards/cart/order',
      method: 'POST',
      body: JSON.stringify({
        client_order_id: 'cart-http-1',
        card_token: cartTok,
        items: [
          { item_id: 'demo-ebook', quantity: 1 },
          { item_id: 'demo-physical', quantity: 2 },
        ],
        coupon_code: 'SAVE20',
        shipping_region: '新疆',
      }),
    })
    assert.equal(ordRes.status, 200)
    assert.equal(ordRes.body.order.items.length, 2)
    assert.equal(ordRes.body.order.coupon.code, 'SAVE20')
    assert.equal(ordRes.body.order.shipping_fee, '25.00')
    assert.equal(rt.ledger.committedQty('demo-physical'), 2)

    // 支付宝 goods_detail 输出多行明细
    const gd = goodsDetailOf(ordRes.body.order, rt.merchant)
    assert.equal(gd.length, 2)

    // SAVE20 max_uses=1，再次使用应报 COUPON_DEPLETED
    const reuse = rt.ledger.createOrder({ client_order_id: 'cart-reuse-1', item_id: 'demo-ebook', quantity: 1, coupon_code: 'SAVE20' })
    assert.equal(reuse.code, 'PROMO.COUPON_DEPLETED')

    // 店铺页包含购物车入口
    const sf = await h({ path: '/storefront', method: 'GET' })
    assert.equal(sf.status, 200)
    assert.ok(sf.body.includes('加入购物车'))
    assert.ok(sf.body.includes('/cards/cart/order'))
  })
})

test('本地主图上传（魔数校验、防伪装）与 /media 二进制读取 + 设置更新营销运费', async () => {
  await withTmp(async (dir) => {
    const { h } = setup(dir)

    // 伪装成 PNG 的 HTML 必须拒绝
    const fake = await h({
      path: '/catalog/upload-image',
      method: 'POST',
      body: JSON.stringify({ content_type: 'image/png', data_base64: Buffer.from('<script>alert(1)</script>').toString('base64') }),
    })
    assert.equal(fake.status, 400)
    assert.equal(fake.body.code, 'INVALID_IMAGE_CONTENT')

    // 合法最小 PNG（带 PNG 魔数 + >=12 字节）
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
    const up = await h({
      path: '/catalog/upload-image',
      method: 'POST',
      body: JSON.stringify({ filename: 'cover.png', content_type: 'image/png', data_base64: `data:image/png;base64,${pngBuf.toString('base64')}` }),
    })
    assert.equal(up.status, 200)
    assert.match(up.body.url, /^\/dsh-agent-business-api\/media\/img_[a-f0-9]{16}\.png$/)

    // 绑定到商品主图（校验器必须放行本地上传路径）
    const patch = await h({ path: '/catalog/items/demo-ebook', method: 'PATCH', body: JSON.stringify({ image_url: up.body.url }) })
    assert.equal(patch.status, 200)

    // 公开读取图片二进制 + nosniff
    const media = await h({ path: `/media/${up.body.filename}`, method: 'GET' })
    assert.equal(media.status, 200)
    assert.equal(media.contentType, 'image/png')
    assert.equal(media.headers['x-content-type-options'], 'nosniff')
    assert.ok(Buffer.isBuffer(media.body))

    // 更新营销与运费设置
    const setRes = await h({
      path: '/settings',
      method: 'POST',
      body: JSON.stringify({
        promotions: { coupons: [{ code: 'NEW5', type: 'fixed', value: '5.00', active: true }] },
        shipping: { default_fee: '8.00', free_shipping_above: '99.00', regions: [] },
      }),
    })
    assert.equal(setRes.status, 200)
    assert.equal(setRes.body.settings.promotions.coupons[0].code, 'NEW5')
    assert.equal(setRes.body.settings.shipping.default_fee, '8.00')
  })
})
