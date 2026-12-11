import test from 'node:test'
import assert from 'node:assert/strict'
import { authorize, authConfigOf } from '../lib/auth.js'
import { checkRate, resetRateLimit } from '../lib/ratelimit.js'

const cfg = { apiKey: 'k1', adminToken: 'a1' }

test('鉴权：公开面放行（well-known / healthz / 商品卡 / 店铺页）', () => {
  for (const p of ['/.well-known/utp', '/.well-known/agent-card.json', '/healthz', '/cards/catalog.json', '/cards/demo-ebook.html', '/storefront']) {
    const r = authorize({ path: p, method: 'GET' }, cfg)
    assert.equal(r.ok, true, p)
  }
})

test('鉴权：写接口无 key → 401', () => {
  const r = authorize({ path: '/cards/demo-ebook/order', method: 'POST', remote: '1.2.3.4' }, cfg)
  assert.equal(r.ok, false)
  assert.equal(r.status, 401)
  assert.equal(r.body.code, 'API_KEY_REQUIRED')
})

test('鉴权：写接口未配置 key → 503 fail-closed', () => {
  const r = authorize({ path: '/cards/demo-ebook/order', method: 'POST' }, { apiKey: null })
  assert.equal(r.ok, false)
  assert.equal(r.status, 503)
  assert.equal(r.body.code, 'WRITE_AUTH_NOT_CONFIGURED')
})

test('鉴权：正确/错误 API key', () => {
  const ok = authorize({ path: '/cards/x/order', method: 'POST', headers: { authorization: 'Bearer k1' } }, cfg)
  assert.equal(ok.ok, true)
  assert.equal(ok.scope, 'write')

  const bad = authorize({ path: '/cards/x/order', method: 'POST', headers: { authorization: 'Bearer nope' } }, cfg)
  assert.equal(bad.ok, false)
  assert.equal(bad.status, 401)
  assert.equal(bad.body.code, 'API_KEY_INVALID')
})

test('鉴权：管理面本机免 token，公网必须 admin token', () => {
  const local = authorize({ path: '/orders', method: 'GET', remote: '127.0.0.1' }, cfg)
  assert.equal(local.ok, true)
  assert.equal(local.scope, 'admin-local')

  const remote = authorize({ path: '/orders', method: 'GET', remote: '8.8.8.8' }, cfg)
  assert.equal(remote.ok, false)
  assert.equal(remote.body.code, 'ADMIN_TOKEN_REQUIRED')

  const ok = authorize({ path: '/orders', method: 'GET', remote: '8.8.8.8', headers: { authorization: 'Bearer a1' } }, cfg)
  assert.equal(ok.ok, true)
  assert.equal(ok.scope, 'admin')
})

test('鉴权：管理面未配置 token 且非本机 → 403', () => {
  const r = authorize({ path: '/overview', method: 'GET', remote: '8.8.8.8' }, { apiKey: 'k', adminToken: null })
  assert.equal(r.ok, false)
  assert.equal(r.status, 403)
  assert.equal(r.body.code, 'ADMIN_TOKEN_NOT_CONFIGURED')
})

test('鉴权：authConfigOf 只认 env:// 引用，明文忽略', () => {
  delete process.env.DSH_MERCHANT_API_KEY
  const inline = authConfigOf({ dsh: { auth: { api_key_ref: 'plain-text-key' } } })
  assert.equal(inline.apiKey, null)

  process.env.DSH_MERCHANT_API_KEY = 'env-key'
  const c = authConfigOf({ dsh: { auth: { api_key_ref: 'env://DSH_MERCHANT_API_KEY' } } })
  assert.equal(c.apiKey, 'env-key')
  delete process.env.DSH_MERCHANT_API_KEY
})

test('限流：超过窗口上限返回 retryAfter', () => {
  resetRateLimit()
  let last
  for (let i = 0; i < 21; i++) last = checkRate('write', '1.1.1.1')
  assert.equal(last.ok, false)
  assert.ok(last.retryAfter > 0)

  resetRateLimit()
  const first = checkRate('write', '2.2.2.2')
  assert.equal(first.ok, true)
})
