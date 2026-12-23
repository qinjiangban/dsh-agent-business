import test from 'node:test'
import assert from 'node:assert/strict'
import { autonomyConfig, canAutoIssueRefund, notifyMerchant, NOTIFY_EVENTS } from '../lib/autonomy.js'
import { validateMerchant } from '../lib/schema.js'

const base = {
  merchant: { id: 'shop-x', name: '演示店', currency: 'CNY', timezone: 'Asia/Shanghai' },
  catalog: [
    {
      item_id: 'sku-1',
      name: '示例商品',
      price: { amount: '10.00', currency: 'CNY' },
      availability: { source: 'fixed', stock: 10 },
    },
  ],
  capabilities: { tier: 'checkout_redirect' },
  payments: { rails: [{ rail_id: 'dry', kind: 'dry_run', status: 'connected' }] },
  limits: { refund_requires_approval_above: '50.00' },
  dsh: { autonomy: {} },
}

test('autonomy：默认全关（fail-closed 不变）', () => {
  const cfg = autonomyConfig(base)
  assert.equal(cfg.autoRefundMaxCents, 0)
  assert.equal(cfg.notifyWebhookUrl, null)
  assert.ok(cfg.notifyEvents.includes('refund.requested'))
  assert.equal(canAutoIssueRefund(base, { amount: '1.00', requested_by: 'agent' }).allowed, false)
})

test('autonomy：自动放行额度受商家硬限额约束（取较小值）', () => {
  const m = { ...base, dsh: { autonomy: { auto_refund_max: '200.00' } } }
  const cfg = autonomyConfig(m)
  assert.equal(cfg.requestedAutoRefundMaxCents, 20000)
  assert.equal(cfg.autoRefundMaxCents, 5000, '不能超过 refund_requires_approval_above')
  assert.equal(canAutoIssueRefund(m, { amount: '60.00', requested_by: 'agent' }).allowed, false)
  assert.equal(canAutoIssueRefund(m, { amount: '40.00', requested_by: 'agent' }).allowed, true)
})

test('autonomy：只有 Agent 发起的退款可自动出账', () => {
  const m = { ...base, dsh: { autonomy: { auto_refund_max: '10.00' } } }
  assert.equal(canAutoIssueRefund(m, { amount: '5.00', requested_by: 'agent' }).allowed, true)
  assert.equal(canAutoIssueRefund(m, { amount: '5.00', requested_by: 'human' }).allowed, false)
  assert.equal(canAutoIssueRefund(m, { amount: '5.00' }).allowed, false)
})

test('autonomy：店主通知带 HMAC 签名，且只发订阅事件', async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const m = {
    ...base,
    dsh: { autonomy: { notify_webhook_url: 'https://ops.example.com/hook', notify_events: ['refund.requested'] } },
  }
  const runtime = { merchant: m, secret: 'top-secret' }
  try {
    const ok = await notifyMerchant(runtime, { type: 'refund.requested', title: '有退款申请', body: 'x' })
    assert.equal(ok.sent, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://ops.example.com/hook')
    assert.match(calls[0].init.headers['x-dsh-signature'], /^sha256=[0-9a-f]{64}$/)

    // 未订阅的事件不发
    const skipped = await notifyMerchant(runtime, { type: 'delivery.rejected', title: '拒收' })
    assert.equal(skipped.sent, false)
    assert.equal(calls.length, 1)

    // 未配置 webhook 也不发
    const none = await notifyMerchant({ merchant: base, secret: 'x' }, { type: 'refund.requested' })
    assert.equal(none.sent, false)
  } finally {
    globalThis.fetch = original
  }
})

test('schema：dsh.autonomy 校验非法值', () => {
  const badEvent = validateMerchant({ ...base, dsh: { autonomy: { notify_events: ['unknown.event'] } } })
  assert.equal(badEvent.ok, false)
  assert.ok(badEvent.errors.some((e) => e.path === 'dsh.autonomy.notify_events'))

  const badUrl = validateMerchant({ ...base, dsh: { autonomy: { notify_webhook_url: 'ftp://x' } } })
  assert.equal(badUrl.ok, false)
  assert.ok(badUrl.errors.some((e) => e.path === 'dsh.autonomy.notify_webhook_url'))

  const badAmount = validateMerchant({ ...base, dsh: { autonomy: { auto_refund_max: 'abc' } } })
  assert.equal(badAmount.ok, false)

  const good = validateMerchant({ ...base, dsh: { autonomy: { auto_refund_max: '10.00', notify_webhook_url: 'https://ops.example.com/hook' } } })
  assert.equal(good.ok, true)

  // 额度高于硬限额只告警不报错
  const over = validateMerchant({ ...base, dsh: { autonomy: { auto_refund_max: '999.00' } } })
  assert.equal(over.ok, true)
  assert.ok(over.warnings.some((w) => w.path === 'dsh.autonomy.auto_refund_max'))

  assert.ok(NOTIFY_EVENTS.includes('stock.low'))
})
