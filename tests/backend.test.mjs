/**
 * 商家后台 HTTP API 测试：
 * - handleApi 纯函数路由（overview/catalog/orders/icon/404/refresh）；
 * - 引导模式一键开店（bootstrap → live）；
 * - registerBackendApi 的 HTTP 装配层（fake webServer + fake req/res）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRuntime } from '../lib/runtime.js'
import { createBackendHandler, refreshRuntime, registerBackendApi, API_PATH } from '../lib/backend.js'

const here = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(here, 'fixtures', 'merchant.dryrun.json')

function liveRuntime(dir) {
  const merchantFile = join(dir, 'merchant.json')
  writeFileSync(merchantFile, readFileSync(FIXTURE, 'utf8'))
  return createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') }, approval: undefined })
}

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-am-backend-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** 轻量响应对象：记录状态码与解析后的 body。 */
function mkRes() {
  const res = new EventEmitter()
  res.destroyed = false
  res.writableEnded = false
  res.writeHead = (status, headers) => {
    res.status = status
    res.headers = headers
  }
  res.end = (buf) => {
    res.writableEnded = true
    const s = buf.toString('utf8')
    try {
      res.data = JSON.parse(s)
    } catch {
      res.text = s
    }
  }
  return res
}

test('后台 API：live 模式 overview / 列表 / icon / 404', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const h = createBackendHandler(rt)

    const ov = await h({ path: '/overview', method: 'GET' })
    assert.equal(ov.status, 200)
    assert.equal(ov.body.ok, true)
    assert.equal(ov.body.mode, 'live')
    assert.equal(ov.body.identity.name, '联调演示店')
    assert.equal(ov.body.stats.orders_total, 0)
    assert.ok(ov.body.config.merchantFile.endsWith('merchant.json'))

    const cat = await h({ path: '/catalog', method: 'GET' })
    assert.equal(cat.status, 200)
    assert.ok(Array.isArray(cat.body.items))
    assert.ok(cat.body.items.some((i) => i.item_id === 'demo-ebook'))

    for (const route of ['/orders', '/checkouts', '/events', '/refunds', '/tickets', '/deliveries']) {
      const r = await h({ path: route, method: 'GET' })
      assert.equal(r.status, 200, route)
      assert.equal(r.body.ok, true, route)
      assert.ok(Array.isArray(r.body.items), route)
    }

    const icon = await h({ path: '/icon.svg', method: 'GET' })
    assert.equal(icon.status, 200)
    assert.equal(icon.contentType, 'image/svg+xml')
    assert.ok(String(icon.body).includes('<svg'))

    const nf = await h({ path: '/nope', method: 'GET' })
    assert.equal(nf.status, 404)
    assert.equal(nf.body.code, 'NOT_FOUND')

    const boot = await h({ path: '/bootstrap', method: 'POST' })
    assert.equal(boot.status, 410)
    assert.equal(boot.body.code, 'BOOTSTRAP_REMOVED')
  } finally {
    cleanup()
  }
})

test('后台 API：/bootstrap 已停用，不再写入示例档案', async () => {
  const { dir, cleanup } = tmp()
  try {
    const merchantFile = join(dir, 'merchant.json')
    const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
    assert.equal(rt.mode, 'bootstrap')

    const h = createBackendHandler(rt)
    const boot = await h({ path: '/bootstrap', method: 'POST' })
    assert.equal(boot.status, 410)
    assert.equal(boot.body.ok, false)
    assert.equal(boot.body.code, 'BOOTSTRAP_REMOVED')
    // 引导模式下接入向导仍可打开：四步全未完成，不抛错
    const setup = await h({ path: '/setup', method: 'GET' })
    assert.equal(setup.status, 200)
    assert.equal(setup.body.mode, 'bootstrap')
    assert.equal(setup.body.steps.find((s) => s.id === 'profile').done, false)
    assert.equal(setup.body.steps.find((s) => s.id === 'catalog').done, false)
    assert.equal(existsSync(merchantFile), false)
    assert.equal(rt.mode, 'bootstrap')
  } finally {
    cleanup()
  }
})

test('后台 API：订单视图联动收银台与交付；refresh 重载档案', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const L = rt.ledger
    const o = L.createOrder({ client_order_id: 'be-1', item_id: 'demo-ebook', quantity: 1 })
    assert.ok(o.ok)
    const chk = L.createCheckout({ order_id: o.order.order_id })
    assert.ok(chk.ok)

    const h = createBackendHandler(rt)
    const orders = await h({ path: '/orders', method: 'GET' })
    assert.equal(orders.body.items.length, 1)
    assert.equal(orders.body.items[0].checkout.status, 'pending')
    assert.equal(orders.body.items[0].delivery, null)

    // refresh 后（账本从磁盘重开）数据仍在
    const ref = await h({ path: '/refresh', method: 'POST' })
    assert.equal(ref.status, 200)
    assert.equal(ref.body.mode, 'live')
    const orders2 = await h({ path: '/orders', method: 'GET' })
    assert.equal(orders2.body.items.length, 1)

    // refreshRuntime 幂等可用
    const before = rt.ledger
    refreshRuntime(rt)
    assert.ok(rt.ledger)
    assert.notEqual(rt.ledger, before)
  } finally {
    cleanup()
  }
})

