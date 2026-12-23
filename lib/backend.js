/**
 * 商家后台 HTTP API：插件自带管理面板（右侧栏 tab）的数据源与本地调试接口。
 *
 * 设计要点：
 * - 只读为主：overview / catalog / orders / checkouts / events / refunds / tickets / deliveries；
 * - 仅一个写动作，且只作用于商家自己的档案：POST /refresh（重读 merchant.json）；
 *   POST /bootstrap 已停用（不再写入示例档案），避免演示数据进入真实营业；
 * - 与 dsh-pet 相同的宿主接入方式：ctx.webServer.register({ kind: 'prefix', path, handler })；
 * - 面板与 API 同源（应用自身 web 服务），面向本机商家，不做鉴权；请勿把 webServer 端口暴露到公网。
 * @module dsh-agent-business/lib/backend
 */

import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  buildProductCard,
  renderProductCardPage,
  renderStorefrontHtml,
  signCardToken,
  verifyCardToken,
  signOrderStatusToken,
  verifyOrderStatusToken,
  ORDER_REQUEST_GUIDE,
} from './cards.js'
import { buildUtpProfile, buildAgentCard, REST_API_PATH } from './a2a.js'
import { buildAcs, AGENT_DESCRIPTION_PATH, ACS_PATH } from './gbz185.js'
import { trackAgentDescription } from './description-history.js'
import { readEvidenceBundle, verifyEvidenceBundle } from './evidence-bundle.js'
import { verifyNotify as verifyAlipayNotify, notifyToEvent, configOf as alipayConfigOf, resolveSecretRef } from './alipay.js'
import { signEvent } from './payments.js'
import { verifyDownloadToken } from './fulfillment.js'
import { DOWNLOAD_PATH } from './constants.js'
import { readAudit } from './audit-log.js'
import { authorize, authFailure, authConfigOf, clientIpOf } from './auth.js'
import { checkRate } from './ratelimit.js'
import { decryptPII, maskPII } from './pii.js'
import { notifyMerchant } from './autonomy.js'
import { createMcpHandler, createUtpRestHandler, MCP_PATH, UTP_REST_PREFIX } from './storefront-protocol.js'

/** API 挂载前缀；单一来源在 a2a.js（Profile 的 services 要声明同一个值）。 */
export const API_PATH = REST_API_PATH

const here = dirname(fileURLToPath(import.meta.url))
const ICON_FILE = join(here, '..', 'icon.svg')

const LIST_LIMIT = 50
const BODY_LIMIT = 1024 * 1024

/** 店主通知去重键（按小时），避免后台轮询反复推送同一件事。 */
const notifiedKeys = new Set()

/** 最新在前的截断列表。 */
const rows = (list) => [...list].reverse().slice(0, LIST_LIMIT)

const json = (status, body) => ({ status, contentType: 'application/json', body })
const html = (status, body) => ({ status, contentType: 'text/html', body })

/** 买家 IP 的不可逆指纹（只用于风控计数，不落原始 IP）。 */
function ipHashOf(secret, ip) {
  return createHash('sha256').update(`${ip}:${secret}`).digest('hex').slice(0, 16)
}

/** 同一来源对同一商品最多允许几笔未支付订单。 */
const MAX_OPEN_ORDERS_PER_ITEM = 3

/** 购物卡下单：创建订单 + 收银台（复用账本，走商家已配置的支付轨道）。 */
function cardOrder(runtime, itemId, rawBody, clientIp = null, headers = {}) {
  const L = runtime.ledger
  if (!L) return json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂不营业' })
  const item = L.merchant.catalog.find((i) => i.item_id === itemId)
  if (!item) return json(404, { ok: false, code: 'UNKNOWN_ITEM', message: `商品不存在：${itemId}` })
  let body = {}
  if (rawBody) {
    try {
      body = JSON.parse(rawBody)
    } catch {
      return json(400, { ok: false, code: 'BAD_BODY', message: '请求体必须是 JSON' })
    }
  }
  // 卡令牌：证明请求来自本店签发的卡页（绑定商品 + 短期有效）。
  // 请求体 card_token 字段或 X-Card-Token 头二选一（对外 ACS 里声明的是头形式）。
  const headerToken = typeof headers?.['x-card-token'] === 'string' ? headers['x-card-token'].trim() : ''
  const bodyToken = typeof body?.card_token === 'string' ? body.card_token.trim() : ''
  const cardToken = bodyToken || headerToken
  if (!verifyCardToken(runtime.secret, itemId, cardToken).ok) {
    return json(403, {
      ok: false,
      code: 'CARD_TOKEN_INVALID',
      message: '下单凭证已失效，请刷新商品卡后重试',
    })
  }
  const quantity = Number.isInteger(body?.quantity) ? body.quantity : 1
  // 同一来源对同一商品挂太多未支付订单，等于刷单占库存。
  // 按 IP 指纹限 3 笔，超了要求先付款或等超时释放。
  const ipHash = clientIp ? ipHashOf(runtime.secret, clientIp) : null
  if (ipHash) {
    const open = L.collections.orders.filter(
      (o) =>
        o.item_id === itemId &&
        o.buyer?.ip_hash === ipHash &&
        (o.status === 'created' || o.status === 'draft') &&
        !L.isExpiredUnpaid(o),
    ).length
    if (open >= MAX_OPEN_ORDERS_PER_ITEM) {
      return json(429, {
        ok: false,
        code: 'TOO_MANY_OPEN_ORDERS',
        message: `该商品已有 ${open} 笔未支付订单，请先完成支付或等待超时释放后再下`,
        details: { open_orders: open, limit: MAX_OPEN_ORDERS_PER_ITEM },
      })
    }
  }
  const clientOrderId =
    typeof body?.client_order_id === 'string' && body.client_order_id.trim() !== ''
      ? body.client_order_id.trim()
      : `card_${randomBytes(8).toString('hex')}`
  // 对方身份（GB/Z 185.3）：请求头带身份码就记进订单与审计；不带不强制（除非商家开了 require_agent_identity）
  const agentId = typeof headers['x-agent-id'] === 'string' ? headers['x-agent-id'].trim() : ''
  const agentbusId = typeof headers['x-agentbus-id'] === 'string' ? headers['x-agentbus-id'].trim() : ''
  const buyer = {
    contact: typeof body?.contact === 'string' && body.contact.trim() !== '' ? body.contact.trim() : null,
    via: 'product_card',
    // 只存 IP 指纹，不存原始 IP：够做风控计数，不算收集个人信息
    ...(ipHash ? { ip_hash: ipHash } : {}),
    ...(agentId ? { national_agent_id: agentId } : {}),
    ...(agentbusId ? { agentbus_id: agentbusId } : {}),
    ...(typeof headers['x-agent-credential'] === 'string' && headers['x-agent-credential'] !== ''
      ? { agent_credential_present: true }
      : {}),
  }
  const res = L.createOrder({
    client_order_id: clientOrderId,
    item_id: itemId,
    quantity,
    variant_id: body?.variant_id ?? undefined,
    buyer,
    channel: 'human',
  })
  if (!res.ok) return json(400, res)
  // 买家拿到订单后要能自查状态（付完钱问"我的单怎么样了"），
  // 给一个只对本单生效的只读令牌，避免把管理面暴露出去。
  const orderStatus = {
    url: `${API_PATH}/cards/orders/${encodeURIComponent(res.order.order_id)}`,
    token: signOrderStatusToken(runtime.secret, res.order.order_id),
    note: 'GET 该地址并带上 token 查询订单与履约状态；只对本单生效，7 天有效',
  }
  if (res.duplicate) {
    const existing = L.collections.checkouts.find((c) => c.order_id === res.order.order_id) ?? null
    return json(200, { ok: true, duplicate: true, order: res.order, checkout: existing, order_status: orderStatus })
  }
  const chk = L.createCheckout({ order_id: res.order.order_id })
  if (!chk.ok) return json(400, chk)
  return json(200, { ok: true, duplicate: false, order: res.order, checkout: chk.checkout, order_status: orderStatus })
}

