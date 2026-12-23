import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { createAlipayBridge } from '../extensions/bridge-alipay/index.mjs'
import { signParams } from '../lib/alipay.js'
import { verifyWebhookSignature } from '../lib/payments.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

process.env.BRIDGE_TEST_PRIV = privateKey
process.env.BRIDGE_TEST_PUB = publicKey

const rail = {
  rail_id: 'alipay',
  kind: 'alipay_aipay',
  status: 'connected',
  config: {
    app_id: '2026000000000001',
    seller_id: '2088000000000001',
    private_key_ref: 'env://BRIDGE_TEST_PRIV',
    alipay_public_key_ref: 'env://BRIDGE_TEST_PUB',
    notify_url: 'https://shop.example.com/notify/alipay',
  },
}

const merchant = {
  merchant: { id: 'bridge-demo', name: '桥接演示店' },
  catalog: [{ item_id: 'sku_1', name: '示例商品', type: 'physical', description: 'desc' }],
}
const order = { order_id: 'ord_b1', item_id: 'sku_1', quantity: 1, unit_price: '9.90' }
const checkout = {
  checkout_id: 'chk_b1',
  order_id: 'ord_b1',
  amount: '9.90',
  currency: 'CNY',
  expires_at: new Date(Date.now() + 1800_000).toISOString(),
}

test('bridge-alipay：prepay 向网关发 POST 并返回 prepay_id', async () => {
  const calls = []
  const mockFetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ alipay_trade_order_prepay_response: { code: '10000', prepay_id: 'pp_123' } }),
    }
  }
  const bridge = createAlipayBridge({ rail, merchant, fetchImpl: mockFetch })
  const r = await bridge.prepay({ order, checkout })
  assert.equal(r.ok, true)
  assert.equal(r.prepay_id, 'pp_123')
  assert.equal(calls.length, 1)
  assert.ok(calls[0].url.includes('openapi.alipay.com'))
  assert.equal(calls[0].init.method, 'POST')
})

test('bridge-alipay：queryAndRelay 查到已支付后签名中继至店头', async () => {
  const relayed = []
  const mockFetch = async (url, init) => {
    if (String(url).includes('openapi.alipay.com')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          alipay_trade_query_response: { code: '10000', trade_status: 'TRADE_SUCCESS', total_amount: '9.90', trade_no: 'tr_1' },
        }),
      }
    }
    relayed.push({ url: String(url), init })
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const bridge = createAlipayBridge({
    rail,
    merchant,
    webhookUrl: 'http://merchant:3000/webhook/payments',
    webhookSecret: 'wh-secret',
    fetchImpl: mockFetch,
  })
  const r = await bridge.queryAndRelay({ checkoutId: 'chk_b1' })
  assert.equal(r.ok, true)
  assert.equal(r.relayed, true)
  assert.equal(relayed.length, 1)
  const raw = relayed[0].init.body
  assert.equal(verifyWebhookSignature(raw, relayed[0].init.headers, 'wh-secret').ok, true)
  assert.equal(JSON.parse(raw).status, 'paid')
})

test('bridge-alipay：verifyAndRelayNotify 校验 RSA2 与 app_id 后中继并回 success', async () => {
  const relayed = []
  const mockFetch = async (url, init) => {
    relayed.push({ url: String(url), init })
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const bridge = createAlipayBridge({
    rail,
    merchant,
    webhookUrl: 'http://merchant:3000/webhook/payments',
    webhookSecret: 'wh-secret',
    fetchImpl: mockFetch,
  })

  const form = {
    app_id: '2026000000000001',
    seller_id: '2088000000000001',
    notify_id: 'ntf_b1',
    out_trade_no: 'chk_b1',
    trade_status: 'TRADE_SUCCESS',
    total_amount: '9.90',
    sign_type: 'RSA2',
  }
  form.sign = signParams(form, privateKey)

  const ok = await bridge.verifyAndRelayNotify({ rawForm: new URLSearchParams(form).toString() })
  assert.equal(ok.ok, true)
  assert.equal(ok.httpStatus, 200)
  assert.equal(ok.body, 'success')
  assert.equal(relayed.length, 1)

  const tampered = { ...form, total_amount: '0.01' }
  const bad = await bridge.verifyAndRelayNotify({ rawForm: new URLSearchParams(tampered).toString() })
  assert.equal(bad.ok, false)
  assert.equal(bad.httpStatus, 401)
  assert.equal(bad.body, 'fail')

  const wrongApp = { ...form, app_id: '999999' }
  wrongApp.sign = signParams(wrongApp, privateKey)
  const mismatch = await bridge.verifyAndRelayNotify({ rawForm: new URLSearchParams(wrongApp).toString() })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.httpStatus, 400)
  assert.equal(mismatch.code, 'APP_ID_MISMATCH')
})
