import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, createSign, createCipheriv, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { buildPagePayUrl, verifyNotify as verifyAlipayNotify } from '../lib/alipay.js'
import {
  buildAuthorization,
  buildNativePayRequest,
  verifyNotifySignature,
  decryptResource,
  notifyToEvent,
} from '../lib/wechatpay.js'
import { createWechatBridge } from '../extensions/bridge-wechat/index.mjs'
import { createRuntime } from '../lib/runtime.js'
import { paymentWebhook } from '../lib/backend.js'

const here = dirname(fileURLToPath(import.meta.url))

const makeRsaPair = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })

function encryptResource(obj, apiV3Key, nonce = 'nonce1234567', aad = 'transaction') {
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(nonce, 'utf8'))
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'))
  const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    algorithm: 'AEAD_AES_256_GCM',
    ciphertext: Buffer.concat([enc, tag]).toString('base64'),
    nonce,
    associated_data: aad,
  }
}

function signWechatNotify(timestamp, nonce, rawBody, privateKeyPem) {
  const signer = createSign('RSA-SHA256')
  signer.update(`${timestamp}\n${nonce}\n${rawBody}\n`, 'utf8')
  return signer.sign(privateKeyPem, 'base64')
}

test('支付宝网页支付链接 buildPagePayUrl 生成可验签 URL', () => {
  const keys = makeRsaPair()
  process.env.TEST_ALI_PRIV_040 = keys.privateKey
  try {
    const rail = {
      rail_id: 'alipay',
      kind: 'alipay_aipay',
      config: {
        app_id: '202600010002',
        private_key_ref: 'env://TEST_ALI_PRIV_040',
        notify_url: 'https://shop.example.com/webhook/payments',
        return_url: 'https://shop.example.com/done',
      },
    }
    const built = buildPagePayUrl({
      rail,
      merchant: { merchant: { name: '演示店' } },
      order: { order_id: 'ord_1' },
      checkout: { checkout_id: 'chk_1', amount: '19.90', expires_at: '2026-12-31T10:00:00Z' },
    })
    const url = new URL(built.url)
    assert.equal(url.searchParams.get('method'), 'alipay.trade.page.pay')
    assert.equal(url.searchParams.get('return_url'), 'https://shop.example.com/done')
    const params = Object.fromEntries(url.searchParams.entries())
    assert.equal(verifyAlipayNotify(params, keys.publicKey).ok, true)
  } finally {
    delete process.env.TEST_ALI_PRIV_040
  }
})

