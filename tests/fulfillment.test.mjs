import test from 'node:test'
import assert from 'node:assert/strict'
import { mintDownloadToken, verifyDownloadToken, buildDownloadUrl } from '../lib/fulfillment.js'

const secret = 'test-secret'

test('令牌：签发后立即校验通过', () => {
  const { token, payload } = mintDownloadToken({ order_id: 'ord-1', item_id: 'it-1', secret, ttlSeconds: 3600 })
  const r = verifyDownloadToken(token, secret)
  assert.ok(r.ok)
  assert.equal(r.payload.o, 'ord-1')
  assert.equal(r.payload.i, 'it-1')
  assert.ok(payload.exp > Math.floor(Date.now() / 1000))
})

test('令牌：篡改签名拒绝', () => {
  const { token } = mintDownloadToken({ order_id: 'ord-1', item_id: 'it-1', secret })
  const [body, sig] = token.split('.')
  const forged = `${body}.${'0'.repeat(sig.length)}`
  assert.equal(verifyDownloadToken(forged, secret).ok, false)
})

test('令牌：过期拒绝', () => {
  const { token } = mintDownloadToken({ order_id: 'ord-1', item_id: 'it-1', secret, ttlSeconds: -1 })
  const r = verifyDownloadToken(token, secret)
  assert.equal(r.ok, false)
  assert.equal(r.expired, true)
})

test('令牌：格式错误拒绝', () => {
  assert.equal(verifyDownloadToken('no-dot', secret).ok, false)
  assert.equal(verifyDownloadToken('a.b', secret).ok, false)
})

test('下载 URL：未配置端点时返回失败', () => {
  assert.equal(buildDownloadUrl({}, 'token').ok, false)
})

test('下载 URL：按 service_endpoint 拼接', () => {
  const merchant = { dsh: { agent: { service_endpoint: 'https://api.example.com/' } } }
  const r = buildDownloadUrl(merchant, 'tok')
  assert.ok(r.ok)
  // 指向插件自己的门禁端点（之前拼的 /deliver/download 从未注册，买家点了 404）
  assert.equal(r.url, 'https://api.example.com/dsh-agent-business-api/download?token=tok')
})
