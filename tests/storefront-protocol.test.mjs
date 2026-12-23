import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRuntime } from '../lib/runtime.js'
import { registerBackendApi } from '../lib/backend.js'
import { createMcpHandler, createUtpRestHandler, MCP_PATH, UTP_REST_PREFIX } from '../lib/storefront-protocol.js'

const here = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(here, 'fixtures', 'merchant.dryrun.json')

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-proto-'))
  const merchantFile = join(dir, 'merchant.json')
  writeFileSync(merchantFile, readFileSync(FIXTURE, 'utf8'))
  const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
  return { dir, rt, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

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
    const s = buf ? buf.toString('utf8') : ''
    try { res.data = JSON.parse(s) } catch { res.text = s }
  }
  return res
}

test('storefront MCP：initialize / ping / GET 405 / tools/list 不暴露管理动作', async () => {
  const { rt, cleanup } = setup()
  const mcp = createMcpHandler(rt)
  try {
    const get = await mcp({ method: 'GET' })
    assert.equal(get.status, 405)

    const init = await mcp({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    })
    assert.equal(init.status, 200)
    assert.equal(init.body.result.serverInfo.name, 'dsh-agent-business-storefront')

    const note = await mcp({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(note.status, 202)
    assert.equal(note.empty, true)

    const listed = await mcp({
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    const names = listed.body.result.tools.map((t) => t.name)
    assert.ok(names.includes('search_catalog'))
    assert.ok(names.includes('create_order'))
    // 绝不暴露资金出账与管理员仲裁动作
    assert.equal(names.includes('issue_refund'), false)
    assert.equal(names.includes('confirm_bank_transfer'), false)
    assert.equal(names.includes('arbitrate_dispute'), false)
  } finally {
    cleanup()
  }
})

test('storefront MCP & UTP REST：读公开、写 fail-closed 要求 DSH_MERCHANT_API_KEY', async () => {
  const { rt, cleanup } = setup()
  const origKey = process.env.DSH_MERCHANT_API_KEY
  delete process.env.DSH_MERCHANT_API_KEY
  const mcp = createMcpHandler(rt)
  const utp = createUtpRestHandler(rt)
  try {
    // 读接口公开可用
    const search = await utp({ path: '/source/search', method: 'GET', query: { query: '演示' } })
    assert.equal(search.status, 200)
    assert.equal(search.body.ok, true)
    assert.ok(search.body.count >= 1)

    // 索引列出真实开放的路由
    const idx = await utp({ path: '/', method: 'GET' })
    assert.equal(idx.status, 200)
    assert.ok(idx.body.routes.some((r) => r.path === '/utp/purchase/create'))

    // 未配置 DSH_MERCHANT_API_KEY 时，写操作一律 fail-closed（503）
    const deniedNoKey = await utp({
      path: '/purchase/create',
      method: 'POST',
      body: JSON.stringify({ client_order_id: 'u1', item_id: 'demo-ebook', quantity: 1 }),
    })
    assert.equal(deniedNoKey.status, 503)
    assert.equal(deniedNoKey.body.code, 'WRITE_AUTH_NOT_CONFIGURED')

    const mcpNoKey = await mcp({
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'create_order', arguments: { client_order_id: 'm1', item_id: 'demo-ebook' } },
      }),
    })
    assert.equal(mcpNoKey.body.result.isError, true)
    assert.equal(mcpNoKey.body.result.structuredContent.code, 'WRITE_AUTH_NOT_CONFIGURED')

    // 配上 API Key 后：错 key → 401，对 key → 200 创建订单成功（且幂等）
    process.env.DSH_MERCHANT_API_KEY = 'secret-write-key'
    const badKey = await utp({
      path: '/purchase/create',
      method: 'POST',
      headers: { authorization: 'Bearer wrong' },
      body: JSON.stringify({ client_order_id: 'u1', item_id: 'demo-ebook', quantity: 1 }),
    })
    assert.equal(badKey.status, 401)
    assert.equal(badKey.body.code, 'WRITE_KEY_INVALID')

    const created = await utp({
      path: '/purchase/create',
      method: 'POST',
      headers: { authorization: 'Bearer secret-write-key', 'x-agent-id': '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT' },
      body: JSON.stringify({ client_order_id: 'u1', item_id: 'demo-ebook', quantity: 1 }),
    })
    assert.equal(created.status, 200)
    assert.equal(created.body.ok, true)
    assert.equal(created.body.order.channel, 'agent')
    assert.equal(created.body.order.buyer.national_agent_id, '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT')

    // 通过 UTP 查询订单
    const queried = await utp({
      path: '/purchase/query',
      method: 'GET',
      query: { order_id: created.body.order.order_id },
    })
    assert.equal(queried.status, 200)
    assert.equal(queried.body.order.order_id, created.body.order.order_id)

    // 通过 MCP 创建收银台
    const chk = await mcp({
      method: 'POST',
      headers: { authorization: 'Bearer secret-write-key' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'create_checkout', arguments: { order_id: created.body.order.order_id } },
      }),
    })
    assert.equal(chk.body.result.isError, false)
    assert.ok(chk.body.result.structuredContent.checkout.checkout_id)
  } finally {
    if (origKey === undefined) delete process.env.DSH_MERCHANT_API_KEY
    else process.env.DSH_MERCHANT_API_KEY = origKey
    cleanup()
  }
})

test('registerBackendApi：挂载 /mcp 与 /utp 前缀路由', async () => {
  const { rt, cleanup } = setup()
  const captured = {}
  const fakeServer = { register(spec) { captured[spec.path] = spec; return () => {} } }
  const ctx = {
    get: (name) => (name === 'webServer' ? fakeServer : undefined),
    effect: (fn) => { fn(); return () => {} },
    logger: { warn() {} },
  }
  try {
    registerBackendApi(ctx, rt)
    assert.ok(captured[MCP_PATH], '/mcp 未注册')
    assert.ok(captured[UTP_REST_PREFIX], '/utp 未注册')

    const uRes = mkRes()
    const uReq = new EventEmitter()
    uReq.method = 'GET'
    uReq.url = '/utp'
    uReq.headers = {}
    await captured[UTP_REST_PREFIX].handler(uReq, uRes)
    assert.equal(uRes.status, 200)
    assert.equal(uRes.data.ok, true)

    const mRes = mkRes()
    const mReq = new EventEmitter()
    mReq.method = 'POST'
    mReq.url = '/mcp'
    mReq.headers = { 'content-type': 'application/json' }
    const p = captured[MCP_PATH].handler(mReq, mRes)
    mReq.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })))
    mReq.emit('end', Buffer.from(''))
    await p
    assert.equal(mRes.status, 200)
    assert.equal(mRes.data.id, 1)
  } finally {
    cleanup()
  }
})