/**
 * 热刷新：重读 merchant.json 并按新档案重建账本（不重启插件）。
 * 实现在 runtime（appendCatalogItem 也要用），这里只做转发保持旧引用可用。
 */
export function refreshRuntime(runtime) {
  return runtime.refresh()
}

function overview(runtime) {
  const env = runtime.env ?? { mode: 'prod', isDev: false }
  const base = {
    mode: runtime.mode,
    merchant: runtime.merchant,
    stats: null,
    error: runtime.loadError,
    warnings: runtime.warnings ?? [],
    config: {
      merchantFile: runtime.config.merchantFile,
      dataDir: runtime.config.dataDir,
      secretSource: runtime.secretSource,
      env,
    },
  }
  if (runtime.mode !== 'live' || !runtime.ledger) return base
  // 无人值守：后台轮询时顺带释放超时未支付订单（否则没人下单就永远不释放库存）
  try {
    runtime.ledger.sweepExpiredUnpaid()
  } catch {
    /* 清理失败不影响看板 */
  }
  const audit = runtime.ledger.audit().report
  return {
    mode: runtime.mode,
    identity: audit.merchant,
    stats: audit.stats,
    daily: audit.daily ?? [],
    limits: audit.limits,
    compliance: audit.compliance,
    retention_days: runtime.merchant?.audit?.retention_days ?? null,
    error: runtime.loadError,
    warnings: runtime.warnings ?? [],
    config: base.config,
  }
}

/**
 * 开店/接入向导：把「店铺档案 → 商品 → 收款 → 公网」四步的状态与
 * 支付宝 AI 付的配置完整度一次性算好，面板直接渲染，不在前端猜。
 */
export const ALIPAY_GUIDE = {
  product: '支付宝 AI 付',
  console_url: 'https://aipay.alipay.com/',
  docs_url: 'https://aipay.alipay.com/docs/vibe-pay/ai-web-app-payment-qianyi/ai-web-app-payment-integration-guide.md',
  sales_code: 'I1080300001000041203',
  sales_code_label: 'AI 网页应用收款销售码',
  requirements: [
    '支付宝商家账号完成实名，并按买家场景签约：网页买家选「AI 网页应用收款」，Agent 对话代买选「智能体代理支付」',
    '网页收款需准备 3 张网站截图：首页、商品页、展示支付宝付款方式的支付页',
    '在开放平台创建应用，拿到 app_id 与应用私钥，换取支付宝公钥',
    '准备公网 HTTPS 回调地址 notify_url（可指向本店 /webhook/payments）',
  ],
  steps: [
    '打开支付宝 AI 付控制台，按场景开通：人类买家在网页付款 → 「AI 网页应用收款」；Agent 在对话里代买 → 「智能体代理支付」',
    '把 app_id、应用私钥、支付宝公钥写入环境变量，不写进 merchant.json',
    '在商家后台「接入」页保存支付轨道配置，并把回调地址登记到支付宝',
    '用一笔小额真实订单联调：支付宝 AI 付不支持沙箱，回调验签通过后下单状态才会变成已支付',
  ],
}

function railRow(r) {
  const cfg = r?.config ?? {}
  const missing =
    r?.kind === 'alipay_aipay'
      ? ['app_id', 'private_key_ref', 'alipay_public_key_ref', 'notify_url'].filter((k) => !cfg[k])
      : []
  const envChecks = [cfg.private_key_ref, cfg.alipay_public_key_ref]
    .filter((v) => typeof v === 'string' && v.startsWith('env://'))
    .map((ref) => {
      const name = ref.slice('env://'.length)
      return { name, present: Boolean(process.env[name]) }
    })
  return {
    rail_id: r?.rail_id ?? null,
    kind: r?.kind ?? null,
    status: r?.status ?? null,
    callback_verified: r?.callback_verified === true,
    live: r?.kind !== 'dry_run' && r?.status === 'connected',
    app_id: cfg.app_id ?? null,
    notify_url: cfg.notify_url ?? null,
    seller_id: cfg.seller_id ?? null,
    missing,
    env_checks: envChecks,
  }
}

