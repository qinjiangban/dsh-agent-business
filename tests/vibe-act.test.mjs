import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import {
  ALIPAY_GATEWAY,
  ALIPAY_SANDBOX_GATEWAY,
  configOf,
  buildPagePayUrl,
  buildCloseTradeRequest,
  closeTrade,
  signParams,
  verifyNotify,
} from '../lib/alipay.js'
import { createAlipayBridge } from '../extensions/bridge-alipay/index.mjs'
import { buildActProfile, ACT_PROFILE_PATH } from '../lib/act.js'
import { buildEndpointInventory } from '../lib/a2a.js'
import { validateMerchant, normalizeMerchant } from '../lib/schema.js'
import { authorize } from '../lib/auth.js'
import { createRuntime } from '../lib/runtime.js'
import { createBackendHandler, registerBackendApi } from '../lib/backend.js'
import { buildCheckoutPayload, signEvent } from '../lib/payments.js'

const here = dirname(fileURLToPath(import.meta.url))
const makeRsaPair = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })

const withTmp = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-vibe-act-'))
  try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('支付宝 Vibe Pay：沙箱网关切换、默认 return_url 与显式关闭', () => {
  const keys = makeRsaPair()
  process.env.TEST_VP_PRIV = keys.privateKey
  try {
    const prodCfg = configOf({ kind: 'alipay_aipay', config: {} })
    assert.equal(prodCfg.gateway, ALIPAY_GATEWAY)
    assert.equal(prodCfg.sandbox, false)

    const sbRail = {
      rail_id: 'alipay',
      kind: 'alipay_aipay',
      status: 'connected',
      config: {
        app_id: '2026001',
        private_key_ref: 'env://TEST_VP_PRIV',
        alipay_public_key_ref: 'env://TEST_VP_PUB',
        notify_url: 'https://shop.example.com/webhook/payments',
        sandbox: true,
      },
    }
    const sbCfg = configOf(sbRail)
    assert.equal(sbCfg.gateway, ALIPAY_SANDBOX_GATEWAY)
    assert.equal(sbCfg.sandbox, true)

    const built = buildCheckoutPayload(
      sbRail,
      { checkout_id: 'chk_sb_1', order_id: 'ord_sb_1', amount: '9.90', currency: 'CNY', created_at: '2026-12-25T00:00:00Z' },
      { merchant: { name: 'Demo' }, dsh: { agent: { public_base_url: 'https://shop.example.com' } } },
      { order_id: 'ord_sb_1', item_id: 'i1', quantity: 1, unit_price: '9.90' },
    )
    assert.equal(built.kind_payload.sandbox, true)
    const link = new URL(built.kind_payload.payment_link)
    assert.equal(`${link.origin}${link.pathname}`, ALIPAY_SANDBOX_GATEWAY)
    assert.equal(link.searchParams.get('return_url'), 'https://shop.example.com/dsh-agent-business-api/payments/alipay/return')

    // 显式关闭同步回跳
    const noRet = buildPagePayUrl({
      rail: sbRail,
      merchant: { merchant: { name: 'Demo' } },
      order: { order_id: 'o1' },
      checkout: { checkout_id: 'c1', amount: '9.90' },
      returnUrl: 'none',
    })
    assert.equal(new URL(noRet.url).searchParams.get('return_url'), null)

    // schema 对启用沙箱发出告警
    const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
    raw.payments.rails.push(sbRail)
    const rep = validateMerchant(raw)
    assert.equal(rep.ok, true)
    assert.ok(rep.warnings.some((w) => w.path.includes('sandbox')))
  } finally {
    delete process.env.TEST_VP_PRIV
  }
})

test('支付宝关单：buildCloseTradeRequest / closeTrade / bridge.close', async () => {
  const keys = makeRsaPair()
  process.env.TEST_CL_PRIV = keys.privateKey
  try {
    const rail = {
      rail_id: 'alipay',
      kind: 'alipay_aipay',
      config: { app_id: '2026002', private_key_ref: 'env://TEST_CL_PRIV', notify_url: 'https://shop.example.com/webhook/payments' },
    }
    const req = buildCloseTradeRequest({ rail, checkoutId: 'chk_cl_1' })
    assert.equal(req.params.method, 'alipay.trade.close')
    assert.equal(verifyNotify(req.params, keys.publicKey).ok, true)
    assert.equal(JSON.parse(req.params.biz_content).out_trade_no, 'chk_cl_1')

    const closed = await closeTrade({
      rail,
      checkoutId: 'chk_cl_1',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ alipay_trade_close_response: { code: '10000', msg: 'Success', out_trade_no: 'chk_cl_1', trade_no: 't_cl_1' } }),
      }),
    })
    assert.equal(closed.ok, true)
    assert.equal(closed.trade_no, 't_cl_1')

    const bridge = createAlipayBridge({
      rail,
      merchant: { merchant: { name: 'Demo' } },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ alipay_trade_close_response: { code: '10000', msg: 'Success', trade_no: 't_cl_2' } }),
      }),
    })
    const br = await bridge.close({ checkoutId: 'chk_cl_2' })
    assert.equal(br.ok, true)
  } finally {
    delete process.env.TEST_CL_PRIV
  }
})

