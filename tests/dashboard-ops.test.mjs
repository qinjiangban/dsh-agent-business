import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRuntime } from '../lib/runtime.js'
import { createBackendHandler } from '../lib/backend.js'
import { authorize } from '../lib/auth.js'
import { signEvent } from '../lib/payments.js'

const here = dirname(fileURLToPath(import.meta.url))

function setup(dir, mutate) {
  const raw = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
  if (typeof mutate === 'function') mutate(raw)
  const merchantFile = join(dir, 'merchant.json')
  writeFileSync(merchantFile, JSON.stringify(raw, null, 2))
  const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
  const h = createBackendHandler(rt)
  return { rt, h }
}

const withTmp = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dash-ops-'))
  try {
    await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('商品编辑：改价、补货、不限量、下架与非法金额拒写', async () => {
  await withTmp(async (dir) => {
    const { rt, h } = setup(dir)

    const p1 = await h({
      path: '/catalog/items/demo-ebook',
      method: 'PATCH',
      body: JSON.stringify({ price: '39.9', stock: 12, status: 'inactive', description: '新版手册' }),
    })
    assert.equal(p1.status, 200)
    assert.equal(p1.body.ok, true)
    assert.equal(p1.body.item.price.amount, '39.90')
    assert.equal(p1.body.item.availability.source, 'fixed')
    assert.equal(p1.body.item.availability.stock, 12)
    assert.equal(p1.body.item.status, 'inactive')
    assert.equal(p1.body.item.description, '新版手册')

    const p2 = await h({
      path: '/catalog/items/demo-ebook',
      method: 'PATCH',
      body: JSON.stringify({ stock: null, status: 'active' }),
    })
    assert.equal(p2.status, 200)
    assert.equal(p2.body.item.availability.source, 'manual')
    assert.equal(p2.body.item.availability.stock, null)
    assert.equal(p2.body.item.status, 'active')

    const bad = await h({
      path: '/catalog/items/demo-ebook',
      method: 'PATCH',
      body: JSON.stringify({ price: 'not-a-price' }),
    })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'INVALID_AMOUNT')
    assert.equal(rt.merchant.catalog.find((i) => i.item_id === 'demo-ebook').price.amount, '39.90')

    const missing = await h({
      path: '/catalog/items/no-such-item',
      method: 'PATCH',
      body: JSON.stringify({ price: '10.00' }),
    })
    assert.equal(missing.status, 404)
  })
})

test('设置更新与测试通知签名（含非法 URL 拒写）', async () => {
  await withTmp(async (dir) => {
    const { h } = setup(dir)

    const bad = await h({
      path: '/settings',
      method: 'POST',
      body: JSON.stringify({ autonomy: { notify_webhook_url: 'ftp://bad.example.com' } }),
    })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.code, 'MERCHANT_INVALID')

    const ok = await h({
      path: '/settings',
      method: 'POST',
      body: JSON.stringify({
        autonomy: {
          auto_refund_max: '15.00',
          notify_webhook_url: 'https://ops.example.com/hook',
          notify_events: ['refund.requested', 'stock.low'],
        },
        mcp_enabled: true,
        public_base_url: 'https://shop.example.com/',
        stock_display: 'coarse',
        unpaid_order_ttl_minutes: 45,
      }),
    })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.settings.mcp.enabled, true)
    assert.equal(ok.body.settings.public_base_url, 'https://shop.example.com')
    assert.equal(ok.body.settings.privacy.stock_display, 'coarse')
    assert.equal(ok.body.settings.limits.unpaid_order_ttl_minutes, 45)
    assert.equal(ok.body.settings.autonomy.auto_refund_max, '15.00')

    const calls = []
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), init })
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    try {
      const ping = await h({ path: '/settings/test-notify', method: 'POST' })
      assert.equal(ping.status, 200)
      assert.equal(ping.body.sent, true)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, 'https://ops.example.com/hook')
      assert.match(calls[0].init.headers['x-dsh-signature'], /^sha256=[0-9a-f]{64}$/)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