function setupView(runtime) {
  const env = runtime.env ?? { mode: 'prod', isDev: false, source: 'default' }
  const mch = runtime.merchant
  const rails = (mch?.payments?.rails ?? []).map(railRow)
  const catalog = Array.isArray(mch?.catalog) ? mch.catalog : []
  const publicBase = mch?.dsh?.agent?.public_base_url ?? null
  const serviceEndpoint = mch?.dsh?.agent?.service_endpoint ?? null
  const liveRails = rails.filter((r) => r.live)
  const alipay = rails.find((r) => r.kind === 'alipay_aipay') ?? null
  const steps = [
    {
      id: 'profile',
      title: '店铺档案',
      done: Boolean(mch),
      detail: mch ? `${mch.merchant?.name ?? '未命名'}（${mch.merchant?.id ?? '—'}）` : '还没有 merchant.json',
    },
    {
      id: 'catalog',
      title: '上架商品',
      done: catalog.filter((i) => i.status !== 'inactive').length > 0,
      detail: `${catalog.filter((i) => i.status !== 'inactive').length} 个在售商品`,
    },
    {
      id: 'payment',
      title: '配置收款',
      done: liveRails.length > 0,
      detail: liveRails.length > 0 ? liveRails.map((r) => r.kind).join(' · ') : '当前只有联调模拟支付',
    },
    {
      id: 'public',
      title: '配置公网地址',
      done: Boolean(publicBase),
      detail: publicBase ?? '未配置，买家与支付宝回调都访问不到',
    },
  ]
  return {
    env,
    mode: runtime.mode,
    steps,
    catalog_count: catalog.length,
    rails,
    alipay,
    alipay_guide: ALIPAY_GUIDE,
    notify_url_suggestion: publicBase ? `${publicBase.replace(/\/+$/, '')}/webhook/payments` : null,
    public_base_url: publicBase,
    service_endpoint: serviceEndpoint,
    config: {
      merchantFile: runtime.config.merchantFile,
      dataDir: runtime.config.dataDir,
      isDev: env.isDev === true,
    },
  }
}

