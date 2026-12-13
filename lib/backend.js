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
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { loadMerchant, readSecret } from './runtime.js'
import { Ledger } from './ledger.js'
import { buildProductCard, renderProductCardPage, renderStorefrontHtml } from './cards.js'
import { buildUtpProfile, buildAgentCard } from './a2a.js'
import { verifyNotify as verifyAlipayNotify, notifyToEvent, configOf as alipayConfigOf, resolveSecretRef } from './alipay.js'
import { signEvent } from './payments.js'
import { authorize, authFailure, authConfigOf } from './auth.js'
import { checkRate } from './ratelimit.js'

export const API_PATH = '/dsh-agent-business-api'

const here = dirname(fileURLToPath(import.meta.url))
const ICON_FILE = join(here, '..', 'icon.svg')

const LIST_LIMIT = 50
const BODY_LIMIT = 1024 * 1024

/** 最新在前的截断列表。 */
const rows = (list) => [...list].reverse().slice(0, LIST_LIMIT)

const json = (status, body) => ({ status, contentType: 'application/json', body })
const html = (status, body) => ({ status, contentType: 'text/html', body })

/** 购物卡下单：创建订单 + 收银台（复用账本，走商家已配置的支付轨道）。 */
function cardOrder(runtime, itemId, rawBody) {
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
  const quantity = Number.isInteger(body?.quantity) ? body.quantity : 1
  const clientOrderId =
    typeof body?.client_order_id === 'string' && body.client_order_id.trim() !== ''
      ? body.client_order_id.trim()
      : `card_${randomBytes(8).toString('hex')}`
  const buyer = { contact: typeof body?.contact === 'string' && body.contact.trim() !== '' ? body.contact.trim() : null, via: 'product_card' }
  const res = L.createOrder({
    client_order_id: clientOrderId,
    item_id: itemId,
    quantity,
    variant_id: body?.variant_id ?? undefined,
    buyer,
    channel: 'human',
  })
  if (!res.ok) return json(400, res)
  if (res.duplicate) {
    const existing = L.collections.checkouts.find((c) => c.order_id === res.order.order_id) ?? null
    return json(200, { ok: true, duplicate: true, order: res.order, checkout: existing })
  }
  const chk = L.createCheckout({ order_id: res.order.order_id })
  if (!chk.ok) return json(400, chk)
  return json(200, { ok: true, duplicate: false, order: res.order, checkout: chk.checkout })
}

/**
 * 热刷新：重读 merchant.json 并按新档案重建账本（不重启插件）。
 * 工具执行体在调用时读取 runtime.ledger，因此替换引用即刻生效。
 */
export function refreshRuntime(runtime) {
  const { merchantFile, dataDir } = runtime.config
  const loaded = loadMerchant(merchantFile)
  const { secret, source, generated } = readSecret({ dataDir, merchant: loaded.merchant })
  runtime.merchant = loaded.merchant
  runtime.ledger = loaded.merchant ? Ledger.open({ merchant: loaded.merchant, dir: dataDir, secret }) : null
  runtime.mode = loaded.merchant ? 'live' : 'bootstrap'
  runtime.loadError = loaded.error ?? null
  runtime.warnings = loaded.warnings ?? []
  runtime.secret = secret
  runtime.secretSource = source
  runtime.secretGenerated = generated === true
  return runtime
}