test('B2B 对公转账入账与数字商品签发下载', async () => {
  await withTmp(async (dir) => {
    const { rt, h } = setup(dir, (raw) => {
      raw.b2b = {
        bank_transfer: {
          enabled: true,
          account_name: '测试科技有限公司',
          bank_name: '招商银行',
          account_no: '1234567890',
        },
      }
      raw.payments.rails.push({
        rail_id: 'bank',
        kind: 'bank_transfer',
        status: 'connected',
        currencies: ['CNY'],
      })
    })

    const ord = rt.ledger.createOrder({ client_order_id: 'b2b-dash-1', item_id: 'demo-ebook', quantity: 1 })
    assert.equal(ord.ok, true)
    const chk = rt.ledger.createCheckout({ order_id: ord.order.order_id, rail_id: 'bank' })
    assert.equal(chk.ok, true)

    const ov1 = await h({ path: '/overview', method: 'GET' })
    assert.equal(ov1.body.stats.bank_transfer_pending, 1)

    const confirm = await h({
      path: `/orders/${ord.order.order_id}/confirm-bank-transfer`,
      method: 'POST',
      body: JSON.stringify({ bank_ref: 'CMB20261224001', amount: ord.order.total }),
    })
    assert.equal(confirm.status, 200)
    assert.equal(confirm.body.order_status, 'paid')

    const ov2 = await h({ path: '/overview', method: 'GET' })
    assert.equal(ov2.body.stats.bank_transfer_pending, 0)

    const dlv = await h({ path: `/orders/${ord.order.order_id}/deliver-digital`, method: 'POST' })
    assert.equal(dlv.status, 200)
    assert.ok(dlv.body.token)
  })
})

test('争议列表、调解、仲裁与工单关闭', async () => {
  await withTmp(async (dir) => {
    const { rt, h } = setup(dir)

    // 建单并支付
    const ord1 = rt.ledger.createOrder({ client_order_id: 'dsp-1', item_id: 'demo-ebook', quantity: 1 })
    const chk1 = rt.ledger.createCheckout({ order_id: ord1.order.order_id })
    const ev1 = {
      event_id: 'evt-dsp-1',
      checkout_id: chk1.checkout.checkout_id,
      amount: ord1.order.total,
      currency: 'CNY',
      status: 'paid',
      occurred_at: '2026-12-24T00:00:00Z',
    }
    rt.ledger.verifyPaymentEvent({ payload: ev1, headers: { 'x-dsh-signature': signEvent(ev1, rt.secret) } })
    const d1 = rt.ledger.raiseDispute({ order_id: ord1.order.order_id, reason: '未收到资料', claim_amount: ord1.order.total })
    assert.equal(d1.ok, true)

    const ov = await h({ path: '/overview', method: 'GET' })
    assert.equal(ov.body.stats.disputes_open, 1)

    const list = await h({ path: '/disputes', method: 'GET' })
    assert.equal(list.status, 200)
    assert.equal(list.body.count, 1)
    assert.equal(list.body.items[0].bundle_id, d1.evidence_bundle.bundle_id)

    const med = await h({
      path: `/disputes/${d1.dispute.dispute_id}/mediate`,
      method: 'POST',
      body: JSON.stringify({ resolution: '重新补发链接', compensation_amount: '0.00' }),
    })
    assert.equal(med.status, 200)
    assert.equal(med.body.dispute.status, 'mediated')

    // 再发起一笔争议并仲裁（买家胜诉）
    const d2 = rt.ledger.raiseDispute({ order_id: ord1.order.order_id, reason: '重复纠纷' })
    assert.equal(d2.ok, true)
    const arb = await h({
      path: `/disputes/${d2.dispute.dispute_id}/arbitrate`,
      method: 'POST',
      body: JSON.stringify({ ruling: 'buyer', note: '核实后同意退款' }),
    })
    assert.equal(arb.status, 200)
    assert.equal(arb.body.dispute.status, 'arbitrated')
    assert.equal(arb.body.dispute.ruling, 'buyer')

    // 工单关闭
    const tk = rt.ledger.createSupportTicket({ subject: '咨询发票', order_id: ord1.order.order_id })
    assert.equal(tk.ok, true)
    const closed = await h({
      path: `/tickets/${tk.ticket.ticket_id}/close`,
      method: 'POST',
      body: JSON.stringify({ resolution: '已开具数电票' }),
    })
    assert.equal(closed.status, 200)
    assert.equal(closed.body.ticket.status, 'closed')
    assert.equal(closed.body.ticket.resolution, '已开具数电票')
  })
})