function catalogView(runtime) {
  const L = runtime.ledger
  if (!L) return { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，请先初始化', items: [] }
  const items = L.merchant.catalog.map((i) => ({
    item_id: i.item_id,
    name: i.name,
    type: i.type,
    price: i.price,
    currency: i.price?.currency ?? L.merchant.merchant?.currency ?? null,
    fulfillment: i.fulfillment,
    status: i.status,
    stock: i.availability?.source === 'fixed' ? (i.availability.stock ?? null) : null,
    available: L.availableStock(i), // 扣除占用后的可卖量（fixed 源才有）
    committed: i.availability?.source === 'fixed' ? L.committedQty(i.item_id) : null,
    variants: Array.isArray(i.variants) ? i.variants.map((v) => ({ variant_id: v.variant_id, price: v.price })) : [],
    terms_ref: i.terms_ref ?? null,
  }))
  return { ok: true, count: items.length, items }
}

function ordersView(runtime) {
  const L = runtime.ledger
  if (!L) return { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，请先初始化', items: [] }
  const items = rows(L.collections.orders).map((o) => {
    const chk = L.collections.checkouts.find((c) => c.order_id === o.order_id) ?? null
    const dlv = L.collections.deliveries.find((d) => d.order_id === o.order_id) ?? null
    const item = L.merchant.catalog.find((i) => i.item_id === o.item_id) ?? null
    // 买家联系方式落盘是密文：面板只展示脱敏值，密文与原文都不出接口
    const buyer = o.buyer && typeof o.buyer === 'object'
      ? {
          ...o.buyer,
          ...(typeof o.buyer.name === 'string' ? { name: maskPII(decryptPII(o.buyer.name, L.secret) ?? '') } : {}),
          ...(typeof o.buyer.contact === 'string' ? { contact: maskPII(decryptPII(o.buyer.contact, L.secret) ?? '') } : {}),
        }
      : null
    return {
      order_id: o.order_id,
      client_order_id: o.client_order_id,
      item_id: o.item_id,
      item_name: item?.name ?? null,
      quantity: o.quantity,
      total: o.total,
      currency: o.currency,
      status: o.status,
      channel: o.channel,
      buyer,
      invoice_request: o.invoice_request ?? null,
      contract_ref: o.contract_ref ?? null,
      created_at: o.created_at,
      updated_at: o.updated_at,
      checkout: chk ? { checkout_id: chk.checkout_id, status: chk.status, kind: chk.kind, rail_id: chk.rail_id, mode: chk.mode } : null,
      delivery: dlv ? { delivery_id: dlv.delivery_id, mode: dlv.mode, status: dlv.status, redemptions: dlv.redemptions } : null,
    }
  })
  return { ok: true, count: items.length, items }
}

function checkoutsView(runtime) {
  const L = runtime.ledger
  if (!L) return { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，请先初始化', items: [] }
  const items = rows(L.collections.checkouts).map((c) => ({
    checkout_id: c.checkout_id,
    order_id: c.order_id,
    rail_id: c.rail_id,
    kind: c.kind,
    mode: c.mode,
    amount: c.amount,
    currency: c.currency,
    status: c.status,
    created_at: c.created_at,
    paid_at: c.paid_at ?? null,
    expires_at: c.expires_at ?? null,
  }))
  return { ok: true, count: items.length, items }
}

function eventsView(runtime) {
  const L = runtime.ledger
  if (!L) return { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，请先初始化', items: [] }
  const items = rows(L.collections.events).map((e) => ({
    event_id: e.event_id,
    checkout_id: e.checkout_id,
    order_id: e.order_id,
    rail_id: e.rail_id,
    kind: e.kind,
    status: e.status,
    attempts: e.attempts ?? 0,
    amount: e.amount,
    currency: e.currency,
    reject_reason: e.reject_reason ?? null,
    occurred_at: e.occurred_at ?? null,
    received_at: e.received_at,
    verified_at: e.verified_at ?? null,
  }))
  return { ok: true, count: items.length, items }
}

function refundsView(runtime) {
  const L = runtime.ledger
  if (!L) return { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，请先初始化', items: [] }
  const items = rows(L.collections.refunds).map((r) => ({
    refund_id: r.refund_id,
    client_refund_id: r.client_refund_id,
    order_id: r.order_id,
    amount: r.amount,
    currency: r.currency,
    reason: r.reason ?? null,
    status: r.status,
    approval_required: r.approval_required ?? false,
    actor: r.actor ?? null,
    created_at: r.created_at,
    processed_at: r.processed_at ?? null,
  }))
  return { ok: true, count: items.length, items }
}

function ticketsView(runtime) {
  const L = runtime.ledger
  if (!L) return { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，请先初始化', items: [] }
  const items = rows(L.collections.tickets).map((t) => ({
    ticket_id: t.ticket_id,
    subject: t.subject,
    body: t.body ?? null,
    order_id: t.order_id ?? null,
    contact: t.contact ?? null,
    status: t.status,
    created_at: t.created_at,
  }))
  return { ok: true, count: items.length, items }
}

function deliveriesView(runtime) {
  const L = runtime.ledger
  if (!L) return { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，请先初始化', items: [] }
  const items = rows(L.collections.deliveries).map((d) => ({
    delivery_id: d.delivery_id,
    order_id: d.order_id,
    item_id: d.item_id,
    mode: d.mode,
    status: d.status,
    redemptions: d.redemptions,
    max_redemptions: d.max_redemptions ?? null,
    issued_at: d.issued_at ?? null,
    expires_at: d.expires_at ?? null,
    carrier: d.carrier ?? null,
    tracking_no: d.tracking_no ?? null,
    created_at: d.created_at,
    updated_at: d.updated_at ?? null,
  }))
  return { ok: true, count: items.length, items }
}

/** 引导模式：不再写入示例档案。真实营业必须由商家提供自己的 merchant.json。 */
function bootstrap() {
  return json(410, {
    ok: false,
    code: 'BOOTSTRAP_REMOVED',
    message:
      '一键写入示例档案已停用：示例数据不得进入真实营业。请用 merchant_create 工具（或按 docs/references/01-merchant-state.md 手写）生成自己的 merchant.json，放到 DSH_MERCHANT_FILE 指向的位置后点「重读档案」。',
  })
}

/** 下载门禁页（成功/失败共用一套样式，自包含）。 */
function renderDownloadPage({ itemName, orderId, remaining, fileUrl, expiresAt, error }) {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const body = error
    ? `<h1>无法下载</h1><p class="err">${esc(error)}</p>`
    : `<h1>${esc(itemName ?? '文件下载')}</h1>
       <p class="meta">订单 ${esc(orderId ?? '—')}${remaining != null ? ` · 剩余 ${esc(remaining)} 次` : ''}${expiresAt ? ` · 有效至 ${esc(expiresAt.slice(0, 10))}` : ''}</p>
       ${fileUrl
         ? `<a class="btn" href="${esc(fileUrl)}" rel="noopener">下载文件</a>`
         : `<p class="meta">商家未配置文件地址，请通过下方渠道联系取货。</p>`}`
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${error ? '无法下载' : '文件下载'}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;
background:#f6f7f9;color:#1a1d21;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px}
.card{background:#fff;border:1px solid #e3e6ea;border-radius:14px;padding:28px;max-width:420px;width:100%;box-shadow:0 1px 2px rgba(16,24,40,.04)}
h1{font-size:18px;margin-bottom:10px}
.meta{font-size:13px;color:#6b7280;margin-bottom:16px}
.err{color:#b42318;font-size:14px}
.btn{display:block;text-align:center;background:#1a1d21;color:#fff;text-decoration:none;
padding:12px;border-radius:10px;font-weight:600;margin-top:8px}
.btn:hover{background:#33383f}
</style></head>
<body><div class="card">${body}</div></body></html>`
}

/**
 * 纯函数 API 处理器（可单测）：输入 { path, method, body, query, headers, clientIp } → { status, contentType, body }。
 * body 为可 JSON 序列化对象，或 icon.svg / HTML 时为字符串。
 */
export function createBackendHandler(runtime, { iconSvg, logger } = {}) {
  let iconCache = iconSvg
  if (iconCache === undefined) {
    try {
      iconCache = readFileSync(ICON_FILE, 'utf8')
    } catch {
      iconCache = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>'
    }
  }
  const log = typeof logger?.warn === 'function' ? logger : console
  return async ({ path, method = 'GET', body, query = {}, headers = {}, clientIp = null }) => {
    const m = String(method ?? 'GET').toUpperCase()
    const p = String(path ?? '/').replace(/\/+$/, '') || '/'
    if (m === 'GET' && p === '/icon.svg') {
      return { status: 200, contentType: 'image/svg+xml', body: iconCache }
    }
    if (m === 'GET' && p === '/overview') {
      const view = overview(runtime)
      // 库存告警：按小时去重，避免后台每 5 秒轮询重复推送店主
      if ((view.stats?.low_stock ?? 0) > 0) {
        const key = `stock.low:${view.identity?.merchant_id ?? 'merchant'}:${new Date().toISOString().slice(0, 13)}`
        if (!notifiedKeys.has(key)) {
          notifiedKeys.add(key)
          await notifyMerchant(runtime, {
            type: 'stock.low',
            level: 'warn',
            title: `${view.stats.low_stock} 个商品库存偏低`,
            body: '在「商品」页补货或调整库存，避免买家下单时才发现售罄。',
          }, log)
        }
      }
      return json(200, { ok: true, ...view })
    }
    if (m === 'GET' && p === '/catalog') return json(200, catalogView(runtime))
    if (m === 'GET' && p === '/orders') return json(200, ordersView(runtime))
    if (m === 'GET' && p === '/checkouts') return json(200, checkoutsView(runtime))
    if (m === 'GET' && p === '/events') return json(200, eventsView(runtime))
    if (m === 'GET' && p === '/refunds') return json(200, refundsView(runtime))
    if (m === 'GET' && p === '/tickets') return json(200, ticketsView(runtime))
    if (m === 'GET' && p === '/deliveries') return json(200, deliveriesView(runtime))

    // 数字商品下载门禁：验令牌 → 核销次数 → 跳商家文件地址（或给说明页）
    if (m === 'GET' && p === DOWNLOAD_PATH) {
      const L = runtime.ledger
      if (!L) return html(409, renderDownloadPage({ error: '店铺暂未营业' }))
      const token = query?.token
      const redeem = L.redeemDownloadToken({ token })
      if (!redeem.ok) {
        const msg =
          redeem.code === 'DELIVERY_EXPIRED'
            ? '下载链接已过期，请联系商家重新签发'
            : redeem.code === 'DELIVERY_DEPLETED'
              ? '下载次数已用完，请联系商家'
              : redeem.code === 'ORDER_NOT_PAID'
                ? '订单尚未支付，无法下载'
                : '下载链接无效'
        return html(410, renderDownloadPage({ error: msg }))
      }
      const payload = verifyDownloadToken(token, runtime.secret).payload ?? {}
      const item = L.merchant.catalog.find((i) => i.item_id === payload.i)
      const delivery = L.collections.deliveries.find((d) => d.token === token)
      return html(
        200,
        renderDownloadPage({
          itemName: item?.name ?? payload.i,
          orderId: payload.o,
          remaining: delivery ? Math.max(0, (delivery.max_redemptions ?? 0) - delivery.redemptions) : null,
          fileUrl: item?.delivery_url ?? null,
          expiresAt: typeof payload.exp === 'number' ? new Date(payload.exp * 1000).toISOString() : null,
        }),
      )
    }

    // ---------- 购物卡（买家侧） ----------
    if (m === 'GET' && p === '/storefront') {
      if (!runtime.ledger) return html(200, renderStorefrontHtml(null, [], { closed: true }))
      const cards = runtime.ledger.merchant.catalog.map((i) => buildProductCard(runtime.ledger.merchant, i, { basePath: API_PATH, availableStock: runtime.ledger.availableStock(i) }))
      return html(200, renderStorefrontHtml(runtime.ledger.merchant, cards))
    }
    if (m === 'GET' && p === '/cards/catalog.json') {
      if (!runtime.ledger) return json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂不营业', cards: [] })
      // 每张卡直接带 order_token：买家 Agent 一次请求就拿到"看什么 + 怎么买"，
      // 不用再逐张 GET。令牌绑定商品、2 小时有效，泄露也只影响该商品。
      const cards = runtime.ledger.merchant.catalog.map((i) => ({
        ...buildProductCard(runtime.ledger.merchant, i, {
          basePath: API_PATH,
          availableStock: runtime.ledger.availableStock(i),
        }),
        order_token: signCardToken(runtime.secret, i.item_id),
      }))
      return json(200, {
        ok: true,
        schema: 'dsh-product-card/1.0',
        count: cards.length,
        cards,
        order_request: ORDER_REQUEST_GUIDE,
      })
    }
    if (m === 'POST' && p.startsWith('/cards/') && p.endsWith('/order')) {
      return cardOrder(runtime, decodeURIComponent(p.slice('/cards/'.length, -'/order'.length)), body, clientIp, headers)
    }
    // 买家自查订单：只读、只对单笔生效、凭下单时下发的 order_status.token
    if (m === 'GET' && p.startsWith('/cards/orders/')) {
      const orderId = decodeURIComponent(p.slice('/cards/orders/'.length))
      const orderToken = query?.token ?? headers['x-order-token'] ?? headers['X-Order-Token']
      if (!verifyOrderStatusToken(runtime.secret, orderId, orderToken).ok) {
        return json(403, { ok: false, code: 'ORDER_TOKEN_INVALID', message: '查询凭证无效或已过期，请重新下单获取' })
      }
      const L = runtime.ledger
      if (!L) return json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂不营业' })
      const got = L.getOrder({ order_id: orderId })
      if (!got.ok) return json(404, got)
      const o = got.order
      const item = L.merchant.catalog.find((i) => i.item_id === o.item_id)
      const checkout = L.collections.checkouts.find((c) => c.order_id === orderId) ?? null
      const delivery = L.collections.deliveries.find((d) => d.order_id === orderId) ?? null
      return json(200, {
        ok: true,
        order: {
          order_id: o.order_id,
          status: o.status,
          state: o.state_view?.state ?? null,
          total: o.total,
          currency: o.currency,
          item: { item_id: o.item_id, name: item?.name ?? null },
          quantity: o.quantity,
          created_at: o.created_at,
          updated_at: o.updated_at,
        },
        payment: checkout
          ? { checkout_id: checkout.checkout_id, status: checkout.status, paid_at: checkout.paid_at ?? null }
          : null,
        delivery: delivery
          ? {
              mode: delivery.mode,
              status: delivery.status,
              carrier: delivery.carrier ?? null,
              tracking_no: delivery.tracking_no ?? null,
            }
          : null,
        note: '买家可见的订单摘要，不含联系方式与内部字段',
      })
    }
    if (m === 'GET' && p.startsWith('/cards/')) {
      if (!runtime.ledger) return json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂不营业' })
      const rest = decodeURIComponent(p.slice('/cards/'.length))
      if (rest.endsWith('.html')) {
        const itemId = rest.slice(0, -'.html'.length)
        const item = runtime.ledger.merchant.catalog.find((i) => i.item_id === itemId)
        if (!item) return json(404, { ok: false, code: 'UNKNOWN_ITEM', message: `商品不存在：${itemId}` })
        const card = buildProductCard(runtime.ledger.merchant, item, { basePath: API_PATH, availableStock: runtime.ledger.availableStock(item) })
        const orderToken = signCardToken(runtime.secret, itemId)
        return html(200, renderProductCardPage(card, { orderEndpoint: `${encodeURIComponent(itemId)}/order`, orderToken }))
      }
      const item = runtime.ledger.merchant.catalog.find((i) => i.item_id === rest)
      if (!item) return json(404, { ok: false, code: 'UNKNOWN_ITEM', message: `商品不存在：${rest}` })
      return json(200, {
        ok: true,
        card: buildProductCard(runtime.ledger.merchant, item, { basePath: API_PATH, availableStock: runtime.ledger.availableStock(item) }),
        order_token: signCardToken(runtime.secret, rest),
      })
    }

    if (m === 'POST' && p === '/refresh') {
      refreshRuntime(runtime)
      // 无人值守：重读档案时也顺带释放超时未支付订单
      try {
        runtime.ledger?.sweepExpiredUnpaid?.()
      } catch {
        /* 清理失败不影响重读 */
      }
      return json(200, { ok: true, refreshed_at: new Date().toISOString(), ...overview(runtime) })
    }

    // ---------- 商家可操作的写接口（管理面，需 admin token / 本机直连） ----------
    const L2 = runtime.ledger
    const guard = () => (L2 ? null : json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂未营业' }))
    const parseBody = () => {
      try {
        return { ok: true, value: body ? JSON.parse(body) : {} }
      } catch {
        return { ok: false, response: json(400, { ok: false, code: 'BAD_BODY', message: '请求体必须是 JSON' }) }
      }
    }

    // 上新：对话里能加，面板里也要能加
    if (m === 'POST' && p === '/catalog/items') {
      const b = parseBody()
      if (!b.ok) return b.response
      const r = runtime.appendCatalogItem(b.value)
      return json(r.ok ? 200 : 400, r)
    }

    // 退款出账（高风险：面板上必须二次确认，见 client.js）
    if (m === 'POST' && /^\/refunds\/[^/]+\/issue$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const refundId = decodeURIComponent(p.split('/')[2])
      const r = L2.issueRefund({ refund_id: refundId, actor: 'owner' })
      if (r.ok) {
        await notifyMerchant(runtime, {
          type: 'refund.issued',
          level: 'info',
          title: '退款已出账',
          body: `订单 ${r.order_id} 退款 ${r.refund?.amount ?? ''} 已由店主确认出账。`,
          ref: refundId,
        }, log)
      }
      return json(r.ok ? 200 : 400, r)
    }

    // 发货登记
    if (m === 'POST' && /^\/orders\/[^/]+\/ship$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const orderId = decodeURIComponent(p.split('/')[2])
      const r = L2.trackShipment({
        order_id: orderId,
        carrier: b.value?.carrier,
        tracking_no: b.value?.tracking_no,
        status: b.value?.status,
        location: b.value?.location,
        note: b.value?.note,
        event_at: b.value?.event_at,
        events: b.value?.events,
      })
      return json(r.ok ? 200 : 400, r)
    }

    // 取消订单
    if (m === 'POST' && /^\/orders\/[^/]+\/cancel$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const orderId = decodeURIComponent(p.split('/')[2])
      const r = L2.cancelOrder({ order_id: orderId, reason: b.value?.reason })
      return json(r.ok ? 200 : 400, r)
    }

    // 确认收货（店主代客户确认，线下成交场景；可带签收回执）
    if (m === 'POST' && /^\/orders\/[^/]+\/confirm$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const orderId = decodeURIComponent(p.split('/')[2])
      const r = L2.confirmReceipt({ order_id: orderId, signature_ref: b.value?.signature_ref, received_by: b.value?.received_by, received_at: b.value?.received_at, note: b.value?.note })
      return json(r.ok ? 200 : 400, r)
    }

    // 审计流（最近 N 条，倒序）
    if (m === 'GET' && p === '/audit') {
      const limit = Math.min(Number(query?.limit) || 200, 1000)
      return json(200, { ok: true, items: readAudit(runtime.config.dataDir, { limit }), limit })
    }

    // 争议证据包（管理面）：按 bundle_id 读取落盘证据包并现场验签
    if (m === 'GET' && /^\/evidence\/evb_[a-f0-9]{16}$/.test(p)) {
      const bundleId = p.slice('/evidence/'.length)
      const bundle = readEvidenceBundle(runtime.config?.dataDir, bundleId)
      if (!bundle) return json(404, { ok: false, code: 'NOT_FOUND', message: `证据包不存在：${bundleId}` })
      return json(200, { ok: true, bundle, verify: verifyEvidenceBundle(bundle, runtime.secret) })
    }

    // 设置与安全基线（面板只读展示）
    if (m === 'GET' && p === '/settings') {
      if (!L2) return json(200, { ok: true, mode: 'bootstrap', merchantFile: runtime.config.merchantFile })
      const mch = L2.merchant
      return json(200, {
        ok: true,
        mode: runtime.mode,
        merchant_file: runtime.config.merchantFile,
        data_dir: runtime.config.dataDir,
        secret_source: runtime.secretSource,
        secret_generated: runtime.secretGenerated === true,
        tier: mch.capabilities?.tier ?? null,
        limits: {
          max_order_amount: mch.limits?.max_order_amount ?? null,
          max_discount_pct: mch.limits?.max_discount_pct ?? null,
          refund_requires_approval_above: mch.limits?.refund_requires_approval_above ?? null,
          unpaid_order_ttl_minutes: L2.unpaidTtlMinutes(),
          agent_refund_auto_approve_max: mch.limits?.agent_refund_auto_approve_max ?? '0.00',
        },
        privacy: { stock_display: mch.dsh?.privacy?.stock_display ?? 'exact' },
        retention_days: mch.audit?.retention_days ?? null,
        rails: (mch.payments?.rails ?? []).map((r) => ({
          rail_id: r.rail_id,
          kind: r.kind,
          status: r.status,
          callback_verified: r.callback_verified === true,
          live: r.kind !== 'dry_run',
        })),
        public_base_url: mch.dsh?.agent?.public_base_url ?? null,
        auth: {
          admin_token_configured: Boolean(authConfigOf(mch).adminToken),
          write_key_configured: Boolean(authConfigOf(mch).apiKey),
        },
        market: mch.market ?? null,
      })
    }

    // 开店/接入向导：状态与支付轨道配置
    if (m === 'GET' && p === '/setup') {
      return json(200, { ok: true, ...setupView(runtime) })
    }
    if (m === 'POST' && p === '/setup/rail') {
      const b = parseBody()
      if (!b.ok) return b.response
      const r = runtime.updatePaymentRail(b.value)
      return json(r.ok ? 200 : 400, { ...r, setup: r.ok ? setupView(runtime) : undefined })
    }

    if (m === 'POST' && p === '/bootstrap') return bootstrap()
    return json(404, { ok: false, code: 'NOT_FOUND', message: `未知接口：${p}` })
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > BODY_LIMIT) {
        const err = new Error('body-too-large')
        err.code = 'body-too-large'
        reject(err)
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function send(res, status, contentType, body) {
  if (res.destroyed || res.writableEnded) return
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': buf.length,
    'cache-control': 'no-store',
  })
  res.end(buf)
}

/**
 * 支付回调：兼容两种来源。
 * 1) 支付宝异步通知（form-urlencoded）：验签 → 归一化 → 内部重签 → 入账 → 回 "success"
 * 2) 内部桥接器（JSON + x-dsh-signature）：直接走 verifyPaymentEvent
 * 支付宝要求成功时返回纯文本 success，否则会持续重推；已验签但非成功状态也回 success，避免无意义重试。
 */
function paymentWebhook(runtime, { raw, contentType = '' }) {
  if (!runtime.ledger) {
    return { status: 503, contentType: 'application/json; charset=utf-8', body: { ok: false, code: 'NOT_LIVE', message: '商家档案未就绪' } }
  }
  const isAlipay = contentType.includes('application/x-www-form-urlencoded')
  let event = null

  if (isAlipay) {
    const form = Object.fromEntries(new URLSearchParams(raw))
    const rail = (runtime.merchant?.payments?.rails ?? []).find((r) => r.kind === 'alipay_aipay' && r.config)
    if (!rail) return { status: 400, contentType: 'text/plain', body: 'fail' }
    const cfg = alipayConfigOf(rail)
    if (!cfg.alipay_public_key_ref) return { status: 400, contentType: 'text/plain', body: 'fail' }
    let pub
    try {
      pub = resolveSecretRef(cfg.alipay_public_key_ref)
    } catch {
      return { status: 500, contentType: 'text/plain', body: 'fail' }
    }
    const v = verifyAlipayNotify(form, pub)
    if (!v.ok) return { status: 401, contentType: 'text/plain', body: 'fail' }
    // 验签只证明"这条通知来自支付宝"，不证明"是发给这个应用的"。
    // 同一支付宝账号下多个应用共用公钥，不校验 app_id/seller_id 会串单。
    if (cfg.app_id && form.app_id && form.app_id !== cfg.app_id) {
      return { status: 400, contentType: 'text/plain', body: 'fail' }
    }
    if (cfg.seller_id && form.seller_id && form.seller_id !== cfg.seller_id) {
      return { status: 400, contentType: 'text/plain', body: 'fail' }
    }
    const n = notifyToEvent(form)
    // 已验签但状态不是支付成功（如 WAIT_BUYER_PAY）：确认收到，不重推
    if (!n.ok) return { status: 200, contentType: 'text/plain', body: 'success' }
    event = n.event
  } else {
    try {
      event = JSON.parse(raw)
    } catch {
      return { status: 400, contentType: 'application/json; charset=utf-8', body: { ok: false, code: 'BAD_BODY', message: '回调体必须是 JSON' } }
    }
  }

  const result = runtime.ledger.verifyPaymentEvent({
    payload: event,
    headers: { 'x-dsh-signature': signEvent(event, runtime.secret) },
  })

  if (isAlipay) {
    return result.ok
      ? { status: 200, contentType: 'text/plain', body: 'success' }
      : { status: 500, contentType: 'text/plain', body: 'fail' }
  }
  return { status: result.ok ? 200 : 400, contentType: 'application/json; charset=utf-8', body: result }
}

/**
 * 把后台 API 挂到宿主 webServer（软取服务，缺失时仅告警不阻断插件加载）。
 * 返回清理函数；ctx.effect 不可用时退化为不清理。
 */
export function registerBackendApi(ctx, runtime, { logger } = {}) {
  const log = typeof logger?.warn === 'function' ? logger : console
  let webServer
  try {
    webServer = ctx.get('webServer')
  } catch {
    webServer = undefined
  }
  if (!webServer || typeof webServer.register !== 'function') {
    log.warn('[dsh-agent-business] webServer 服务不可用，商家后台 API 未注册（Agent 营业工具不受影响）')
    return () => {}
  }
  const handler = createBackendHandler(runtime)
  const register = () => webServer.register({
    kind: 'prefix',
    path: API_PATH,
    handler: async (req, res) => {
      const abort = new AbortController()
      const onClose = () => abort.abort()
      res.on('close', onClose)
      try {
        const rawUrl = String(req.url ?? '/')
        const qIdx = rawUrl.indexOf('?')
        const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
        const query = qIdx >= 0 ? Object.fromEntries(new URLSearchParams(rawUrl.slice(qIdx + 1))) : {}
        const idx = rawPath.indexOf(API_PATH)
        const rest = decodeURIComponent(idx >= 0 ? rawPath.slice(idx + API_PATH.length) : rawPath) || '/'

        // 先鉴权与限流，再读 body：避免被大请求体拖住
        const remote = req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '127.0.0.1'
        const clientIp = clientIpOf(req.headers ?? {}, remote)
        const auth = authorize(
          { path: rest, method: req.method, headers: req.headers ?? {}, remote },
          authConfigOf(runtime.merchant),
        )
        if (!auth.ok) {
          res.off('close', onClose)
          return send(res, auth.status, 'application/json; charset=utf-8', authFailure(auth))
        }
        const rate = checkRate(auth.scope, clientIp)
        if (!rate.ok) {
          res.off('close', onClose)
          return send(res, 429, 'application/json; charset=utf-8', {
            ok: false,
            code: 'RATE_LIMITED',
            message: '请求过于频繁，请稍后再试',
            retry_after: rate.retryAfter,
          })
        }

        const readsBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
        const rawBody = readsBody ? await readBody(req) : undefined
        res.off('close', onClose)
        const result = await handler({ path: rest, method: req.method, body: rawBody, query, headers: req.headers ?? {}, clientIp })
        if (result.contentType === 'image/svg+xml') send(res, result.status, 'image/svg+xml; charset=utf-8', result.body)
        else if (result.contentType === 'text/html') send(res, result.status, 'text/html; charset=utf-8', result.body)
        else send(res, result.status, 'application/json; charset=utf-8', result.body)
      } catch (err) {
        res.off('close', onClose)
        if (!res.destroyed && !res.writableEnded) {
          send(res, 500, 'application/json; charset=utf-8', {
            ok: false,
            code: err?.code === 'body-too-large' ? 'BODY_TOO_LARGE' : 'INTERNAL',
            message: err?.code === 'body-too-large' ? '请求体过大' : `后台接口异常：${err?.message ?? err}`,
          })
        }
      }
    },
  })
  // UTP Profile：规范要求发布在 https://{domain}/.well-known/utp
  const registerWellKnown = () => webServer.register({
    kind: 'prefix',
    path: '/.well-known',
    handler: async (req, res) => {
      const remote = req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '127.0.0.1'
      const rate = checkRate('public', clientIpOf(req.headers ?? {}, remote))
      if (!rate.ok) {
        return send(res, 429, 'application/json; charset=utf-8', { ok: false, code: 'RATE_LIMITED', retry_after: rate.retryAfter })
      }
      const rawPath = String(req.url ?? '/').split('?')[0]
      const allowed =
        rawPath.endsWith('/utp') ||
        rawPath.endsWith('/utp-manifest.json') ||
        rawPath.endsWith('/agent-card.json') ||
        rawPath.endsWith('/agent-description.json') ||
        rawPath.endsWith('/acs.json')
      if (!allowed) {
        return send(res, 404, 'application/json; charset=utf-8', { ok: false, code: 'NOT_FOUND', message: '未知 well-known 资源' })
      }
      if (!runtime.merchant) {
        return send(res, 503, 'application/json; charset=utf-8', { ok: false, code: 'NOT_LIVE', message: '商家档案未就绪，对外声明暂不可用' })
      }
      if (rawPath.endsWith('/agent-card.json')) {
        return send(res, 200, 'application/json; charset=utf-8', buildAgentCard(runtime.merchant))
      }
      if (rawPath.endsWith('/agent-description.json')) {
        // 185.4 描述投影：带修订号与变更记录（dataDir 里维护）
        return send(
          res,
          200,
          'application/json; charset=utf-8',
          trackAgentDescription(runtime.merchant, { dataDir: runtime.config.dataDir }),
        )
      }
      if (rawPath.endsWith('/acs.json')) {
        // AIP/ACPs 能力描述投影：给 AIP 注册服务/发现服务采集
        return send(res, 200, 'application/json; charset=utf-8', buildAcs(runtime.merchant))
      }
      send(res, 200, 'application/json; charset=utf-8', buildUtpProfile(runtime.merchant))
    },
  })

  // 支付回调：云端 24h 营业的必需入口
  const registerWebhook = () => webServer.register({
    kind: 'prefix',
    path: '/webhook',
    handler: async (req, res) => {
      const remote = req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '127.0.0.1'
      const rate = checkRate('write', clientIpOf(req.headers ?? {}, remote))
      if (!rate.ok) {
        return send(res, 429, 'text/plain', 'fail')
      }
      const rawPath = String(req.url ?? '/').split('?')[0]
      if (rawPath !== '/webhook/payments') {
        return send(res, 404, 'application/json; charset=utf-8', { ok: false, code: 'NOT_FOUND', message: '未知回调路径' })
      }
      if (req.method !== 'POST') {
        return send(res, 405, 'application/json; charset=utf-8', { ok: false, code: 'METHOD_NOT_ALLOWED' })
      }
      let raw = ''
      try {
        raw = await readBody(req)
      } catch (err) {
        return send(res, 413, 'application/json; charset=utf-8', {
          ok: false,
          code: err?.code === 'body-too-large' ? 'BODY_TOO_LARGE' : 'BAD_BODY',
        })
      }
      const out = paymentWebhook(runtime, { raw, contentType: String(req.headers['content-type'] ?? '') })
      send(res, out.status, out.contentType, out.body)
    },
  })

  // 健康检查：给平台探针与监控用
  const registerHealth = () => webServer.register({
    kind: 'prefix',
    path: '/healthz',
    handler: async (req, res) => {
      const remote = req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '127.0.0.1'
      const rate = checkRate('public', clientIpOf(req.headers ?? {}, remote))
      if (!rate.ok) {
        return send(res, 429, 'application/json; charset=utf-8', { ok: false, code: 'RATE_LIMITED', retry_after: rate.retryAfter })
      }
      const rawPath = String(req.url ?? '/').split('?')[0]
      if (rawPath !== '/healthz' && rawPath !== '/healthz/') {
        return send(res, 404, 'application/json; charset=utf-8', { ok: false, code: 'NOT_FOUND' })
      }
      // 只回最小信息：探针需要的是 200/503 和是否营业。
      // merchant_id 与 uptime 会泄露"是哪家店、开了多久"，对外没有收益。
      send(res, 200, 'application/json; charset=utf-8', {
        ok: true,
        mode: runtime.mode,
      })
    },
  })

  // 店头侧 MCP 端点（POST /mcp，JSON-RPC 2.0；写工具走 Bearer DSH_MERCHANT_API_KEY）
  const mcpHandler = createMcpHandler(runtime)
  const registerMcp = () => webServer.register({
    kind: 'prefix',
    path: MCP_PATH,
    handler: async (req, res) => {
      const remote = req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '127.0.0.1'
      const rate = checkRate('read', clientIpOf(req.headers ?? {}, remote))
      if (!rate.ok) {
        return send(res, 429, 'application/json; charset=utf-8', { ok: false, code: 'RATE_LIMITED', retry_after: rate.retryAfter })
      }
      const rawPath = String(req.url ?? '/').split('?')[0]
      if (rawPath !== MCP_PATH && rawPath !== `${MCP_PATH}/`) {
        return send(res, 404, 'application/json; charset=utf-8', { ok: false, code: 'NOT_FOUND', message: `未知路径：${rawPath}` })
      }
      let raw = ''
      if (req.method === 'POST') {
        try {
          raw = await readBody(req)
        } catch (err) {
          return send(res, 413, 'application/json; charset=utf-8', {
            ok: false,
            code: err?.code === 'body-too-large' ? 'BODY_TOO_LARGE' : 'BAD_BODY',
          })
        }
      }
      const out = await mcpHandler({ method: req.method, body: raw, headers: req.headers ?? {} })
      if (out.empty) {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(out.status, { 'cache-control': 'no-store' })
          res.end()
        }
        return
      }
      if (out.headers && !res.destroyed && !res.writableEnded) {
        const buf = Buffer.from(JSON.stringify(out.body), 'utf8')
        res.writeHead(out.status, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': buf.length,
          'cache-control': 'no-store',
          ...out.headers,
        })
        res.end(buf)
        return
      }
      send(res, out.status, 'application/json; charset=utf-8', out.body)
    },
  })

  // 店头侧 UTP REST 投影（GET /utp 索引 + GET|POST /utp/{primitive}/{action}）
  const utpHandler = createUtpRestHandler(runtime)
  const registerUtpRest = () => webServer.register({
    kind: 'prefix',
    path: UTP_REST_PREFIX,
    handler: async (req, res) => {
      const remote = req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '127.0.0.1'
      const rateScope = String(req.method ?? 'GET').toUpperCase() === 'GET' ? 'read' : 'write'
      const rate = checkRate(rateScope, clientIpOf(req.headers ?? {}, remote))
      if (!rate.ok) {
        return send(res, 429, 'application/json; charset=utf-8', { ok: false, code: 'RATE_LIMITED', retry_after: rate.retryAfter })
      }
      const rawUrl = String(req.url ?? '/')
      const qIdx = rawUrl.indexOf('?')
      const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
      const query = qIdx >= 0 ? Object.fromEntries(new URLSearchParams(rawUrl.slice(qIdx + 1))) : {}
      const idx = rawPath.indexOf(UTP_REST_PREFIX)
      const rest = decodeURIComponent(idx >= 0 ? rawPath.slice(idx + UTP_REST_PREFIX.length) : rawPath) || '/'
      let raw = ''
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
        try {
          raw = await readBody(req)
        } catch (err) {
          return send(res, 413, 'application/json; charset=utf-8', {
            ok: false,
            code: err?.code === 'body-too-large' ? 'BODY_TOO_LARGE' : 'BAD_BODY',
          })
        }
      }
      const out = await utpHandler({ path: rest, method: req.method, body: raw, query, headers: req.headers ?? {} })
      if (out.headers && !res.destroyed && !res.writableEnded) {
        const buf = Buffer.from(JSON.stringify(out.body), 'utf8')
        res.writeHead(out.status, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': buf.length,
          'cache-control': 'no-store',
          ...out.headers,
        })
        res.end(buf)
        return
      }
      send(res, out.status, 'application/json; charset=utf-8', out.body)
    },
  })

  if (typeof ctx.effect === 'function') {
    const offApi = ctx.effect(register, 'dsh-agent-business: backend api')
    const offWellKnown = ctx.effect(registerWellKnown, 'dsh-agent-business: utp profile')
    const offWebhook = ctx.effect(registerWebhook, 'dsh-agent-business: payment webhook')
    const offHealth = ctx.effect(registerHealth, 'dsh-agent-business: healthz')
    const offMcp = ctx.effect(registerMcp, 'dsh-agent-business: storefront mcp')
    const offUtp = ctx.effect(registerUtpRest, 'dsh-agent-business: utp rest')
    return () => {
      offApi?.()
      offWellKnown?.()
      offWebhook?.()
      offHealth?.()
      offMcp?.()
      offUtp?.()
    }
  }
  register()
  registerWellKnown()
  registerWebhook()
  registerHealth()
  registerMcp()
  registerUtpRest()
  return () => {}
}
