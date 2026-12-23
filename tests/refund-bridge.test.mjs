import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import {
  buildRefundRequest as buildAlipayRefund,
  requestRefund as requestAlipayRefund,
  queryRefund as queryAlipayRefund,
  verifyNotify as verifyAlipayNotify,
} from '../lib/alipay.js'
import {
  buildRefundRequest as buildWechatRefund,
  requestRefund as requestWechatRefund,
  queryRefund as queryWechatRefund,
} from '../lib/wechatpay.js'
import { createAlipayBridge } from '../extensions/bridge-alipay/index.mjs'
import { createWechatBridge } from '../extensions/bridge-wechat/index.mjs'
import { createRuntime } from '../lib/runtime.js'
import { createBackendHandler } from '../lib/backend.js'
import { signEvent } from '../lib/payments.js'

const here = dirname(fileURLToPath(import.meta.url))
const makeRsaPair = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })

const withTmp = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-refund-br-'))
  try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('支付宝退款：buildRefundRequest 签名、fund_change=Y 结清、fund_change=N 需查单、REFUND_SUCCESS 确认', async () => {
  const keys = makeRsaPair()
  process.env.TEST_AR_PRIV = keys.privateKey
  try {
    const rail = {
      rail_id: 'alipay',
      kind: 'alipay_aipay',
      config: { app_id: '2026001', private_key_ref: 'env://TEST_AR_PRIV', notify_url: 'https://shop.example.com/webhook/payments' },
    }
    const built = buildAlipayRefund({ rail, checkoutId: 'chk_1', refundAmount: '12.5', outRequestNo: 'rf_1', refundReason: '拍错了' })
    assert.equal(built.params.method, 'alipay.trade.refund')
    assert.equal(verifyAlipayNotify(built.params, keys.publicKey).ok, true)
    const biz = JSON.parse(built.params.biz_content)
    assert.equal(biz.out_trade_no, 'chk_1')
    assert.equal(biz.refund_amount, '12.50')
    assert.equal(biz.out_request_no, 'rf_1')

    const settled = await requestAlipayRefund({
      rail,
      checkoutId: 'chk_1',
      refundAmount: '12.50',
      outRequestNo: 'rf_1',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ alipay_trade_refund_response: { code: '10000', fund_change: 'Y', trade_no: 'ali_t1', refund_fee: '12.50' } }),
      }),
    })
    assert.equal(settled.ok, true)
    assert.equal(settled.settled, true)
    assert.equal(settled.status, 'settled')

    const pending = await requestAlipayRefund({
      rail,
      checkoutId: 'chk_1',
      refundAmount: '12.50',
      outRequestNo: 'rf_2',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ alipay_trade_refund_response: { code: '10000', fund_change: 'N', trade_no: 'ali_t1' } }),
      }),
    })
    assert.equal(pending.ok, true)
    assert.equal(pending.settled, false)
    assert.equal(pending.needs_query, true)
    assert.equal(pending.status, 'pending_query')

    const qr = await queryAlipayRefund({
      rail,
      checkoutId: 'chk_1',
      outRequestNo: 'rf_2',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ alipay_trade_fastpay_refund_query_response: { code: '10000', refund_status: 'REFUND_SUCCESS', refund_amount: '12.50' } }),
      }),
    })
    assert.equal(qr.ok, true)
    assert.equal(qr.settled, true)

    const bridge = createAlipayBridge({
      rail,
      merchant: { merchant: { name: 'Demo' } },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ alipay_trade_refund_response: { code: '10000', fund_change: 'Y', trade_no: 'ali_b1' } }),
      }),
    })
    const br = await bridge.refund({ checkoutId: 'chk_1', refundAmount: '12.50', outRequestNo: 'rf_b1' })
    assert.equal(br.settled, true)
  } finally {
    delete process.env.TEST_AR_PRIV
  }
})