test('微信支付 v3：Authorization、Native 整数分金额、AES-GCM 解密、RSA 验签与事件归一化', () => {
  const mchKeys = makeRsaPair()
  const platformKeys = makeRsaPair()
  const apiV3Key = '0123456789abcdef0123456789abcdef'
  process.env.TEST_WX_PRIV_040 = mchKeys.privateKey
  try {
    const auth = buildAuthorization({
      method: 'POST',
      urlPath: '/v3/pay/transactions/native',
      body: '{"a":1}',
      mchid: '1900000001',
      serialNo: 'SERIAL001',
      privateKeyPem: mchKeys.privateKey,
      timestamp: 1700000000,
      nonce: 'n123',
    })
    assert.match(auth, /^WECHATPAY2-SHA256-RSA2048 mchid="1900000001"/)
    assert.match(auth, /serial_no="SERIAL001"/)

    const rail = {
      rail_id: 'wechat',
      kind: 'wechat_aipay',
      config: {
        mchid: '1900000001',
        appid: 'wx1234567890abcdef',
        serial_no: 'SERIAL001',
        private_key_ref: 'env://TEST_WX_PRIV_040',
        notify_url: 'https://shop.example.com/webhook/payments',
      },
    }
    const req = buildNativePayRequest({
      rail,
      merchant: { merchant: { name: '咖啡馆' } },
      order: { order_id: 'ord_wx_1' },
      checkout: { checkout_id: 'chk_wx_1', amount: '12.34' },
    })
    assert.equal(req.payload.amount.total, 1234)
    assert.equal(req.payload.out_trade_no, 'chk_wx_1')

    const plain = {
      mchid: '1900000001',
      appid: 'wx1234567890abcdef',
      out_trade_no: 'chk_wx_1',
      transaction_id: '4200001234',
      trade_state: 'SUCCESS',
      success_time: '2026-12-24T00:00:00+08:00',
      amount: { total: 1234, currency: 'CNY' },
    }
    const resource = encryptResource(plain, apiV3Key)
    const decrypted = decryptResource(resource, apiV3Key)
    assert.equal(decrypted.transaction_id, '4200001234')

    const envelope = JSON.stringify({ id: 'ev_wx_1', event_type: 'TRANSACTION.SUCCESS', resource })
    const sig = signWechatNotify('1700000001', 'nonce_cb', envelope, platformKeys.privateKey)
    assert.equal(
      verifyNotifySignature({
        headers: {
          'Wechatpay-Timestamp': '1700000001',
          'Wechatpay-Nonce': 'nonce_cb',
          'Wechatpay-Signature': sig,
        },
        rawBody: envelope,
        platformPublicKeyPem: platformKeys.publicKey,
      }).ok,
      true,
    )
    assert.equal(
      verifyNotifySignature({
        headers: {
          'Wechatpay-Timestamp': '1700000001',
          'Wechatpay-Nonce': 'nonce_cb',
          'Wechatpay-Signature': sig,
        },
        rawBody: envelope + ' ',
        platformPublicKeyPem: platformKeys.publicKey,
      }).ok,
      false,
    )

    const mapped = notifyToEvent(decrypted)
    assert.equal(mapped.ok, true)
    assert.equal(mapped.event.amount, '12.34')
    assert.equal(mapped.event.status, 'paid')
    assert.equal(mapped.event.event_id, '4200001234')
  } finally {
    delete process.env.TEST_WX_PRIV_040
  }
})

test('bridge-wechat：prepay、queryAndRelay、verifyAndRelayNotify 闭环', async () => {
  const mchKeys = makeRsaPair()
  const platformKeys = makeRsaPair()
  const apiV3Key = 'abcdef0123456789abcdef0123456789'
  process.env.TEST_WXB_PRIV = mchKeys.privateKey
  process.env.TEST_WXB_V3 = apiV3Key
  process.env.TEST_WXB_PLAT = platformKeys.publicKey
  try {
    const relayed = []
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith('/v3/pay/transactions/native')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ code_url: 'weixin://wxpay/bizpayurl?pr=TEST' }) }
      }
      if (String(url).includes('/out-trade-no/')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ trade_state: 'SUCCESS', transaction_id: 'tx_q_1', amount: { total: 990 } }),
        }
      }
      if (String(url).endsWith('/webhook/payments')) {
        relayed.push({ body: JSON.parse(init.body), sig: init.headers['x-dsh-signature'] })
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      return { ok: false, status: 404, text: async () => '{}' }
    }
    const bridge = createWechatBridge({
      rail: {
        rail_id: 'wechat',
        kind: 'wechat_aipay',
        config: {
          mchid: '1900000002',
          appid: 'wx2222',
          serial_no: 'SER2',
          private_key_ref: 'env://TEST_WXB_PRIV',
          apiv3_key_ref: 'env://TEST_WXB_V3',
          platform_cert_ref: 'env://TEST_WXB_PLAT',
          notify_url: 'https://shop.example.com/webhook/payments',
        },
      },
      merchant: { merchant: { name: '测试店' } },
      webhookUrl: 'https://shop.example.com/webhook/payments',
      webhookSecret: 'sec_' + randomBytes(6).toString('hex'),
      fetchImpl,
    })

    const prepay = await bridge.prepay({ order: { order_id: 'o1' }, checkout: { checkout_id: 'c1', amount: '9.90' } })
    assert.equal(prepay.ok, true)
    assert.equal(prepay.code_url, 'weixin://wxpay/bizpayurl?pr=TEST')

    const qry = await bridge.queryAndRelay({ checkoutId: 'c1', relay: true })
    assert.equal(qry.ok, true)
    assert.equal(qry.relayed, true)
    assert.equal(relayed.length, 1)
    assert.equal(relayed[0].body.amount, '9.90')

    const plain = {
      mchid: '1900000002',
      appid: 'wx2222',
      out_trade_no: 'c1',
      transaction_id: 'tx_cb_1',
      trade_state: 'SUCCESS',
      amount: { total: 990, currency: 'CNY' },
    }
    const rawBody = JSON.stringify({ id: 'ev_2', resource: encryptResource(plain, apiV3Key) })
    const sig = signWechatNotify('1700000009', 'n9', rawBody, platformKeys.privateKey)
    const cb = await bridge.verifyAndRelayNotify({
      headers: { 'Wechatpay-Timestamp': '1700000009', 'Wechatpay-Nonce': 'n9', 'Wechatpay-Signature': sig },
      rawBody,
    })
    assert.equal(cb.ok, true)
    assert.equal(cb.relayed, true)
    assert.equal(relayed.length, 2)
  } finally {
    delete process.env.TEST_WXB_PRIV
    delete process.env.TEST_WXB_V3
    delete process.env.TEST_WXB_PLAT
  }
})

