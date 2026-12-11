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
    assert.equal(boot.status, 409)
    assert.equal(boot.body.code, 'ALREADY_LIVE')
  } finally {
    cleanup()
  }
})

test('后台 API：bootstrap 引导模式一键开店 → live', async () => {
  const { dir, cleanup } = tmp()
  try {
    const merchantFile = join(dir, 'merchant.json')
    const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
    assert.equal(rt.mode, 'bootstrap')

    const h = createBackendHandler(rt)
    const boot = await h({ path: '/bootstrap', method: 'POST' })
    assert.equal(boot.status, 200)
    assert.equal(boot.body.ok, true)
    assert.equal(rt.mode, 'live')
    assert.ok(existsSync(merchantFile))

    const ov = await h({ path: '/overview', method: 'GET' })
    assert.equal(ov.body.mode, 'live')
    assert.equal(ov.body.identity.merchant_id, 'starlight-courses')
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
    let captured = null
    const fakeServer = {
      register(spec) {
        captured = spec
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
    assert.ok(captured)
    assert.equal(captured.kind, 'prefix')
    assert.equal(captured.path, API_PATH)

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
    await captured.handler(req, res)
    assert.equal(resStatus, 200)
    assert.equal(resData.mode, 'live')
    assert.equal(resData.identity.name, '联调演示店')
    assert.match(res.headers['content-type'], /application\/json/)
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