test('目录 0.5 接入：提交入驻并返回验证挑战后完成验证', async () => {
  await withTmp(async (dir) => {
    const { h } = setup(dir, (raw) => {
      raw.dsh = { ...(raw.dsh ?? {}), agent: { ...(raw.dsh?.agent ?? {}), public_base_url: 'https://shop.example.com' } }
    })

    const origFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/api/register')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            merchant_id: 'mch_demo_1',
            review_status: 'pending_verification',
            verification: {
              token: 'ver_tok_123',
              dns_name: '_agentbus.shop.example.com',
              dns_value: 'agentbus-verify=abc',
              agent_file_url: 'https://shop.example.com/.well-known/agentbus-verification.txt',
              agent_file_contents: 'agentbus-verify=abc',
              expires_at: '2026-12-31T00:00:00Z',
            },
          }),
        }
      }
      if (String(url).endsWith('/api/register/verify')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, merchant_id: 'mch_demo_1', review_status: 'approved' }),
        }
      }
      return { ok: false, status: 404, json: async () => ({ ok: false, message: 'not found' }) }
    }
    try {
      const reg = await h({
        path: '/market/list',
        method: 'POST',
        body: JSON.stringify({ market_url: 'https://dir.example.com' }),
      })
      assert.equal(reg.status, 200)
      assert.equal(reg.body.status.pending_verification, true)
      assert.equal(reg.body.status.listed, false)

      const ver = await h({
        path: '/market/verify',
        method: 'POST',
        body: JSON.stringify({}),
      })
      assert.equal(ver.status, 200)
      assert.equal(ver.body.status.listed, true)
      assert.equal(ver.body.status.review_status, 'approved')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

test('鉴权回归：反向代理下新增管理端点一律拒绝无 token 访问', () => {
  const cfg = { apiKey: 'k', adminToken: null, requireReadAuth: false }
  const headers = { 'x-forwarded-for': '203.0.113.10' }
  const cases = [
    ['PATCH', '/catalog/items/demo-ebook'],
    ['POST', '/catalog/items/demo-ebook'],
    ['POST', '/settings'],
    ['POST', '/settings/test-notify'],
    ['GET', '/disputes'],
    ['POST', '/disputes/dsp_1/mediate'],
    ['POST', '/disputes/dsp_1/arbitrate'],
    ['POST', '/tickets/tk_1/close'],
    ['GET', '/market'],
    ['POST', '/market/list'],
    ['POST', '/market/verify'],
    ['POST', '/market/sync'],
    ['POST', '/market/unlist'],
    ['POST', '/orders/ord_1/confirm-bank-transfer'],
    ['GET', '/quotes'],
    ['POST', '/quotes/q_1/counter'],
    ['POST', '/quotes/q_1/bind'],
    ['POST', '/setup/create'],
    ['POST', '/setup/alipay-test'],
    ['GET', '/export/orders.csv'],
    ['GET', '/export/refunds.csv'],
    ['GET', '/export/audit.csv'],
    ['POST', '/orders/ord_1/sync-payment'],
    ['POST', '/orders/ord_1/close-payment'],
    ['POST', '/refunds/rf_1/sync-refund'],
    ['POST', '/catalog/upload-image'],
    ['POST', '/orders/ord_1/deliver-digital'],
  ]
  for (const [method, path] of cases) {
    const res = authorize({ path, method, headers, remote: '127.0.0.1' }, cfg)
    assert.equal(res.ok, false, `${method} ${path} 不得绕过管理面鉴权`)
    assert.equal(res.status, 403, `${method} ${path} 应返回 403`)
  }
})

test('引导态快速开店 POST /setup/create 热切换至 live 并支持独立管理页', async () => {
  await withTmp(async (dir) => {
    const merchantFile = join(dir, 'merchant.json')
    const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
    assert.equal(rt.mode, 'bootstrap')
    const h = createBackendHandler(rt)

    const res = await h({
      path: '/setup/create',
      method: 'POST',
      body: JSON.stringify({
        shop_name: '山野咖啡馆',
        description: '精品手冲豆',
        items: [{ name: '耶加雪菲 200g', price: '98.00', stock: 10, kind: 'physical' }],
      }),
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.mode, 'live')
    assert.equal(rt.mode, 'live')
    assert.equal(rt.merchant.catalog.length, 1)

    const { renderStandaloneAdminHtml } = await import('../deploy/admin-page.mjs')
    const html = renderStandaloneAdminHtml()
    assert.ok(html.includes('DSH 商家后台'))
    assert.ok(html.includes('sessionStorage'))
  })
})

test('商品主图 image_url、议价 counter/bind、买家订单进度页与自助退款申请', async () => {
  await withTmp(async (dir) => {
    const { rt, h } = setup(dir)

    // 主图透传到目录与商品卡 HTML
    const patch = await h({
      path: '/catalog/items/demo-ebook',
      method: 'PATCH',
      body: JSON.stringify({ image_url: 'https://cdn.example.com/ebook.jpg' }),
    })
    assert.equal(patch.status, 200)
    assert.equal(patch.body.item.image_url, 'https://cdn.example.com/ebook.jpg')
    const cardHtml = await h({ path: '/cards/demo-ebook.html', method: 'GET' })
    assert.equal(cardHtml.status, 200)
    assert.ok(cardHtml.body.includes('https://cdn.example.com/ebook.jpg'))

    // 议价列表 / 还价 / 锁定条款
    const q = rt.ledger.requestQuote({ client_quote_id: 'q-dash-1', item_id: 'demo-ebook', quantity: 2, target_price: '20.00' })
    assert.equal(q.ok, true)
    const ovQ = await h({ path: '/overview', method: 'GET' })
    assert.equal(ovQ.body.stats.quotes_open, 1)
    const qList = await h({ path: '/quotes', method: 'GET' })
    assert.equal(qList.body.count, 1)
    const qCounter = await h({
      path: `/quotes/${q.quote.quote_id}/counter`,
      method: 'POST',
      body: JSON.stringify({ price: '25.00', side: 'seller', note: '两件优惠' }),
    })
    assert.equal(qCounter.status, 200)
    assert.equal(qCounter.body.ok, true)
    assert.equal(qCounter.body.round.price, '25.00')
    assert.equal(qCounter.body.round.side, 'seller')
    const qBind = await h({ path: `/quotes/${q.quote.quote_id}/bind`, method: 'POST', body: '{}' })
    assert.equal(qBind.status, 200)
    assert.equal(qBind.body.quote.status, 'bound')

    // 买家下单进度页 + 自助退款申请（绝不自动出账）
    const ord = rt.ledger.createOrder({ client_order_id: 'buyer-self-1', item_id: 'demo-ebook', quantity: 1 })
    const chk = rt.ledger.createCheckout({ order_id: ord.order.order_id })
    const ev = {
      event_id: 'evt-bs-1',
      checkout_id: chk.checkout.checkout_id,
      amount: ord.order.total,
      currency: 'CNY',
      status: 'paid',
      occurred_at: '2026-12-24T00:00:00Z',
    }
    rt.ledger.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, rt.secret) } })

    const { signOrderStatusToken } = await import('../lib/cards.js')
    const token = signOrderStatusToken(rt.secret, ord.order.order_id)
    const page = await h({ path: `/cards/orders/${ord.order.order_id}.html`, method: 'GET', query: { token } })
    assert.equal(page.status, 200)
    assert.ok(page.body.includes(ord.order.order_id))

    const rf = await h({
      path: `/cards/orders/${ord.order.order_id}/refund`,
      method: 'POST',
      body: JSON.stringify({ token, reason: '拍错了' }),
    })
    assert.equal(rf.status, 200)
    assert.equal(rf.body.refund.status, 'requested')
    assert.equal(rt.ledger.getOrder({ order_id: ord.order.order_id }).order.status, 'paid')
  })
})