test('同步回跳结果页 GET /payments/alipay/return 与管理面 POST /orders/:id/close-payment', async () => {
  const keys = makeRsaPair()
  process.env.TEST_RET_PRIV = keys.privateKey
  process.env.TEST_RET_PUB = keys.publicKey
  try {
    await withTmp(async (dir) => {
      const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
      raw.payments.rails.unshift({
        rail_id: 'alipay',
        kind: 'alipay_aipay',
        status: 'connected',
        currencies: ['CNY'],
        config: {
          app_id: '2026003',
          private_key_ref: 'env://TEST_RET_PRIV',
          alipay_public_key_ref: 'env://TEST_RET_PUB',
          notify_url: 'https://shop.example.com/webhook/payments',
          sandbox: true,
        },
      })
      const merchantFile = join(dir, 'merchant.json')
      writeFileSync(merchantFile, JSON.stringify(raw, null, 2))
      const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
      const h = createBackendHandler(rt)

      // 公开读鉴权放行
      assert.equal(authorize({ path: '/payments/alipay/return', method: 'GET', headers: { 'x-forwarded-for': '203.0.113.1' } }, { apiKey: null, adminToken: null, requireReadAuth: false }).ok, true)

      // 1) 无参数中性状态
      const neutral = await h({ path: '/payments/alipay/return', method: 'GET', query: {} })
      assert.equal(neutral.status, 200)
      assert.ok(neutral.body.includes('未携带订单参数'))

      // 2) 未付款订单带合法签名回跳：绝不把同步回跳判为已付款
      const ord = rt.ledger.createOrder({ client_order_id: 'ret-1', item_id: 'demo-ebook', quantity: 1 })
      const oid = ord.order.order_id
      const chk = rt.ledger.createCheckout({ order_id: oid, rail_id: 'alipay' })
      const q = { out_trade_no: chk.checkout.checkout_id, trade_no: 'ali_ret_1', total_amount: ord.order.total, sign_type: 'RSA2' }
      q.sign = signParams(q, keys.privateKey)
      const retUnpaid = await h({ path: '/payments/alipay/return', method: 'GET', query: q })
      assert.equal(retUnpaid.status, 200)
      assert.ok(retUnpaid.body.includes('等待服务端确认付款结果'))
      assert.ok(retUnpaid.body.includes('不作为付款成功依据'))
      assert.equal(rt.ledger.getOrder({ order_id: oid }).order.status, 'created')

      // 3) 签名被篡改：标示验签失败
      const bad = await h({ path: '/payments/alipay/return', method: 'GET', query: { ...q, total_amount: '0.01' } })
      assert.ok(bad.body.includes('回跳验签未通过'))

      // 4) 管理面关单并取消订单释放库存
      const origFetch = globalThis.fetch
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ alipay_trade_close_response: { code: '10000', msg: 'Success', out_trade_no: chk.checkout.checkout_id, trade_no: 'ali_ret_1' } }),
      })
      try {
        const cls = await h({ path: `/orders/${oid}/close-payment`, method: 'POST', body: JSON.stringify({ cancel_order: true }) })
        assert.equal(cls.status, 200)
        assert.equal(cls.body.closed, true)
        assert.equal(rt.ledger.getOrder({ order_id: oid }).order.status, 'cancelled')
      } finally {
        globalThis.fetch = origFetch
      }

      // 5) 已支付订单回跳显示已确认
      const ord2 = rt.ledger.createOrder({ client_order_id: 'ret-2', item_id: 'demo-ebook', quantity: 1 })
      const chk2 = rt.ledger.createCheckout({ order_id: ord2.order.order_id, rail_id: 'alipay' })
      const ev = { event_id: 'evt-ret-2', checkout_id: chk2.checkout.checkout_id, amount: ord2.order.total, currency: 'CNY', status: 'paid', occurred_at: '2026-12-25T00:00:00Z' }
      rt.ledger.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, rt.secret) } })
      const retPaid = await h({ path: '/payments/alipay/return', method: 'GET', query: { out_trade_no: chk2.checkout.checkout_id } })
      assert.ok(retPaid.body.includes('支付已确认'))
    })
  } finally {
    delete process.env.TEST_RET_PRIV
    delete process.env.TEST_RET_PUB
  }
})

test('ACT 2.1 四域信任元数据投影与 /.well-known/act-profile.json 路由', async () => {
  await withTmp(async (dir) => {
    const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
    const m = normalizeMerchant(raw)
    const act = buildActProfile(m)
    assert.equal(act.protocol, 'ACT')
    assert.equal(act.version, '2.1')
    assert.equal(act.conformance_status, 'self_declared_projection')
    assert.ok(act.domains.ADD && act.domains.CID && act.domains.PSD && act.domains.TSD)
    assert.equal(act.domains.PSD.custody, 'non_custodial')
    assert.equal(act.domains.PSD.user_confirmation_required, true)
    assert.equal(act.domains.TSD.credit_association.subprotocol, 'TSD-CRD')
    assert.equal(act.domains.TSD.credit_association.status, 'unconfigured')

    const inv = buildEndpointInventory(m)
    assert.ok(inv.endpoints.some((e) => e.path === ACT_PROFILE_PATH))
    assert.ok(inv.endpoints.some((e) => e.path === '/dsh-agent-business-api/payments/alipay/return'))

    // 验证 well-known HTTP 路由挂出
    const merchantFile = join(dir, 'merchant.json')
    writeFileSync(merchantFile, JSON.stringify(raw, null, 2))
    const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
    const routes = new Map()
    const fakeCtx = {
      get: (name) => (name === 'webServer' ? { register: (def) => { routes.set(def.path, def.handler); return () => {} } } : undefined),
    }
    registerBackendApi(fakeCtx, rt)
    const wk = routes.get('/.well-known')
    assert.ok(wk)
    const res = new EventEmitter()
    let body = ''
    res.writeHead = (code) => { res.statusCode = code }
    res.end = (buf) => { body = String(buf) }
    await wk({ url: '/.well-known/act-profile.json', method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res)
    assert.equal(res.statusCode, 200)
    const parsed = JSON.parse(body)
    assert.equal(parsed.protocol, 'ACT')
    assert.equal(parsed.domains.TSD.credit_association.subprotocol, 'TSD-CRD')
  })
})
