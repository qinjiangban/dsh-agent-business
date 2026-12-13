import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import {
  canonicalize,
  signParams,
  verifyNotify,
  buildPrepayRequest,
  notifyToEvent,
  resolveSecretRef,
} from '../lib/alipay.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

process.env.ALIPAY_TEST_PRIVATE_KEY = privateKey
process.env.ALIPAY_TEST_PUBLIC_KEY = publicKey

const rail = {
  rail_id: 'alipay',
  kind: 'alipay_aipay',
  status: 'connected',
  config: {
    app_id: '2021000000000001',
    private_key_ref: 'env://ALIPAY_TEST_PRIVATE_KEY',
    alipay_public_key_ref: 'env://ALIPAY_TEST_PUBLIC_KEY',
    notify_url: 'https://shop.example.com/webhook/payments/alipay',
    seller_id: '2088000000000001',
  },
}

// 真实账本订单形状：一单一商品、扁平字段（没有 items 数组）。
// 早期用例用的是 { items: [...] }，与 ledger.createOrder 产出的对象不符，
// 导致 goods_detail 恒为空却一直"测试通过"。
const merchant = {
  merchant: { id: 'starlight-courses', name: '云栖咖啡烘焙厂' },
  catalog: [{ item_id: 'sku_1', name: '耶加雪菲', type: 'physical', description: '水洗 200g' }],
}
const order = { order_id: 'ord_test_1', item_id: 'sku_1', quantity: 2, unit_price: '99.50' }
const checkout = {
  checkout_id: 'chk_test_1',
  order_id: 'ord_test_1',
  amount: '199.00',
  currency: 'CNY',
  expires_at: new Date(Date.now() + 1800_000).toISOString(),
}

test('支付宝：参数规范化按字典序并剔除空值与签名', () => {
  const s = canonicalize({ b: '2', a: '1', sign: 'x', sign_type: 'RSA2', empty: '' })
  assert.equal(s, 'a=1&b=2')
})

test('支付宝：密钥只接受 env:// 引用', () => {
  assert.throws(() => resolveSecretRef('file://secret'), /只允许 env/)
  assert.throws(() => resolveSecretRef('env://NOT_SET_VAR_XYZ'), /未设置/)
  assert.equal(resolveSecretRef('env://ALIPAY_TEST_PRIVATE_KEY').includes('BEGIN PRIVATE KEY'), true)
})

test('支付宝：prepay 请求含必填字段与 RSA2 签名', () => {
  const { params, gateway, biz } = buildPrepayRequest({ rail, merchant, order, checkout })
  assert.equal(params.method, 'alipay.trade.order.prepay')
  assert.equal(params.sign_type, 'RSA2')
  assert.equal(params.app_id, '2021000000000001')
  assert.ok(params.sign && params.sign.length > 100)
  assert.equal(gateway, 'https://openapi.alipay.com/gateway.do')

  assert.equal(biz.product_code, 'QUICK_MSECURITY_PAY')
  assert.equal(biz.payment_type, 'agent_pay')
  assert.equal(biz.out_trade_no, 'chk_test_1')
  assert.equal(biz.total_amount, '199.00')
  assert.equal(biz.goods_detail[0].goods_id, 'sku_1')
  assert.equal(biz.goods_detail[0].quantity, '2')
  assert.equal(biz.goods_detail[0].goods_name, '耶加雪菲') // 从 catalog 回查，不是空数组
  assert.equal(biz.goods_detail[0].price, '99.50')
  assert.ok(biz.goods_detail[0].goods_category)
})

test('支付宝：签名可被公钥验证，篡改金额后验签失败', () => {
  const { params } = buildPrepayRequest({ rail, merchant, order, checkout })
  const form = { ...params, sign_type: 'RSA2' }
  const ok = verifyNotify(form, publicKey)
  assert.equal(ok.ok, true)

  const tampered = { ...form, biz_content: form.biz_content.replace('199.00', '1.00') }
  const bad = verifyNotify(tampered, publicKey)
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'signature-mismatch')
})

test('支付宝：异步通知归一化为内部支付事件', () => {
  const form = {
    notify_id: 'ntf_1',
    out_trade_no: 'chk_test_1',
    trade_status: 'TRADE_SUCCESS',
    total_amount: '199.00',
    trade_no: '2026121122001',
    gmt_payment: '2026-12-11 22:00:00',
  }
  const r = notifyToEvent(form)
  assert.equal(r.ok, true)
  assert.equal(r.event.status, 'paid')
  assert.equal(r.event.checkout_id, 'chk_test_1')
  assert.equal(r.event.amount, '199.00')
  assert.equal(r.channel.trade_no, '2026121122001')

  assert.equal(notifyToEvent({ ...form, trade_status: 'WAIT_BUYER_PAY' }).ok, false)
  assert.equal(notifyToEvent({ ...form, total_amount: '' }).ok, false)
})

test('支付宝：缺配置时 prepay 明确报错，不静默降级', () => {
  assert.throws(() => buildPrepayRequest({ rail: { kind: 'alipay_aipay', config: {} }, merchant, order, checkout }), /app_id/)
})
