/**
 * 营业流程演示：用 dry_run 夹具跑一遍完整商家链路并打印每步结果。
 * 用法：node scripts/demo-flow.mjs
 *
 * 流程：报价 → 建单 → 收银台 → 伪造验签失败(应拒绝) → 签名支付事件入账
 *      → 幂等重放(应去重) → 数字交付 → 下载核销(限次) → 已交付退款(应拒绝)
 *      → 第二单退款申请 → 人工出账 → 审计
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ledger } from '../lib/ledger.js'
import { normalizeMerchant } from '../lib/schema.js'
import { signEvent } from '../lib/payments.js'

const here = dirname(fileURLToPath(import.meta.url))
const secret = 'demo-secret'
const merchant = normalizeMerchant(JSON.parse(readFileSync(join(here, '..', 'tests', 'fixtures', 'merchant.dryrun.json'), 'utf8')))
const L = Ledger.open({ merchant, dir: null, secret })

const step = (n, title) => console.log(`\n=== ${n}. ${title} ===`)
const line = (k, v) => console.log(`   ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
const ok = r => r.ok ? '✓' : `✗ [${r.code}] ${r.message}`

// 1. 搜索与报价
step(1, '搜索商品 + 报价')
const cat = L.searchCatalog({ query: '电子书' })
line('search_catalog', ok(cat) + ` ${cat.count} 件`)
const quote = L.calculateQuote({ item_id: 'demo-ebook', quantity: 2, discount_pct: 5 })
line('calculate_quote(2件,95折)', ok(quote))
if (quote.ok) line('报价明细', `小计 ${quote.quote.subtotal} - 折扣 ${quote.quote.discount} = 应付 ${quote.quote.total} ${quote.quote.currency}`)

// 2. 超限演示
step(2, '安全边界：折扣超限被拒')
const over = L.calculateQuote({ item_id: 'demo-ebook', quantity: 1, discount_pct: 50 })
line('calculate_quote(5折)', ok(over))

// 3. 建单（幂等）
step(3, '创建订单 + 幂等重放')
const o1 = L.createOrder({ client_order_id: 'demo-cli-1', item_id: 'demo-ebook', quantity: 1, quote_ref: quote.quote?.quote_id, buyer: { user_id: 'u-1001' } })
line('create_order', ok(o1) + (o1.ok ? ` → ${o1.order.order_id} 应付 ${o1.order.total} ${o1.order.currency}` : ''))
const o1b = L.createOrder({ client_order_id: 'demo-cli-1', item_id: 'demo-ebook', quantity: 1 })
line('重复 create_order', ok(o1b) + (o1b.ok ? ` → duplicate=true，返回原订单 ${o1b.order.order_id}` : ''))

// 4. 收银台
step(4, '创建收银台（dry_run 支付链接）')
const chk = L.createCheckout({ order_id: o1.order.order_id })
line('create_checkout', ok(chk) + (chk.ok ? ` → ${chk.checkout.checkout_id}` : ''))
if (chk.ok) line('支付链接(占位)', chk.checkout.payload.kind_payload.payment_link)

// 5. 伪造事件被拒
step(5, '安全边界：未签名支付事件被拒')
const event = { event_id: 'demo-evt-1', checkout_id: chk.checkout.checkout_id, amount: '199.00', currency: 'CNY', status: 'paid', occurred_at: new Date().toISOString() }
const badSig = L.verifyPaymentEvent({ payload: event, headers: {} })
line('verify_payment_event(无签名)', ok(badSig))

// 6. 正确签名入账
step(6, '签名支付事件入账')
const paid = L.verifyPaymentEvent({ payload: event, headers: { 'x-dsh-signature': signEvent(event, secret) } })
line('verify_payment_event(带签名)', ok(paid) + (paid.ok ? ` → 订单状态 ${paid.order_status}` : ''))
const replay = L.verifyPaymentEvent({ payload: event, headers: { 'x-dsh-signature': signEvent(event, secret) } })
line('重复注入同一事件', ok(replay) + (replay.ok ? ` → duplicate=true（只记一次账）` : ''))

// 7. 交付
step(7, '数字交付：签发下载令牌')
const dlv = L.deliverDigitalGood({ order_id: o1.order.order_id })
line('deliver_digital_good', ok(dlv) + (dlv.ok ? ` → 令牌 ${dlv.token.slice(0, 40)}…` : ''))
line('下载地址', dlv.ok ? dlv.download_url : '-')

// 8. 核销（限次）
step(8, '下载核销：3 次用完即拒')
for (const n of [1, 2, 3, 4]) {
  const r = L.redeemDownloadToken({ token: dlv.token })
  line(`第 ${n} 次 redeem`, ok(r) + (r.ok ? ` → 已用 ${r.redemptions}/${r.max_redemptions}` : ''))
}

// 9. 已交付退款被拒
step(9, '安全边界：已交付订单退款被拒')
const denied = L.requestRefund({ order_id: o1.order.order_id, client_refund_id: 'demo-rf-1', amount: '199.00' })
line('request_refund(已交付)', ok(denied))

// 10. 第二单：退款申请 + 人工出账
step(10, '未交付订单：退款申请 → 人工审批出账')
const o2 = L.createOrder({ client_order_id: 'demo-cli-2', item_id: 'demo-ebook', quantity: 1 })
const chk2 = L.createCheckout({ order_id: o2.order.order_id })
const evt2 = { event_id: 'demo-evt-2', checkout_id: chk2.checkout.checkout_id, amount: '199.00', currency: 'CNY', status: 'paid', occurred_at: new Date().toISOString() }
L.verifyPaymentEvent({ payload: evt2, headers: { 'x-dsh-signature': signEvent(evt2, secret) } })
const req = L.requestRefund({ order_id: o2.order.order_id, client_refund_id: 'demo-rf-2', amount: '199.00', reason: '买错了' })
line('request_refund(全额)', ok(req) + (req.ok ? ` → ${req.refund.refund_id}，需人工审批：${req.refund.approval_required}` : ''))
if (req.ok) {
  const issue = L.issueRefund({ refund_id: req.refund.refund_id, actor: '店主-人工审批' })
  line('issue_refund(审批后出账)', ok(issue) + (issue.ok ? ` → 订单状态 ${issue.order_status}` : ''))
}

// 11. 审计
step(11, 'merchant_audit 收尾盘点')
const audit = L.audit()
line('身份', `${audit.report.merchant.name}（${audit.report.merchant.merchant_id}，档位 ${audit.report.merchant.tier}）`)
line('账本统计', JSON.stringify(audit.report.stats))
line('限额', JSON.stringify(audit.report.limits))

console.log('\n全流程演示结束。同一套工具在 dsh 会话里由 Agent 按自然语言调用，账本数据在营业模式会落盘到数据目录。')
