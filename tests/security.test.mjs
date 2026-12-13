/**
 * 部署安全测试：私有化部署后最容易踩的四个坑。
 *
 * 1. 反向代理下管理面失守（nginx 后 socket 地址永远是 127.0.0.1）
 * 2. 卡片页脚本注入（item_id / 令牌含 </script>）
 * 3. 匿名刷单锁死库存（公开下单 + 无超时释放）
 * 4. 限流被反代聚成单桶（误伤所有买家）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authorize, clientIpOf } from '../lib/auth.js'
import { buildProductCard, renderProductCardPage } from '../lib/cards.js'
import { Ledger } from '../lib/ledger.js'
import { normalizeMerchant } from '../lib/schema.js'
import { signEvent } from '../lib/payments.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = () => normalizeMerchant(JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')))

// ---------- 1. 反向代理 ----------

test('安全：反向代理后的公网请求不能冒充店主', () => {
  // nginx 反代：socket 是 127.0.0.1，但带了转发头
  const proxied = authorize(
    { path: '/orders', method: 'GET', remote: '127.0.0.1', headers: { 'x-forwarded-for': '203.0.113.9' } },
    { apiKey: null, adminToken: null },
  )
  assert.equal(proxied.ok, false)
  assert.equal(proxied.status, 403)
  assert.equal(proxied.body.code, 'ADMIN_TOKEN_NOT_CONFIGURED')

  // 其它常见转发头同样不能当本机
  for (const h of ['x-real-ip', 'forwarded', 'cf-connecting-ip']) {
    const r = authorize({ path: '/orders', method: 'GET', remote: '::1', headers: { [h]: '1.2.3.4' } }, { apiKey: null, adminToken: null })
    assert.equal(r.ok, false, `${h} 不应被视为本机`)
  }

  // 真本机直连（无转发头）仍然免 token，否则店主自己用不了
  const local = authorize({ path: '/orders', method: 'GET', remote: '127.0.0.1', headers: {} }, { apiKey: null, adminToken: null })
  assert.equal(local.ok, true)
  assert.equal(local.scope, 'admin-local')
})

test('安全：限流分桶用真实客户端 IP，不在反代后聚成单桶', () => {
  assert.equal(clientIpOf({ 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, '127.0.0.1'), '203.0.113.9')
  assert.equal(clientIpOf({ 'x-real-ip': '203.0.113.10' }, '127.0.0.1'), '203.0.113.10')
  assert.equal(clientIpOf({}, '198.51.100.7'), '198.51.100.7')
})

// ---------- 2. 卡片页注入 ----------

test('安全：卡片页不会因商品 ID 或令牌含闭合标签而注入脚本', () => {
  const m = fixture()
  const evil = structuredClone(m.catalog[0])
  evil.item_id = 'x</script><script>alert(1)</script>'
  const card = buildProductCard(m, evil, { basePath: '/api' })
  const html = renderProductCardPage(card, {
    orderEndpoint: 'x/order',
    orderToken: 'tok</script><script>alert(2)</script>',
  })
  // 不能出现可执行的闭合标签序列
  assert.equal(html.includes('</script><script>alert'), false)
  assert.ok(html.includes('\\u003c/script\\u003e'))
})

// ---------- 3. 库存 DoS ----------

test('安全：匿名刷单不付款，超时后库存自动释放', () => {
  let clock = Date.parse('2026-12-13T10:00:00Z')
  const m = fixture()
  m.catalog = [
    {
      item_id: 'only',
      name: '唯一商品',
      type: 'physical',
      price: { amount: '10.00', currency: 'CNY' },
      availability: { source: 'fixed', stock: 3 },
      fulfillment: 'shipment',
      status: 'active',
    },
  ]
  const L = Ledger.open({ merchant: normalizeMerchant(m), dir: null, secret: 's', now: () => clock })

  for (let i = 1; i <= 3; i++) {
    assert.ok(L.createOrder({ client_order_id: `dos-${i}`, item_id: 'only', quantity: 1 }).ok)
  }
  assert.equal(L.checkInventory({ item_id: 'only' }).available, 0)
  assert.equal(L.createOrder({ client_order_id: 'real-1', item_id: 'only', quantity: 1 }).code, 'OUT_OF_STOCK')

  // 30 分钟后（默认 TTL）库存自动回来，不需要商家手动取消
  clock += 31 * 60 * 1000
  assert.equal(L.checkInventory({ item_id: 'only' }).available, 3)
  const real = L.createOrder({ client_order_id: 'real-2', item_id: 'only', quantity: 1 })
  assert.ok(real.ok)
  assert.equal(L.collections.orders.filter((o) => o.status === 'expired').length, 3)
})

test('安全：已支付订单不会被超时释放', () => {
  let clock = Date.parse('2026-12-13T10:00:00Z')
  const L = Ledger.open({ merchant: fixture(), dir: null, secret: 's', now: () => clock })
  const o = L.createOrder({ client_order_id: 'paid-1', item_id: 'demo-physical', quantity: 1 })
  const chk = L.createCheckout({ order_id: o.order.order_id })
  const ev = {
    event_id: 'evt-paid-1',
    checkout_id: chk.checkout.checkout_id,
    amount: '59.00',
    currency: 'CNY',
    status: 'paid',
    occurred_at: '2026-12-13T10:00:00Z',
  }
  assert.ok(L.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, 's') } }).ok)

  clock += 24 * 60 * 60 * 1000
  // 已支付订单继续占用库存（货已卖出），不会被当作僵尸单释放
  assert.equal(L.checkInventory({ item_id: 'demo-physical' }).available, 2)
})