test('后台 API：registerBackendApi 装配 fake webServer 的 HTTP 层', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const captured = {}
    const fakeServer = {
      register(spec) {
        captured[spec.path] = spec
        return () => {}
      },
    }
    const ctx = {
      get: (name) => (name === 'webServer' ? fakeServer : undefined),
      effect: (fn) => {
        fn()
        return () => {}
      },
      logger: { warn() {} },
    }
    const dispose = registerBackendApi(ctx, rt)
    assert.equal(typeof dispose, 'function')
    const api = captured[API_PATH]
    assert.ok(api)
    assert.equal(api.kind, 'prefix')
    assert.equal(api.path, API_PATH)
    assert.ok(captured['/.well-known'], 'UTP Profile 路由未注册')

    // 通过捕获的 handler 走一遍 HTTP 请求/响应装配
    let resData = null
    let resStatus = 0
    const res = new EventEmitter()
    res.destroyed = false
    res.writableEnded = false
    res.writeHead = (status, headers) => {
      resStatus = status
      res.headers = headers
    }
    res.end = (buf) => {
      res.writableEnded = true
      resData = JSON.parse(buf.toString('utf8'))
    }
    const req = new EventEmitter()
    req.method = 'GET'
    req.url = API_PATH + '/overview'
    await api.handler(req, res)
    assert.equal(resStatus, 200)
    assert.equal(resData.mode, 'live')
    assert.equal(resData.identity.name, '联调演示店')
    assert.match(res.headers['content-type'], /application\/json/)

    // /.well-known/utp 返回规范 Profile
    let wkStatus = 0
    let wkData = null
    const wkRes = new EventEmitter()
    wkRes.destroyed = false
    wkRes.writableEnded = false
    wkRes.writeHead = (status) => { wkStatus = status }
    wkRes.end = (buf) => { wkRes.writableEnded = true; wkData = JSON.parse(buf.toString('utf8')) }
    const wkReq = new EventEmitter()
    wkReq.method = 'GET'
    wkReq.url = '/.well-known/utp'
    await captured['/.well-known'].handler(wkReq, wkRes)
    assert.equal(wkStatus, 200)
    assert.equal(wkData.$schema, 'https://ut-protocol.com/schemas/discovery/profile.json')
    assert.ok(wkData.utp.supported_mode_range.pricing_mode.length > 0)

    // /.well-known/agent-card.json 也要能出（市场注册与外部发现的前提）
    let acStatus = 0
    let acData = null
    const acRes = new EventEmitter()
    acRes.destroyed = false
    acRes.writableEnded = false
    acRes.writeHead = (status) => { acStatus = status }
    acRes.end = (buf) => { acRes.writableEnded = true; acData = JSON.parse(buf.toString('utf8')) }
    const acReq = new EventEmitter()
    acReq.method = 'GET'
    acReq.url = '/.well-known/agent-card.json'
    await captured['/.well-known'].handler(acReq, acRes)
    assert.equal(acStatus, 200)
    assert.ok(acData.name)
    assert.ok(Array.isArray(acData.skills))
  } finally {
    cleanup()
  }
})

test('后台 API：webServer 缺失时优雅降级（不抛错、返回空清理函数）', () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const ctx = { get: () => undefined, logger: { warn() {} } }
    const dispose = registerBackendApi(ctx, rt)
    assert.equal(typeof dispose, 'function')
  } finally {
    cleanup()
  }
})