test('微信支付 v3 退款：整数分金额、超额校验、PROCESSING/SUCCESS 与桥接查询', async () => {
  const keys = makeRsaPair()
  process.env.TEST_WR_PRIV = keys.privateKey
  try {
    const rail = {
      rail_id: 'wechat',
      kind: 'wechat_aipay',
      config: { mchid: '1900001', appid: 'wx1', serial_no: 'SER1', private_key_ref: 'env://TEST_WR_PRIV', notify_url: 'https://shop.example.com/webhook/payments' },
    }
    const req = buildWechatRefund({ rail, checkoutId: 'chk_w1', outRefundNo: 'rf_w1', refundAmount: '5.50', totalAmount: '10.00', reason: '协商退款' })
    assert.equal(req.payload.amount.refund, 550)
    assert.equal(req.payload.amount.total, 1000)
    assert.throws(() => buildWechatRefund({ rail, checkoutId: 'chk_w1', outRefundNo: 'rf_w2', refundAmount: '11.00', totalAmount: '10.00' }))

    const proc = await requestWechatRefund({
      rail,
      checkoutId: 'chk_w1',
      outRefundNo: 'rf_w1',
      refundAmount: '5.50',
      totalAmount: '10.00',
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ status: 'PROCESSING', refund_id: '500001' }) }),
    })
    assert.equal(proc.ok, true)
    assert.equal(proc.settled, false)
    assert.equal(proc.needs_query, true)

    const qr = await queryWechatRefund({
      rail,
      outRefundNo: 'rf_w1',
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ status: 'SUCCESS', refund_id: '500001' }) }),
    })
    assert.equal(qr.ok, true)
    assert.equal(qr.settled, true)

    const wxBridge = createWechatBridge({
      rail,
      merchant: { merchant: { name: 'Demo' } },
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ status: 'SUCCESS', refund_id: '500002' }) }),
    })
    const br = await wxBridge.refund({ checkoutId: 'chk_w1', outRefundNo: 'rf_w2', refundAmount: '5.50', totalAmount: '10.00' })
    assert.equal(br.settled, true)
  } finally {
    delete process.env.TEST_WR_PRIV
  }
})

test('后端原路退款闭环：pending_query 不提前出账、sync-refund 确认后出账、累计退款超额拒写、失败 fail-closed', async () => {
  await withTmp(async (dir) => {
    const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
    raw.payments.rails.unshift({
      rail_id: 'alipay',
      kind: 'alipay_aipay',
      status: 'connected',
      currencies: ['CNY'],
      config: {
        app_id: '2026009',
        private_key_ref: 'env://TEST_BK_ALI_PRIV',
        alipay_public_key_ref: 'env://TEST_BK_ALI_PUB',
        notify_url: 'https://shop.example.com/webhook/payments',
        bridge_url: 'http://bridge.local',
      },
    })
    const merchantFile = join(dir, 'merchant.json')
    writeFileSync(merchantFile, JSON.stringify(raw, null, 2))
    const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
    const h = createBackendHandler(rt)

    const ord = rt.ledger.createOrder({ client_order_id: 'rf-loop-1', item_id: 'demo-ebook', quantity: 1 })
    const oid = ord.order.order_id
    const chk = rt.ledger.createCheckout({ order_id: oid, rail_id: 'alipay' })
    const ev = { event_id: 'evt-rf-1', checkout_id: chk.checkout.checkout_id, amount: ord.order.total, currency: 'CNY', status: 'paid', occurred_at: '2026-12-24T00:00:00Z' }
    rt.ledger.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, rt.secret) } })

    const r1 = rt.ledger.requestRefund({ order_id: oid, amount: '100.00', client_refund_id: 'crf-1' })
    assert.equal(r1.ok, true)
    // 累计退款校验：总额 199.00，已申请 100.00，再申 100.00 应拒绝
    const rTooMuch = rt.ledger.requestRefund({ order_id: oid, amount: '100.00', client_refund_id: 'crf-too-much' })
    assert.equal(rTooMuch.ok, false)

    const origFetch = globalThis.fetch
    try {
      // 1) 渠道返回失败 → 502 且账本不出账
      globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => ({ ok: false, status: 'failed', message: '余额不足' }) })
      const failRes = await h({ path: `/refunds/${r1.refund.refund_id}/issue`, method: 'POST', body: JSON.stringify({ execute_channel: true }) })
      assert.equal(failRes.status, 502)
      assert.equal(rt.ledger.getOrder({ order_id: oid }).order.status, 'paid')

      // 2) 渠道返回 pending_query → 保持 requested，不提前出账
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, settled: false, status: 'pending_query', out_request_no: r1.refund.refund_id }) })
      const pendRes = await h({ path: `/refunds/${r1.refund.refund_id}/issue`, method: 'POST', body: JSON.stringify({ execute_channel: true }) })
      assert.equal(pendRes.status, 200)
      assert.equal(pendRes.body.pending_query, true)
      assert.equal(rt.ledger.collections.refunds.find((x) => x.refund_id === r1.refund.refund_id).status, 'requested')

      // 3) 主动查退款结果返回 settled → 自动出账
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, settled: true, refund_status: 'REFUND_SUCCESS', out_request_no: r1.refund.refund_id }) })
      const syncRes = await h({ path: `/refunds/${r1.refund.refund_id}/sync-refund`, method: 'POST', body: '{}' })
      assert.equal(syncRes.status, 200)
      assert.equal(syncRes.body.settled, true)
      assert.equal(rt.ledger.getOrder({ order_id: oid }).order.status, 'refunded')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