test('paymentWebhook：直连微信支付 v3 回调验签解密并完成订单入账', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-wx-wh-'))
  const mchKeys = makeRsaPair()
  const platformKeys = makeRsaPair()
  const apiV3Key = '1234567890abcdef1234567890abcdef'
  process.env.TEST_WXW_PRIV = mchKeys.privateKey
  process.env.TEST_WXW_V3 = apiV3Key
  process.env.TEST_WXW_PLAT = platformKeys.publicKey
  try {
    const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
    raw.payments.rails.push({
      rail_id: 'wechat',
      kind: 'wechat_aipay',
      status: 'connected',
      currencies: ['CNY'],
      config: {
        mchid: '1900000003',
        appid: 'wx3333',
        serial_no: 'SER3',
        private_key_ref: 'env://TEST_WXW_PRIV',
        apiv3_key_ref: 'env://TEST_WXW_V3',
        platform_cert_ref: 'env://TEST_WXW_PLAT',
        notify_url: 'https://shop.example.com/webhook/payments',
      },
    })
    const merchantFile = join(dir, 'merchant.json')
    writeFileSync(merchantFile, JSON.stringify(raw, null, 2))
    const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })

    const ord = rt.ledger.createOrder({ client_order_id: 'wx-wh-1', item_id: 'demo-ebook', quantity: 1 })
    const chk = rt.ledger.createCheckout({ order_id: ord.order.order_id, rail_id: 'wechat' })
    const totalCents = Math.round(Number(ord.order.total) * 100)

    const decrypted = {
      mchid: '1900000003',
      appid: 'wx3333',
      out_trade_no: chk.checkout.checkout_id,
      transaction_id: '4200009999',
      trade_state: 'SUCCESS',
      amount: { total: totalCents, currency: 'CNY' },
    }
    const rawBody = JSON.stringify({ id: 'ev_wx_wh', resource: encryptResource(decrypted, apiV3Key) })
    const sig = signWechatNotify('1700000099', 'nonce_wh', rawBody, platformKeys.privateKey)

    const out = paymentWebhook(rt, {
      raw: rawBody,
      contentType: 'application/json',
      headers: {
        'wechatpay-timestamp': '1700000099',
        'wechatpay-nonce': 'nonce_wh',
        'wechatpay-signature': sig,
      },
    })
    assert.equal(out.status, 200)
    assert.equal(out.body.code, 'SUCCESS')
    assert.equal(rt.ledger.getOrder({ order_id: ord.order.order_id }).order.status, 'paid')
  } finally {
    delete process.env.TEST_WXW_PRIV
    delete process.env.TEST_WXW_V3
    delete process.env.TEST_WXW_PLAT
    rmSync(dir, { recursive: true, force: true })
  }
})