test('云端入口：/healthz 与 /webhook/payments（JSON 桥接模式）', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const captured = {}
    const fakeServer = {
      register(spec) {
        captured[spec.path] = spec
        return () => {}
      },
    }
    const ctx = {
      get: (name) => (name === 'webServer' ? fakeServer : undefined),
      effect: (fn) => {
        fn()
        return () => {}
      },
      logger: { warn() {} },
    }
    registerBackendApi(ctx, rt)
    assert.ok(captured['/webhook'], 'webhook 路由未注册')
    assert.ok(captured['/healthz'], 'healthz 路由未注册')

    const hRes = mkRes()
    const hReq = new EventEmitter()
    hReq.method = 'GET'
    hReq.url = '/healthz'
    await captured['/healthz'].handler(hReq, hRes)
    assert.equal(hRes.status, 200)
    assert.equal(hRes.data.ok, true)
    assert.equal(hRes.data.mode, 'live')
    // 只回最小信息：不泄露 merchant_id / uptime（会被用来推断店铺与运行时长）
    assert.equal(hRes.data.merchant_id, undefined)
    assert.equal(hRes.data.uptime_s, undefined)

    const o = rt.ledger.createOrder({ client_order_id: 'wh-1', item_id: 'demo-ebook' })
    const c = rt.ledger.createCheckout({ order_id: o.order.order_id })
    const event = {
      event_id: 'evt-wh-1',
      checkout_id: c.checkout.checkout_id,
      amount: '199.00',
      currency: 'CNY',
      status: 'paid',
      occurred_at: new Date().toISOString(),
    }

    const wRes = mkRes()
    const wReq = new EventEmitter()
    wReq.method = 'POST'
    wReq.url = '/webhook/payments'
    wReq.headers = { 'content-type': 'application/json' }
    const p = captured['/webhook'].handler(wReq, wRes)
    wReq.emit('data', Buffer.from(JSON.stringify(event)))
    wReq.emit('end', Buffer.from(''))
    await p

    assert.equal(wRes.status, 200)
    assert.equal(wRes.data.ok, true)
    assert.equal(rt.ledger.getOrder({ order_id: o.order.order_id }).order.status, 'paid')
  } finally {
    cleanup()
  }
})

test('接入向导：/setup 四步状态 + 保存支付宝轨道后热刷新', async () => {
  const { dir, cleanup } = tmp()
  try {
    const rt = liveRuntime(dir)
    const h = createBackendHandler(rt)

    const setup = await h({ path: '/setup', method: 'GET' })
    assert.equal(setup.status, 200)
    assert.equal(setup.body.ok, true)
    assert.equal(setup.body.env.mode, 'prod')
    assert.equal(setup.body.steps.length, 4)
    assert.equal(setup.body.steps.find((s) => s.id === 'profile').done, true)
    assert.equal(setup.body.steps.find((s) => s.id === 'catalog').done, true)
    // 夹具只有 dry_run：收款步骤未完成
    assert.equal(setup.body.steps.find((s) => s.id === 'payment').done, false)
    assert.ok(setup.body.alipay_guide.console_url.startsWith('https://'))
    assert.equal(setup.body.notify_url_suggestion, 'https://shop.example.invalid/webhook/payments')

    // 配置不完整：写入 pending，不伪装成可收款
    const partial = await h({
      path: '/setup/rail',
      method: 'POST',
      body: JSON.stringify({ app_id: '2026000000000001' }),
    })
    assert.equal(partial.status, 200)
    assert.equal(partial.body.connected, false)
    assert.ok(partial.body.missing.includes('private_key_ref'))
    assert.equal(partial.body.rail.status, 'pending')

    // 补齐四项：connected，且引用自动补 env://
    const full = await h({
      path: '/setup/rail',
      method: 'POST',
      body: JSON.stringify({
        rail_id: 'alipay',
        app_id: '2026000000000001',
        private_key_ref: 'ALIPAY_TEST_PRIVATE_KEY',
        alipay_public_key_ref: 'env://ALIPAY_TEST_PUBLIC_KEY',
        notify_url: 'https://shop.example.invalid/webhook/payments',
      }),
    })
    assert.equal(full.status, 200)
    assert.equal(full.body.connected, true)
    assert.equal(full.body.rail.status, 'connected')
    assert.equal(full.body.rail.config.private_key_ref, 'env://ALIPAY_TEST_PRIVATE_KEY')
    assert.equal(full.body.rail.config.alipay_public_key_ref, 'env://ALIPAY_TEST_PUBLIC_KEY')
    assert.equal(full.body.setup.steps.find((s) => s.id === 'payment').done, true)
    // 未设置的环境变量要如实标出来
    assert.deepEqual(full.body.setup.alipay.env_checks.map((c) => c.present), [false, false])
    assert.equal(full.body.setup.alipay.missing.length, 0)

    // 落盘并热刷新：重读档案后仍能看到该轨道
    const onDisk = JSON.parse(readFileSync(join(dir, 'merchant.json'), 'utf8'))
    assert.equal(onDisk.payments.rails.find((r) => r.rail_id === 'alipay').kind, 'alipay_aipay')
    assert.equal(rt.merchant.payments.rails.find((r) => r.rail_id === 'alipay').status, 'connected')

    // 非法 JSON 不落盘
    const bad = await h({ path: '/setup/rail', method: 'POST', body: '{oops' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'BAD_BODY')
  } finally {
    cleanup()
  }
})