function overview(runtime) {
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
    },
  }
  if (runtime.mode !== 'live' || !runtime.ledger) return base
  const audit = runtime.ledger.audit().report
  return {
    mode: runtime.mode,
    identity: audit.merchant,
    stats: audit.stats,
    limits: audit.limits,
    compliance: audit.compliance,
    error: runtime.loadError,
    warnings: runtime.warnings ?? [],
    config: base.config,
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
    return {
      order_id: o.order_id,
      client_order_id: o.client_order_id,
      item_id: o.item_id,
      quantity: o.quantity,
      total: o.total,
      currency: o.currency,
      status: o.status,
      channel: o.channel,
      buyer: o.buyer,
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

/**
 * 纯函数 API 处理器（可单测）：输入 { path, method, body } → { status, contentType, body }。
 * body 为可 JSON 序列化对象，或 icon.svg 时为字符串（text/svg）。
 */
export function createBackendHandler(runtime, { iconSvg } = {}) {
  let iconCache = iconSvg
  if (iconCache === undefined) {
    try {
      iconCache = readFileSync(ICON_FILE, 'utf8')
    } catch {
      iconCache = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>'
    }
  }
  return async ({ path, method = 'GET', body }) => {
    const m = String(method ?? 'GET').toUpperCase()
    const p = String(path ?? '/').replace(/\/+$/, '') || '/'
    if (m === 'GET' && p === '/icon.svg') {
      return { status: 200, contentType: 'image/svg+xml', body: iconCache }
    }
    if (m === 'GET' && p === '/overview') return json(200, { ok: true, ...overview(runtime) })
    if (m === 'GET' && p === '/catalog') return json(200, catalogView(runtime))
    if (m === 'GET' && p === '/orders') return json(200, ordersView(runtime))
    if (m === 'GET' && p === '/checkouts') return json(200, checkoutsView(runtime))
    if (m === 'GET' && p === '/events') return json(200, eventsView(runtime))
    if (m === 'GET' && p === '/refunds') return json(200, refundsView(runtime))
    if (m === 'GET' && p === '/tickets') return json(200, ticketsView(runtime))
    if (m === 'GET' && p === '/deliveries') return json(200, deliveriesView(runtime))

    // ---------- 购物卡（买家侧） ----------
    if (m === 'GET' && p === '/storefront') {
      if (!runtime.ledger) return html(200, renderStorefrontHtml(null, [], { closed: true }))
      const cards = runtime.ledger.merchant.catalog.map((i) => buildProductCard(runtime.ledger.merchant, i, { basePath: API_PATH }))
      return html(200, renderStorefrontHtml(runtime.ledger.merchant, cards))
    }
    if (m === 'GET' && p === '/cards/catalog.json') {
      if (!runtime.ledger) return json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂不营业', cards: [] })
      const cards = runtime.ledger.merchant.catalog.map((i) => buildProductCard(runtime.ledger.merchant, i, { basePath: API_PATH }))
      return json(200, { ok: true, schema: 'dsh-product-card/1.0', count: cards.length, cards })
    }
    if (m === 'POST' && p.startsWith('/cards/') && p.endsWith('/order')) {
      return cardOrder(runtime, decodeURIComponent(p.slice('/cards/'.length, -'/order'.length)), body)
    }
    if (m === 'GET' && p.startsWith('/cards/')) {
      if (!runtime.ledger) return json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂不营业' })
      const rest = decodeURIComponent(p.slice('/cards/'.length))
      if (rest.endsWith('.html')) {
        const itemId = rest.slice(0, -'.html'.length)
        const item = runtime.ledger.merchant.catalog.find((i) => i.item_id === itemId)
        if (!item) return json(404, { ok: false, code: 'UNKNOWN_ITEM', message: `商品不存在：${itemId}` })
        const card = buildProductCard(runtime.ledger.merchant, item, { basePath: API_PATH })
        return html(200, renderProductCardPage(card, { orderEndpoint: `${encodeURIComponent(itemId)}/order` }))
      }
      const item = runtime.ledger.merchant.catalog.find((i) => i.item_id === rest)
      if (!item) return json(404, { ok: false, code: 'UNKNOWN_ITEM', message: `商品不存在：${rest}` })
      return json(200, { ok: true, card: buildProductCard(runtime.ledger.merchant, item, { basePath: API_PATH }) })
    }

    if (m === 'POST' && p === '/refresh') {
      refreshRuntime(runtime)
      return json(200, { ok: true, refreshed_at: new Date().toISOString(), ...overview(runtime) })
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
        const rawPath = String(req.url ?? '/').split('?')[0]
        const idx = rawPath.indexOf(API_PATH)
        const rest = decodeURIComponent(idx >= 0 ? rawPath.slice(idx + API_PATH.length) : rawPath) || '/'

        // 先鉴权与限流，再读 body：避免被大请求体拖住
        const remote = req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '127.0.0.1'
        const auth = authorize(
          { path: rest, method: req.method, headers: req.headers ?? {}, remote },
          authConfigOf(runtime.merchant),
        )
        if (!auth.ok) {
          res.off('close', onClose)
          return send(res, auth.status, 'application/json; charset=utf-8', authFailure(auth))
        }
        const rate = checkRate(auth.scope, remote)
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
        const result = await handler({ path: rest, method: req.method, body: rawBody })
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
      const rate = checkRate('public', remote)
      if (!rate.ok) {
        return send(res, 429, 'application/json; charset=utf-8', { ok: false, code: 'RATE_LIMITED', retry_after: rate.retryAfter })
      }
      const rawPath = String(req.url ?? '/').split('?')[0]
      const allowed = rawPath.endsWith('/utp') || rawPath.endsWith('/utp-manifest.json') || rawPath.endsWith('/agent-card.json')
      if (!allowed) {
        return send(res, 404, 'application/json; charset=utf-8', { ok: false, code: 'NOT_FOUND', message: '未知 well-known 资源' })
      }
      if (!runtime.merchant) {
        return send(res, 503, 'application/json; charset=utf-8', { ok: false, code: 'NOT_LIVE', message: '商家档案未就绪，对外声明暂不可用' })
      }
      if (rawPath.endsWith('/agent-card.json')) {
        return send(res, 200, 'application/json; charset=utf-8', buildAgentCard(runtime.merchant))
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
      const rate = checkRate('write', remote)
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
      const rate = checkRate('public', remote)
      if (!rate.ok) {
        return send(res, 429, 'application/json; charset=utf-8', { ok: false, code: 'RATE_LIMITED', retry_after: rate.retryAfter })
      }
      const rawPath = String(req.url ?? '/').split('?')[0]
      if (rawPath !== '/healthz' && rawPath !== '/healthz/') {
        return send(res, 404, 'application/json; charset=utf-8', { ok: false, code: 'NOT_FOUND' })
      }
      send(res, 200, 'application/json; charset=utf-8', {
        ok: true,
        mode: runtime.mode,
        merchant_id: runtime.merchant?.merchant?.id ?? null,
        uptime_s: Math.round(process.uptime()),
        now: new Date().toISOString(),
      })
    },
  })

  if (typeof ctx.effect === 'function') {
    const offApi = ctx.effect(register, 'dsh-agent-business: backend api')
    const offWellKnown = ctx.effect(registerWellKnown, 'dsh-agent-business: utp profile')
    const offWebhook = ctx.effect(registerWebhook, 'dsh-agent-business: payment webhook')
    const offHealth = ctx.effect(registerHealth, 'dsh-agent-business: healthz')
    return () => {
      offApi?.()
      offWellKnown?.()
      offWebhook?.()
      offHealth?.()
    }
  }
  register()
  registerWellKnown()
  registerWebhook()
  registerHealth()
  return () => {}
}
