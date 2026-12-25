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

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { createHash, createPublicKey, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  buildProductCard,
  renderProductCardPage,
  renderStorefrontHtml,
  renderOrderStatusHtml,
  signCardToken,
  verifyCardToken,
  signOrderStatusToken,
  verifyOrderStatusToken,
  ORDER_REQUEST_GUIDE,
} from './cards.js'
import { buildUtpProfile, buildAgentCard, REST_API_PATH } from './a2a.js'
import { buildAcs, AGENT_DESCRIPTION_PATH, ACS_PATH, identityView } from './gbz185.js'
import { buildActProfile } from './act.js'
import { trackAgentDescription } from './description-history.js'
import { readEvidenceBundle, verifyEvidenceBundle } from './evidence-bundle.js'
import {
  verifyNotify as verifyAlipayNotify,
  notifyToEvent,
  configOf as alipayConfigOf,
  resolveSecretRef,
  queryTrade as queryAlipayTrade,
  requestRefund as alipayRequestRefund,
  queryRefund as alipayQueryRefund,
  closeTrade as closeAlipayTrade,
  signParams as signAlipayParams,
  buildPagePayUrl as buildAlipayPagePayUrl,
} from './alipay.js'
import {
  configOf as wechatConfigOf,
  resolveSecretRef as resolveWechatSecretRef,
  verifyNotifySignature as verifyWechatNotifySignature,
  decryptResource as decryptWechatResource,
  notifyToEvent as wechatNotifyToEvent,
  queryOrder as queryWechatOrder,
  requestRefund as wechatRequestRefund,
  queryRefund as wechatQueryRefund,
} from './wechatpay.js'
import { signEvent } from './payments.js'
import { verifyDownloadToken, buildDownloadUrl } from './fulfillment.js'
import { DOWNLOAD_PATH, ALIPAY_RETURN_PATH, ACT_PROFILE_PATH, SHOP_PATH, SHOP_PAYMENT_RETURN_PATH } from './constants.js'
import { readAudit, AUDIT_ACTIONS } from './audit-log.js'
import { authorize, authFailure, authConfigOf, clientIpOf } from './auth.js'
import { checkRate } from './ratelimit.js'
import { decryptPII, maskPII } from './pii.js'
import { notifyMerchant, autonomyConfig, NOTIFY_EVENTS } from './autonomy.js'
import { fromCents } from './money.js'
import { marketConfig, marketStatus, listOnMarket, verifyListing, syncToMarket, unlistFromMarket } from './market.js'
import { createMcpHandler, createUtpRestHandler, MCP_PATH, UTP_REST_PREFIX } from './storefront-protocol.js'
import { createA2aHandler, A2A_PATH } from './a2a-server.js'
import { buildMerchantFromBrief } from './onboarding.js'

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

/** 购物卡下单：创建订单 + 收银台（复用账本；若配置了支付桥接器自动换取 prepay_id/code_url/payment_link）。 */
async function cardOrder(runtime, itemId, rawBody, clientIp = null, headers = {}) {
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
    coupon_code: typeof body?.coupon_code === 'string' && body.coupon_code.trim() ? body.coupon_code.trim() : undefined,
    shipping_region: typeof body?.shipping_region === 'string' && body.shipping_region.trim() ? body.shipping_region.trim() : undefined,
    invoice: body?.invoice ?? undefined,
    contract_ref: typeof body?.contract_ref === 'string' && body.contract_ref.trim() ? body.contract_ref.trim() : undefined,
    buyer,
    channel: 'human',
  })
  if (!res.ok) return json(400, res)
  // 买家拿到订单后要能自查状态（付完钱问"我的单怎么样了"），
  // 给一个只对本单生效的只读令牌，避免把管理面暴露出去。
  const orderStatus = {
    url: `${API_PATH}/cards/orders/${encodeURIComponent(res.order.order_id)}`,
    html_url: `${SHOP_PATH}/orders/${encodeURIComponent(res.order.order_id)}`,
    token: signOrderStatusToken(runtime.secret, res.order.order_id),
    note: 'GET 该地址并带上 token 查询订单与履约状态；只对本单生效，7 天有效',
  }
  if (res.duplicate) {
    const existing = L.collections.checkouts.find((c) => c.order_id === res.order.order_id) ?? null
    return json(200, { ok: true, duplicate: true, order: res.order, checkout: existing, order_status: orderStatus })
  }
  const chk = L.createCheckout({ order_id: res.order.order_id })
  if (!chk.ok) return json(400, chk)
  // 若支付宝/微信轨道配置了桥接器地址，自动调 /prepay 换取真实 prepay_id / payment_link / code_url；失败不阻断建单。
  const rail = (runtime.merchant?.payments?.rails ?? []).find((r) => r.rail_id === chk.checkout.rail_id)
  if (rail && (rail.kind === 'alipay_aipay' || rail.kind === 'wechat_aipay') && rail.config?.bridge_url) {
    try {
      const bridgeUrl = String(rail.config.bridge_url).replace(/\/+$/, '')
      const bridgeToken = rail.config.bridge_token_ref && String(rail.config.bridge_token_ref).startsWith('env://')
        ? process.env[String(rail.config.bridge_token_ref).slice('env://'.length)]
        : null
      const bRes = await fetch(`${bridgeUrl}/prepay`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(bridgeToken ? { authorization: `Bearer ${bridgeToken}` } : {}),
        },
        body: JSON.stringify({ order: res.order, checkout: chk.checkout }),
        signal: AbortSignal.timeout(6000),
      })
      const bData = await bRes.json().catch(() => null)
      if (bRes.ok && bData?.ok) {
        const kp = chk.checkout.payload?.kind_payload ?? {}
        if (bData.prepay_id) kp.prepay_id = bData.prepay_id
        if (bData.payment_link) kp.payment_link = bData.payment_link
        if (bData.code_url) kp.code_url = bData.code_url
        chk.checkout.payload = { ...chk.checkout.payload, kind_payload: kp }
        L.save()
      } else {
        chk.checkout.payload = {
          ...chk.checkout.payload,
          kind_payload: {
            ...(chk.checkout.payload?.kind_payload ?? {}),
            bridge_warning: bData?.message ?? `桥接器预下单失败（HTTP ${bRes.status}）`,
          },
        }
      }
    } catch (err) {
      chk.checkout.payload = {
        ...chk.checkout.payload,
        kind_payload: {
          ...(chk.checkout.payload?.kind_payload ?? {}),
          bridge_warning: `桥接器不可达：${err?.message ?? err}`,
        },
      }
    }
  }
  return json(200, { ok: true, duplicate: false, order: res.order, checkout: chk.checkout, order_status: orderStatus })
}

/** 购物车合并下单：多商品 items[] + 可选优惠码/地区运费。 */
async function cartOrder(runtime, rawBody, clientIp = null, headers = {}) {
  const L = runtime.ledger
  if (!L) return json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂不营业' })
  let body = {}
  if (rawBody) {
    try {
      body = JSON.parse(rawBody)
    } catch {
      return json(400, { ok: false, code: 'BAD_BODY', message: '请求体必须是 JSON' })
    }
  }
  const headerToken = typeof headers?.['x-card-token'] === 'string' ? headers['x-card-token'].trim() : ''
  const bodyToken = typeof body?.card_token === 'string' ? body.card_token.trim() : ''
  if (!verifyCardToken(runtime.secret, '__cart__', bodyToken || headerToken).ok) {
    return json(403, { ok: false, code: 'CARD_TOKEN_INVALID', message: '购物车凭证已失效，请刷新店铺页重试' })
  }
  if (!Array.isArray(body?.items) || body.items.length === 0) {
    return json(400, { ok: false, code: 'BAD_BODY', message: 'items 不能为空' })
  }
  const ipHash = clientIp ? ipHashOf(runtime.secret, clientIp) : null
  if (ipHash) {
    const MAX_OPEN_ORDERS_PER_IP = 5
    const openForIp = L.collections.orders.filter(
      (o) =>
        o.buyer?.ip_hash === ipHash &&
        (o.status === 'created' || o.status === 'draft') &&
        !L.isExpiredUnpaid(o),
    )
    if (openForIp.length >= MAX_OPEN_ORDERS_PER_IP) {
      return json(429, {
        ok: false,
        code: 'TOO_MANY_OPEN_ORDERS',
        message: `当前有 ${openForIp.length} 笔未支付订单，请先完成支付或等待超时释放后再下单`,
        details: { open_orders: openForIp.length, limit: MAX_OPEN_ORDERS_PER_IP },
      })
    }
    const requestedIds = [...new Set(body.items.map((x) => x?.item_id).filter(Boolean))]
    for (const itemId of requestedIds) {
      const openForItem = openForIp.filter((o) =>
        Array.isArray(o.items) && o.items.length > 0
          ? o.items.some((line) => line?.item_id === itemId)
          : o.item_id === itemId,
      ).length
      if (openForItem >= MAX_OPEN_ORDERS_PER_ITEM) {
        return json(429, {
          ok: false,
          code: 'TOO_MANY_OPEN_ORDERS',
          message: `商品 ${itemId} 已有 ${openForItem} 笔未支付订单，请先完成支付或等待超时释放后再下`,
          details: { item_id: itemId, open_orders: openForItem, limit: MAX_OPEN_ORDERS_PER_ITEM },
        })
      }
    }
  }
  const clientOrderId =
    typeof body?.client_order_id === 'string' && body.client_order_id.trim() !== ''
      ? body.client_order_id.trim()
      : `cart_${randomBytes(8).toString('hex')}`
  const buyer = {
    contact: typeof body?.contact === 'string' && body.contact.trim() !== '' ? body.contact.trim() : null,
    via: 'storefront_cart',
    ...(ipHash ? { ip_hash: ipHash } : {}),
  }
  const res = L.createOrder({
    client_order_id: clientOrderId,
    items: body.items,
    coupon_code: typeof body?.coupon_code === 'string' && body.coupon_code.trim() ? body.coupon_code.trim() : undefined,
    shipping_region: typeof body?.shipping_region === 'string' && body.shipping_region.trim() ? body.shipping_region.trim() : undefined,
    invoice: body?.invoice ?? undefined,
    contract_ref: typeof body?.contract_ref === 'string' && body.contract_ref.trim() ? body.contract_ref.trim() : undefined,
    buyer,
    channel: 'human',
  })
  if (!res.ok) return json(400, res)
  const orderStatus = {
    url: `${API_PATH}/cards/orders/${encodeURIComponent(res.order.order_id)}`,
    html_url: `${SHOP_PATH}/orders/${encodeURIComponent(res.order.order_id)}`,
    token: signOrderStatusToken(runtime.secret, res.order.order_id),
    note: 'GET 该地址并带上 token 查询订单与履约状态；只对本单生效，7 天有效',
  }
  if (res.duplicate) {
    const existing = L.collections.checkouts.find((c) => c.order_id === res.order.order_id) ?? null
    return json(200, { ok: true, duplicate: true, order: res.order, checkout: existing, order_status: orderStatus })
  }
  const chk = L.createCheckout({ order_id: res.order.order_id })
  if (!chk.ok) return json(400, chk)
  const rail = (runtime.merchant?.payments?.rails ?? []).find((r) => r.rail_id === chk.checkout.rail_id)
  if (rail && (rail.kind === 'alipay_aipay' || rail.kind === 'wechat_aipay') && rail.config?.bridge_url) {
    try {
      const bridgeUrl = String(rail.config.bridge_url).replace(/\/+$/, '')
      const bridgeToken = rail.config.bridge_token_ref && String(rail.config.bridge_token_ref).startsWith('env://')
        ? process.env[String(rail.config.bridge_token_ref).slice('env://'.length)]
        : null
      const bRes = await fetch(`${bridgeUrl}/prepay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(bridgeToken ? { authorization: `Bearer ${bridgeToken}` } : {}) },
        body: JSON.stringify({ order: res.order, checkout: chk.checkout }),
        signal: AbortSignal.timeout(6000),
      })
      const bData = await bRes.json().catch(() => null)
      if (bRes.ok && bData?.ok) {
        const kp = chk.checkout.payload?.kind_payload ?? {}
        if (bData.prepay_id) kp.prepay_id = bData.prepay_id
        if (bData.payment_link) kp.payment_link = bData.payment_link
        if (bData.code_url) kp.code_url = bData.code_url
        chk.checkout.payload = { ...chk.checkout.payload, kind_payload: kp }
        L.save()
      }
    } catch { /* 桥接器不可达时不阻断建单 */ }
  }
  return json(200, { ok: true, duplicate: false, order: res.order, checkout: chk.checkout, order_status: orderStatus })
}

const IMAGE_MIME_MAP = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}
const EXT_MIME_MAP = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
const MAX_UPLOAD_BYTES = 700 * 1024

function matchesImageMagic(buf, mime) {
  if (buf.length < 12) return false
  if (mime === 'image/png') return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  if (mime === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  if (mime === 'image/gif') return buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
  if (mime === 'image/webp') return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  return false
}

function bridgeTokenFor(rail) {
  const ref = rail?.config?.bridge_token_ref
  return typeof ref === 'string' && ref.startsWith('env://') ? process.env[ref.slice('env://'.length)] ?? null : null
}

function hasDirectKey(rail) {
  const ref = rail?.config?.private_key_ref
  return typeof ref === 'string' && ref.startsWith('env://') && Boolean(process.env[ref.slice('env://'.length)])
}

async function runChannelRefund({ rail, checkout, order, refund }) {
  const bridgeUrl = rail?.config?.bridge_url ? String(rail.config.bridge_url).replace(/\/+$/, '') : null
  const outNo = refund.refund_id
  if (bridgeUrl) {
    const token = bridgeTokenFor(rail)
    const body = rail.kind === 'alipay_aipay'
      ? { checkout_id: checkout.checkout_id, refund_amount: refund.amount, out_request_no: outNo, refund_reason: refund.reason ?? undefined }
      : { checkout_id: checkout.checkout_id, out_refund_no: outNo, refund_amount: refund.amount, total_amount: order.total, reason: refund.reason ?? undefined }
    const res = await fetch(`${bridgeUrl}/refund`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })
    const data = await res.json().catch(() => ({ ok: false, status: 'failed', message: `桥接器返回 HTTP ${res.status}` }))
    return { ...data, via: 'bridge', rail_kind: rail.kind, out_request_no: outNo }
  }
  if (rail.kind === 'alipay_aipay') {
    const r = await alipayRequestRefund({
      rail,
      checkoutId: checkout.checkout_id,
      refundAmount: refund.amount,
      outRequestNo: outNo,
      refundReason: refund.reason ?? null,
    })
    return { ...r, via: 'direct', rail_kind: rail.kind }
  }
  const r = await wechatRequestRefund({
    rail,
    checkoutId: checkout.checkout_id,
    outRefundNo: outNo,
    refundAmount: refund.amount,
    totalAmount: order.total,
    reason: refund.reason ?? null,
  })
  return { ...r, via: 'direct', rail_kind: rail.kind }
}

async function runChannelRefundQuery({ rail, checkout, refund }) {
  const bridgeUrl = rail?.config?.bridge_url ? String(rail.config.bridge_url).replace(/\/+$/, '') : null
  const outNo = refund.channel_refund?.out_request_no ?? refund.channel_refund?.out_refund_no ?? refund.refund_id
  if (bridgeUrl) {
    const token = bridgeTokenFor(rail)
    const body = rail.kind === 'alipay_aipay'
      ? { checkout_id: checkout.checkout_id, out_request_no: outNo }
      : { out_refund_no: outNo }
    const res = await fetch(`${bridgeUrl}/refund/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })
    const data = await res.json().catch(() => ({ ok: false, status: 'failed', message: `桥接器返回 HTTP ${res.status}` }))
    return { ...data, via: 'bridge', rail_kind: rail.kind, out_request_no: outNo }
  }
  if (rail.kind === 'alipay_aipay') {
    const r = await alipayQueryRefund({ rail, checkoutId: checkout.checkout_id, outRequestNo: outNo })
    return { ...r, via: 'direct', rail_kind: rail.kind }
  }
  const r = await wechatQueryRefund({ rail, outRefundNo: outNo })
  return { ...r, via: 'direct', rail_kind: rail.kind }
}

/**
 * 热刷新：重读 merchant.json 并按新档案重建账本（不重启插件）。
 * 实现在 runtime（appendCatalogItem 也要用），这里只做转发保持旧引用可用。
 */
/** CSV 单元格转义与公式注入防护（防 Excel 打开 CSV 时执行 =/+/-/@ 公式）。 */
function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

function toCsv(headers, rowsList) {
  const lines = [headers.map(csvCell).join(',')]
  for (const row of rowsList) lines.push(row.map(csvCell).join(','))
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

function inDateRange(ts, from, to) {
  const day = typeof ts === 'string' ? ts.slice(0, 10) : ''
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from) && (!day || day < from)) return false
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to) && (!day || day > to)) return false
  return true
}

function csvResponse(filename, csvBody) {
  return {
    status: 200,
    contentType: 'text/csv; charset=utf-8',
    headers: {
      'content-disposition': `attachment; filename="${filename}"`,
      'x-content-type-options': 'nosniff',
    },
    body: csvBody,
  }
}

/** 支付宝密钥与环境一键体检（绝不返回私钥/公钥原文）。 */
async function runAlipaySelfTest(runtime) {
  const mch = runtime.merchant
  const rail = (mch?.payments?.rails ?? []).find((r) => r?.kind === 'alipay_aipay')
  if (!rail) {
    return json(400, { ok: false, code: 'ALIPAY_NOT_CONFIGURED', message: '尚未配置支付宝 AI 付（alipay_aipay）轨道' })
  }
  const cfg = alipayConfigOf(rail)
  const checks = []
  const warnings = []

  checks.push({ id: 'app_id', label: '应用 APPID', ok: Boolean(cfg.app_id), detail: cfg.app_id ? `已配置（${cfg.app_id}）` : '缺少 app_id' })

  let privateOk = false
  if (!cfg.private_key_ref) {
    checks.push({ id: 'private_key', label: '应用私钥（env://）', ok: false, detail: '缺少 private_key_ref' })
  } else {
    try {
      const priv = resolveSecretRef(cfg.private_key_ref)
      const sig = signAlipayParams({ app_id: cfg.app_id ?? '0', test: '1' }, priv)
      privateOk = typeof sig === 'string' && sig.length > 0
      checks.push({ id: 'private_key', label: '应用私钥（RSA2 签名自验）', ok: privateOk, detail: `${cfg.private_key_ref} 可正常完成 RSA2 签名` })
    } catch (err) {
      checks.push({ id: 'private_key', label: '应用私钥（RSA2 签名自验）', ok: false, detail: `解析或签名失败：${err.message}` })
    }
  }

  let publicOk = false
  if (!cfg.alipay_public_key_ref) {
    checks.push({ id: 'alipay_public_key', label: '支付宝公钥（env://）', ok: false, detail: '缺少 alipay_public_key_ref' })
  } else {
    try {
      const pub = resolveSecretRef(cfg.alipay_public_key_ref)
      const keyObj = createPublicKey(pub)
      publicOk = keyObj.asymmetricKeyType === 'rsa'
      checks.push({
        id: 'alipay_public_key',
        label: '支付宝公钥（RSA 格式校验）',
        ok: publicOk,
        detail: publicOk ? `${cfg.alipay_public_key_ref} 为有效 RSA 公钥` : `密钥类型异常：${keyObj.asymmetricKeyType}`,
      })
    } catch (err) {
      checks.push({ id: 'alipay_public_key', label: '支付宝公钥（RSA 格式校验）', ok: false, detail: `解析失败：${err.message}` })
    }
  }

  const hasNotify = Boolean(cfg.notify_url)
  const notifyHttps = hasNotify && /^https:\/\//i.test(cfg.notify_url)
  checks.push({
    id: 'notify_url',
    label: '异步通知地址 notify_url',
    ok: hasNotify,
    detail: !hasNotify ? '缺少 notify_url' : notifyHttps ? cfg.notify_url : `${cfg.notify_url}（非 HTTPS，生产回调将失败）`,
  })
  if (hasNotify && !notifyHttps) warnings.push('notify_url 未使用 HTTPS；正式环境支付宝仅回调公网 HTTPS 地址。')
  if (cfg.sandbox) warnings.push('当前使用开放平台沙箱网关（仅用于 Vibe Pay 联调，沙箱通过不代表具备正式上线条件）。')

  const publicBase = typeof mch?.dsh?.agent?.public_base_url === 'string' && mch.dsh.agent.public_base_url.trim()
    ? mch.dsh.agent.public_base_url.trim().replace(/\/+$/, '')
    : null
  const effReturn =
    cfg.return_url === false || cfg.return_url === 'none'
      ? null
      : (cfg.return_url ?? (publicBase ? `${publicBase}${API_PATH}${ALIPAY_RETURN_PATH}` : null))
  checks.push({
    id: 'return_url',
    label: '同步回跳地址 return_url',
    ok: true,
    detail: cfg.return_url === false || cfg.return_url === 'none' ? '已显式关闭同步回跳' : (effReturn ?? '未配置公网地址（配置后自动指向本店中性结果页）'),
  })

  let samplePaymentLink = null
  if (cfg.app_id && privateOk && hasNotify) {
    try {
      const built = buildAlipayPagePayUrl({
        rail,
        merchant: mch,
        order: { order_id: 'ord_selftest' },
        checkout: { checkout_id: `chk_selftest_${Date.now()}`, amount: '0.01' },
        returnUrl: effReturn ?? false,
      })
      samplePaymentLink = built.url
    } catch (err) {
      warnings.push(`未能生成 0.01 元测试支付链接：${err.message}`)
    }
  }

  const ok = checks.every((c) => c.ok)
  return json(200, {
    ok,
    sandbox: cfg.sandbox === true,
    gateway: cfg.gateway,
    checks,
    warnings,
    sample_payment_link: samplePaymentLink,
  })
}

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

export const WECHAT_GUIDE = {
  product: '微信支付（API v3 Native 扫码）',
  console_url: 'https://pay.weixin.qq.com/',
  docs_url: 'https://pay.weixin.qq.com/doc/v3/merchant/4035576711',
  requirements: [
    '已开通微信支付商户号（mchid）并绑定已认证公众号/小程序/移动应用（appid）',
    '申请商户 API 证书，获取证书序列号（serial_no）与商户私钥 PEM（WECHAT_PRIVATE_KEY）',
    '设置 32 字节 APIv3 密钥（WECHAT_APIV3_KEY）并下载微信支付平台证书/公钥（WECHAT_PLATFORM_CERT）',
    '准备公网 HTTPS 异步通知地址 notify_url（指向本店 /webhook/payments 或 bridge-wechat）',
  ],
  steps: [
    '在微信支付商户平台开通 Native 支付产品，拿到 mchid / appid / serial_no',
    '把商户私钥、APIv3 密钥、平台公钥写入环境变量（不要写进 merchant.json）',
    '在本页展开微信支付配置并保存；需要下单直接返回二维码时部署 extensions/bridge-wechat 并填 bridge_url',
    '使用一笔小额订单实测回调验签解密与自动入账',
  ],
}

function railRow(r) {
  const cfg = r?.config ?? {}
  const missing =
    r?.kind === 'alipay_aipay'
      ? ['app_id', 'private_key_ref', 'alipay_public_key_ref', 'notify_url'].filter((k) => !cfg[k])
      : r?.kind === 'wechat_aipay'
        ? ['mchid', 'appid', 'serial_no', 'private_key_ref', 'apiv3_key_ref', 'platform_cert_ref', 'notify_url'].filter((k) => !cfg[k])
        : []
  const envChecks = [cfg.private_key_ref, cfg.alipay_public_key_ref, cfg.apiv3_key_ref, cfg.platform_cert_ref, cfg.bridge_token_ref]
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
    mchid: cfg.mchid ?? null,
    appid: cfg.appid ?? null,
    serial_no: cfg.serial_no ?? null,
    notify_url: cfg.notify_url ?? null,
    return_url: cfg.return_url ?? null,
    sandbox: cfg.sandbox === true,
    seller_id: cfg.seller_id ?? null,
    bridge_url: cfg.bridge_url ?? null,
    private_key_ref: cfg.private_key_ref ?? null,
    alipay_public_key_ref: cfg.alipay_public_key_ref ?? null,
    apiv3_key_ref: cfg.apiv3_key_ref ?? null,
    platform_cert_ref: cfg.platform_cert_ref ?? null,
    bridge_token_ref: cfg.bridge_token_ref ?? null,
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
  const wechat = rails.find((r) => r.kind === 'wechat_aipay') ?? null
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
  const authCfg = authConfigOf(mch)
  const mkBase = (path) => (publicBase ? `${publicBase.replace(/\/+$/, '')}${path}` : path)
  const endpoints = {
    storefront: mkBase(SHOP_PATH),
    catalog_json: mkBase(`${API_PATH}/cards/catalog.json`),
    agent_card: mkBase('/.well-known/agent-card.json'),
    utp_profile: mkBase('/.well-known/utp'),
    agent_description: mkBase(AGENT_DESCRIPTION_PATH),
    acs: mkBase(ACS_PATH),
    act_profile: mkBase(ACT_PROFILE_PATH),
    a2a: mkBase(A2A_PATH),
    mcp: mkBase(MCP_PATH),
    utp_rest: mkBase(UTP_REST_PREFIX),
    webhook: mkBase('/webhook/payments'),
    alipay_return: mkBase(SHOP_PAYMENT_RETURN_PATH),
  }
  return {
    env,
    mode: runtime.mode,
    steps,
    catalog_count: catalog.length,
    rails,
    alipay,
    alipay_guide: ALIPAY_GUIDE,
    wechat,
    wechat_guide: WECHAT_GUIDE,
    notify_url_suggestion: publicBase ? `${publicBase.replace(/\/+$/, '')}/webhook/payments` : null,
    return_url_suggestion: publicBase ? `${publicBase.replace(/\/+$/, '')}${SHOP_PAYMENT_RETURN_PATH}` : null,
    public_base_url: publicBase,
    service_endpoint: serviceEndpoint,
    mcp_enabled: mch?.dsh?.mcp?.enabled === true,
    auth: {
      admin_token_configured: Boolean(authCfg.adminToken),
      write_key_configured: Boolean(authCfg.apiKey),
    },
    endpoints,
    market: {
      config: marketConfig(mch),
      status: marketStatus(runtime.config.dataDir),
    },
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
    delivery_url: i.delivery_url ?? null,
    image_url: i.image_url ?? null,
    description: i.description ?? null,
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
      item_fulfillment: item?.fulfillment ?? null,
      items: Array.isArray(o.items) ? o.items : null,
      quantity: o.quantity,
      subtotal: o.subtotal ?? o.total,
      discount: o.discount ?? '0.00',
      coupon: o.coupon ?? null,
      shipping_fee: o.shipping_fee ?? '0.00',
      shipping_region: o.shipping_region ?? null,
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
      delivery: dlv
        ? {
            delivery_id: dlv.delivery_id,
            mode: dlv.mode,
            status: dlv.status,
            redemptions: dlv.redemptions,
            carrier: dlv.carrier ?? null,
            tracking_no: dlv.tracking_no ?? null,
            tracking_status: dlv.tracking_status ?? null,
            proof_of_delivery: dlv.proof_of_delivery ?? null,
            rejection: dlv.rejection ?? null,
          }
        : null,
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
  const items = rows(L.collections.refunds).map((r) => {
    const chk = L.collections.checkouts.find((c) => c.order_id === r.order_id) ?? null
    const rail = chk ? (runtime.merchant?.payments?.rails ?? []).find((x) => x.rail_id === chk.rail_id) ?? null : null
    const canChannelRefund = Boolean(
      rail &&
        (rail.kind === 'alipay_aipay' || rail.kind === 'wechat_aipay') &&
        (rail.config?.bridge_url || hasDirectKey(rail)),
    )
    return {
      refund_id: r.refund_id,
      client_refund_id: r.client_refund_id,
      order_id: r.order_id,
      amount: r.amount,
      currency: r.currency,
      reason: r.reason ?? null,
      status: r.status,
      approval_required: r.approval_required ?? false,
      actor: r.actor ?? null,
      rail_kind: chk?.kind ?? null,
      can_channel_refund: canChannelRefund,
      channel_refund: r.channel_refund ?? null,
      created_at: r.created_at,
      processed_at: r.processed_at ?? null,
    }
  })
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
    resolution: t.resolution ?? null,
    closed_at: t.closed_at ?? null,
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
    tracking_status: d.tracking_status ?? null,
    tracking_url: d.tracking_url ?? null,
    tracking_events: Array.isArray(d.tracking_events) ? d.tracking_events : [],
    proof_of_delivery: d.proof_of_delivery ?? null,
    rejection: d.rejection ?? null,
    created_at: d.created_at,
    updated_at: d.updated_at ?? null,
  }))
  return { ok: true, count: items.length, items }
}

function disputesView(runtime) {
  const L = runtime.ledger
  if (!L) return { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，请先初始化', items: [] }
  const items = rows(L.collections.disputes).map((d) => ({
    dispute_id: d.dispute_id,
    order_id: d.order_id,
    reason: d.reason ?? null,
    claim_amount: d.claim_amount ?? null,
    status: d.status,
    ruling: d.ruling ?? null,
    resolution: d.resolution ?? null,
    compensation_amount: d.compensation_amount ?? null,
    note: d.note ?? null,
    raised_at: d.raised_at ?? null,
    closed_at: d.closed_at ?? null,
    evidence_count: d.evidence_bundle?.item_count ?? (Array.isArray(d.evidence_items) ? d.evidence_items.length : 0),
    bundle_id: d.evidence_bundle?.bundle_id ?? null,
    bundle_hash: d.evidence_bundle?.bundle_hash ?? null,
    history: Array.isArray(d.history) ? d.history : [],
  }))
  return { ok: true, count: items.length, items }
}

function settingsView(runtime) {
  const L2 = runtime.ledger
  if (!L2) return { ok: true, mode: 'bootstrap', merchantFile: runtime.config.merchantFile }
  const mch = L2.merchant
  const authCfg = authConfigOf(mch)
  const autoCfg = autonomyConfig(mch)
  return {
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
    autonomy: {
      auto_refund_max: fromCents(autoCfg.requestedAutoRefundMaxCents),
      effective_auto_refund_max: fromCents(autoCfg.autoRefundMaxCents),
      hard_limit: fromCents(autoCfg.hardLimitCents),
      notify_webhook_url: mch.dsh?.autonomy?.notify_webhook_url ?? null,
      notify_webhook_configured: Boolean(autoCfg.notifyWebhookUrl),
      notify_events: autoCfg.notifyEvents,
      available_events: NOTIFY_EVENTS,
    },
    mcp: { enabled: mch.dsh?.mcp?.enabled === true, path: MCP_PATH },
    utp: { enabled: mch.utp?.enabled !== false, path: UTP_REST_PREFIX },
    identity: identityView(mch),
    b2b: {
      invoice_enabled: Boolean(mch.b2b?.invoice?.enabled),
      bank_transfer_enabled: Boolean(mch.b2b?.bank_transfer?.enabled),
      contract_required_above: mch.b2b?.contract?.required_above ?? null,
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
      admin_token_configured: Boolean(authCfg.adminToken),
      write_key_configured: Boolean(authCfg.apiKey),
      require_read_auth: authCfg.requireReadAuth,
      require_agent_identity: authCfg.requireAgentIdentity,
      require_agent_credential: authCfg.requireAgentCredential,
    },
    market: mch.market ?? null,
    promotions: mch.promotions ?? { coupons: [] },
    shipping: mch.shipping ?? null,
  }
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

/** 支付宝 Vibe Pay 同步回跳结果页（中性安全展示，绝不把回跳参数当成付款成功依据）。 */
function renderAlipayReturnHtml({ outTradeNo, tradeNo, totalAmount, signatureState, order, merchant }) {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const shopName = merchant?.merchant?.name ?? '智能体商店'
  const isPaid = order && (order.status === 'paid' || order.status === 'completed')
  const title = !outTradeNo
    ? '支付结果查询'
    : isPaid
      ? '支付已确认'
      : '等待服务端确认付款结果'
  const badge = !outTradeNo
    ? ''
    : isPaid
      ? '<span class="pill ok">已入账</span>'
      : signatureState === 'invalid'
        ? '<span class="pill bad">回跳验签未通过</span>'
        : '<span class="pill warn">待确认</span>'
  const detail = !outTradeNo
    ? '<p class="meta">当前访问未携带订单参数。如已完成付款，请返回原下单页查看订单进度或联系商家客服。</p>'
    : `<div class="rows">
        <div class="row"><span>商户收款单号</span><b>${esc(outTradeNo)}</b></div>
        ${tradeNo ? `<div class="row"><span>支付宝交易号</span><b>${esc(tradeNo)}</b></div>` : ''}
        ${totalAmount ? `<div class="row"><span>回跳金额</span><b>${esc(totalAmount)} CNY</b></div>` : ''}
        ${order ? `<div class="row"><span>订单状态</span><b>${esc(order.status)}</b></div>` : ''}
        <div class="row"><span>回跳签名状态</span><b>${esc(signatureState === 'verified' ? '验签通过（仅供参考）' : signatureState === 'invalid' ? '验签失败' : '未验签')}</b></div>
      </div>
      <p class="meta" style="margin-top:14px">${
        isPaid
          ? '服务端已确认该笔订单入账，商家将按订单履约交付。'
          : '提示：同步回跳页面仅表示支付流程结束，不作为付款成功依据；系统以验签后的服务端异步通知或主动查单结果为准。'
      }</p>`
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} · ${esc(shopName)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;background:#f4f6fa;color:#1a2233;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px}
.card{background:#fff;border:1px solid #e6e9f0;border-radius:16px;padding:26px;max-width:460px;width:100%;box-shadow:0 6px 24px rgba(20,32,72,.06)}
.head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px}
.shop{font-size:12.5px;color:#3b62f6;font-weight:600;margin-bottom:6px}
h1{font-size:19px}
.pill{font-size:11.5px;font-weight:600;padding:3px 9px;border-radius:999px;white-space:nowrap}
.pill.ok{background:#e8f7ee;color:#1a7f37}.pill.warn{background:#fff7e6;color:#ad6800}.pill.bad{background:#fff1f0;color:#cf1322}
.rows{border-top:1px solid #eef0f4;margin-top:10px;padding-top:10px}
.row{display:flex;justify-content:space-between;gap:12px;padding:4px 0;font-size:13px}
.row span{color:#6b7280}.row b{text-align:right;word-break:break-all}
.meta{font-size:12.5px;color:#5b6472;line-height:1.65}
.btn{display:block;text-align:center;background:#1a2233;color:#fff;text-decoration:none;padding:11px;border-radius:10px;font-weight:600;margin-top:18px}
</style></head>
<body><main class="card">
  <div class="shop">${esc(shopName)}</div>
  <div class="head"><h1>${esc(title)}</h1>${badge}</div>
  ${detail}
  <a class="btn" href="${esc(SHOP_PATH)}">返回店铺</a>
</main></body></html>`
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
    if (m === 'GET' && p === '/disputes') return json(200, disputesView(runtime))

    // 支付宝 Vibe Pay 同步回跳结果页（只读中性展示，绝不以回跳参数作为付款成功依据）
    if (m === 'GET' && p === ALIPAY_RETURN_PATH) {
      const outTradeNo = typeof query?.out_trade_no === 'string' && query.out_trade_no.trim() ? query.out_trade_no.trim() : null
      const tradeNo = typeof query?.trade_no === 'string' && query.trade_no.trim() ? query.trade_no.trim() : null
      const totalAmount = typeof query?.total_amount === 'string' && query.total_amount.trim() ? query.total_amount.trim() : null
      const L = runtime.ledger
      const chk = L && outTradeNo ? L.collections.checkouts.find((c) => c.checkout_id === outTradeNo) ?? null : null
      const order = L && chk ? L.collections.orders.find((o) => o.order_id === chk.order_id) ?? null : null
      let signatureState = 'unchecked'
      if (query?.sign) {
        const rail = (runtime.merchant?.payments?.rails ?? []).find((r) => r.kind === 'alipay_aipay')
        if (rail?.config?.alipay_public_key_ref) {
          try {
            const pub = resolveSecretRef(rail.config.alipay_public_key_ref)
            signatureState = verifyAlipayNotify(query, pub).ok ? 'verified' : 'invalid'
          } catch {
            signatureState = 'unchecked'
          }
        }
      }
      return html(
        200,
        renderAlipayReturnHtml({
          outTradeNo,
          tradeNo,
          totalAmount,
          signatureState,
          order: order ? { order_id: order.order_id, status: order.status, total: order.total, currency: order.currency } : null,
          merchant: runtime.merchant,
        }),
      )
    }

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
      const mch = runtime.ledger.merchant
      const cards = mch.catalog.map((i) => buildProductCard(mch, i, { basePath: API_PATH, availableStock: runtime.ledger.availableStock(i) }))
      return html(
        200,
        renderStorefrontHtml(mch, cards, {
          cartOrderEndpoint: `${API_PATH}/cards/cart/order`,
          cartQuoteEndpoint: `${API_PATH}/cards/quote`,
          cartToken: signCardToken(runtime.secret, '__cart__'),
          hasCoupons: Array.isArray(mch.promotions?.coupons) && mch.promotions.coupons.some((c) => c?.active !== false),
          hasShipping: Boolean(mch.shipping && (mch.shipping.default_fee || (Array.isArray(mch.shipping.regions) && mch.shipping.regions.length > 0))),
          ...(query?._clean === '1' ? { cardLinkPrefix: `${SHOP_PATH}/`, cardLinkSuffix: '' } : {}),
        }),
      )
    }
    if (m === 'GET' && /^\/media\/img_[a-f0-9]{16}\.(png|jpe?g|webp|gif)$/i.test(p)) {
      const filename = p.slice('/media/'.length)
      const ext = filename.split('.').pop().toLowerCase()
      const filePath = join(runtime.config.dataDir, 'media', filename)
      try {
        const buf = readFileSync(filePath)
        return {
          status: 200,
          contentType: EXT_MIME_MAP[ext] ?? 'application/octet-stream',
          headers: { 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=86400' },
          body: buf,
        }
      } catch {
        return json(404, { ok: false, code: 'NOT_FOUND', message: '图片不存在' })
      }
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
    // 公开只读实时算价（商品卡与购物车输入优惠码/规格/地区时调用，不写账本、不涉隐私）
    if (m === 'POST' && p === '/cards/quote') {
      const L = runtime.ledger
      if (!L) return json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂不营业' })
      let parsed = {}
      try { parsed = body ? JSON.parse(body) : {} } catch { return json(400, { ok: false, code: 'BAD_BODY', message: '请求体必须是 JSON' }) }
      const q = L.calculateQuote({
        item_id: parsed?.item_id,
        quantity: Number.isInteger(parsed?.quantity) ? parsed.quantity : 1,
        variant_id: parsed?.variant_id ?? undefined,
        items: Array.isArray(parsed?.items) ? parsed.items : null,
        coupon_code: typeof parsed?.coupon_code === 'string' && parsed.coupon_code.trim() ? parsed.coupon_code.trim() : null,
        shipping_region: typeof parsed?.shipping_region === 'string' && parsed.shipping_region.trim() ? parsed.shipping_region.trim() : null,
      })
      return json(q.ok ? 200 : 400, q)
    }
    if (m === 'POST' && p === '/cards/cart/order') {
      return await cartOrder(runtime, body, clientIp, headers)
    }
    if (m === 'POST' && p.startsWith('/cards/') && p.endsWith('/order')) {
      return await cardOrder(runtime, decodeURIComponent(p.slice('/cards/'.length, -'/order'.length)), body, clientIp, headers)
    }
    // 买家自助申请退款（仅建申请进商家审批队列，绝不自动出账）
    if (m === 'POST' && /^\/cards\/orders\/[^/]+\/refund$/.test(p)) {
      const orderId = decodeURIComponent(p.split('/')[3])
      let parsed = {}
      try { parsed = body ? JSON.parse(body) : {} } catch { return json(400, { ok: false, code: 'BAD_BODY', message: '请求体必须是 JSON' }) }
      const orderToken = parsed?.token ?? headers['x-order-token'] ?? headers['X-Order-Token']
      if (!verifyOrderStatusToken(runtime.secret, orderId, orderToken).ok) {
        return json(403, { ok: false, code: 'ORDER_TOKEN_INVALID', message: '订单凭证无效或已过期' })
      }
      const L = runtime.ledger
      if (!L) return json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂不营业' })
      const got = L.getOrder({ order_id: orderId })
      if (!got.ok) return json(404, got)
      const r = L.requestRefund({
        order_id: orderId,
        amount: parsed?.amount ?? got.order.total,
        reason: typeof parsed?.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : '买家自助申请退款',
        client_refund_id: typeof parsed?.client_refund_id === 'string' && parsed.client_refund_id.trim()
          ? parsed.client_refund_id.trim()
          : `brf_${orderId}`,
        actor: 'buyer',
      })
      if (r.ok && !r.duplicate) {
        await notifyMerchant(runtime, {
          type: 'refund.requested',
          level: 'warn',
          title: '买家申请退款',
          body: `订单 ${orderId} 申请退款 ${r.refund?.amount ?? ''}，请在售后中审批。`,
          ref: r.refund?.refund_id,
        }, log)
      }
      return json(r.ok ? 200 : 400, r)
    }
    // 买家自查订单：支持 HTML 进度页（.html）与 JSON 摘要；只读、凭本单 token 校验
    if (m === 'GET' && p.startsWith('/cards/orders/')) {
      const rawId = decodeURIComponent(p.slice('/cards/orders/'.length))
      const wantHtml = rawId.endsWith('.html')
      const orderId = wantHtml ? rawId.slice(0, -'.html'.length) : rawId
      const orderToken = query?.token ?? headers['x-order-token'] ?? headers['X-Order-Token']
      if (!verifyOrderStatusToken(runtime.secret, orderId, orderToken).ok) {
        return wantHtml
          ? html(403, renderDownloadPage({ error: '订单查询凭证无效或已过期，请从原下单页面重新打开。' }))
          : json(403, { ok: false, code: 'ORDER_TOKEN_INVALID', message: '查询凭证无效或已过期，请重新下单获取' })
      }
      const L = runtime.ledger
      if (!L) return json(409, { ok: false, code: 'BOOTSTRAP', message: '商家档案缺失，店铺暂不营业' })
      const got = L.getOrder({ order_id: orderId })
      if (!got.ok) return json(404, got)
      const o = got.order
      const item = L.merchant.catalog.find((i) => i.item_id === o.item_id)
      const checkout = L.collections.checkouts.find((c) => c.order_id === orderId) ?? null
      const delivery = L.collections.deliveries.find((d) => d.order_id === orderId) ?? null
      if (wantHtml) {
        const dlUrl = delivery?.token ? buildDownloadUrl(L.merchant, delivery.token)?.url ?? `${API_PATH}${DOWNLOAD_PATH}?token=${encodeURIComponent(delivery.token)}` : null
        return html(
          200,
          renderOrderStatusHtml({
            order: {
              order_id: o.order_id,
              status: o.status,
              total: o.total,
              currency: o.currency,
              quantity: o.quantity,
              item: { item_id: o.item_id, name: item?.name ?? null },
            },
            payment: checkout ? { checkout_id: checkout.checkout_id, status: checkout.status, paid_at: checkout.paid_at ?? null } : null,
            delivery,
            merchant: L.merchant,
            downloadUrl: dlUrl,
            refundEndpoint: `${API_PATH}/cards/orders/${encodeURIComponent(orderId)}/refund`,
            orderToken,
          }),
        )
      }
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
        const isClean = query?._clean === '1'
        return html(
          200,
          renderProductCardPage(card, {
            orderEndpoint: isClean ? `${API_PATH}/cards/${encodeURIComponent(itemId)}/order` : `${encodeURIComponent(itemId)}/order`,
            quoteEndpoint: isClean ? `${API_PATH}/cards/quote` : 'quote',
            orderToken,
          }),
        )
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

    // 修改商品（改价、补货/不限量、上下架、数字文件地址、描述）
    if ((m === 'PATCH' || m === 'POST') && /^\/catalog\/items\/[^/]+$/.test(p)) {
      const b = parseBody()
      if (!b.ok) return b.response
      const itemId = decodeURIComponent(p.slice('/catalog/items/'.length))
      const r = runtime.updateCatalogItem(itemId, b.value)
      return json(r.ok ? 200 : r.code === 'UNKNOWN_ITEM' ? 404 : 400, r)
    }

    // 上传商品主图（管理面，魔数校验 + 700KB 上限）
    if (m === 'POST' && p === '/catalog/upload-image') {
      const b = parseBody()
      if (!b.ok) return b.response
      const mime = String(b.value?.content_type ?? '').trim().toLowerCase()
      const ext = IMAGE_MIME_MAP[mime]
      if (!ext) {
        return json(400, { ok: false, code: 'INVALID_IMAGE_TYPE', message: '仅支持 PNG / JPEG / WebP / GIF 图片' })
      }
      const rawB64 = String(b.value?.data_base64 ?? '').trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '')
      if (!rawB64) return json(400, { ok: false, code: 'EMPTY_IMAGE', message: '缺少图片内容 data_base64' })
      const buf = Buffer.from(rawB64, 'base64')
      if (buf.length === 0 || buf.length > MAX_UPLOAD_BYTES) {
        return json(400, { ok: false, code: 'IMAGE_TOO_LARGE', message: `图片大小需在 1B–${Math.round(MAX_UPLOAD_BYTES / 1024)}KB 之间` })
      }
      if (!matchesImageMagic(buf, mime)) {
        return json(400, { ok: false, code: 'INVALID_IMAGE_CONTENT', message: '文件内容与声明的图片类型不匹配' })
      }
      const mediaDir = join(runtime.config.dataDir, 'media')
      mkdirSync(mediaDir, { recursive: true })
      const filename = `img_${randomBytes(8).toString('hex')}.${ext}`
      writeFileSync(join(mediaDir, filename), buf)
      const url = `${API_PATH}/media/${filename}`
      const publicBase = runtime.merchant?.dsh?.agent?.public_base_url?.replace?.(/\/+$/, '')
      return json(200, { ok: true, filename, size: buf.length, url, public_url: publicBase ? `${publicBase}${url}` : url })
    }

    // 退款出账（支持原路退款桥接与仅账本记账；高风险操作由面板二次确认）
    if (m === 'POST' && /^\/refunds\/[^/]+\/issue$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const refundId = decodeURIComponent(p.split('/')[2])
      const refund = L2.collections.refunds.find((x) => x.refund_id === refundId)
      if (!refund) return json(404, { ok: false, code: 'UNKNOWN_REFUND', message: `退款单不存在：${refundId}` })
      const order = L2.collections.orders.find((o) => o.order_id === refund.order_id) ?? null
      const chk = L2.collections.checkouts.find((c) => c.order_id === refund.order_id) ?? null
      const rail = chk ? (runtime.merchant?.payments?.rails ?? []).find((x) => x.rail_id === chk.rail_id) ?? null : null
      const ledgerOnly = b.value?.ledger_only === true
      const wantChannel =
        !ledgerOnly &&
        rail &&
        (rail.kind === 'alipay_aipay' || rail.kind === 'wechat_aipay') &&
        (b.value?.execute_channel === true || (b.value?.execute_channel !== false && Boolean(rail.config?.bridge_url)))

      if (wantChannel) {
        if (!order || !chk) {
          return json(400, { ok: false, code: 'UNKNOWN_CHECKOUT', message: '找不到关联订单或收银台记录，无法发起原路退款' })
        }
        let ch
        try {
          ch = await runChannelRefund({ rail, checkout: chk, order, refund })
        } catch (err) {
          ch = { ok: false, settled: false, status: 'failed', code: 'CHANNEL_REFUND_ERROR', message: err?.message ?? String(err), out_request_no: refund.refund_id }
        }
        L2.recordRefundChannelState({
          refund_id: refundId,
          channel_refund: {
            rail_kind: rail.kind,
            via: ch.via ?? null,
            status: ch.status ?? (ch.ok ? (ch.settled ? 'settled' : 'pending_query') : 'failed'),
            out_request_no: ch.out_request_no ?? refund.refund_id,
            trade_no: ch.trade_no ?? ch.refund_id ?? null,
            message: ch.message ?? ch.note ?? null,
          },
        })
        if (!ch.ok) {
          return json(502, {
            ok: false,
            code: 'CHANNEL_REFUND_FAILED',
            message: ch.message ?? '渠道原路退款失败，账本未出账',
            channel_refund: ch,
          })
        }
        if (!ch.settled) {
          return json(200, {
            ok: true,
            pending_query: true,
            refund: L2.collections.refunds.find((x) => x.refund_id === refundId),
            channel_refund: ch,
            message: ch.note ?? '渠道已受理退款但尚未确认资金变动，请间隔 ≥10 秒后点击「查退款结果」确认',
          })
        }
      }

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

    // 主动查询原路退款结果（确认 fund_change / REFUND_SUCCESS 后自动完成账本出账）
    if (m === 'POST' && /^\/refunds\/[^/]+\/sync-refund$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const refundId = decodeURIComponent(p.split('/')[2])
      const refund = L2.collections.refunds.find((x) => x.refund_id === refundId)
      if (!refund) return json(404, { ok: false, code: 'UNKNOWN_REFUND', message: `退款单不存在：${refundId}` })
      const chk = L2.collections.checkouts.find((c) => c.order_id === refund.order_id) ?? null
      const rail = chk ? (runtime.merchant?.payments?.rails ?? []).find((x) => x.rail_id === chk.rail_id) ?? null : null
      if (!chk || !rail || (rail.kind !== 'alipay_aipay' && rail.kind !== 'wechat_aipay')) {
        return json(400, { ok: false, code: 'UNSUPPORTED_RAIL', message: '仅支持支付宝 AI 付或微信支付退款单查询' })
      }
      let q
      try {
        q = await runChannelRefundQuery({ rail, checkout: chk, refund })
      } catch (err) {
        return json(502, { ok: false, code: 'REFUND_QUERY_FAILED', message: err?.message ?? String(err) })
      }
      L2.recordRefundChannelState({
        refund_id: refundId,
        channel_refund: {
          rail_kind: rail.kind,
          via: q.via ?? null,
          status: q.settled ? 'settled' : q.ok ? 'pending_query' : 'failed',
          refund_status: q.refund_status ?? null,
          out_request_no: q.out_request_no ?? refund.refund_id,
          trade_no: q.refund_id ?? null,
          message: q.message ?? null,
        },
      })
      if (q.settled && refund.status === 'requested') {
        const issued = L2.issueRefund({ refund_id: refundId, actor: 'owner' })
        if (issued.ok) {
          await notifyMerchant(runtime, {
            type: 'refund.issued',
            level: 'info',
            title: '退款已确认到账',
            body: `订单 ${issued.order_id} 退款 ${issued.refund?.amount ?? ''} 已由渠道确认完成并出账。`,
            ref: refundId,
          }, log)
        }
        return json(issued.ok ? 200 : 400, { ...issued, synced: issued.ok, settled: true, channel_refund: q })
      }
      return json(200, { ok: q.ok, synced: false, settled: Boolean(q.settled), refund_status: q.refund_status ?? null, channel_refund: q })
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

    // B2B 对公转账入账（凭银行流水号幂等入账）
    if (m === 'POST' && /^\/orders\/[^/]+\/confirm-bank-transfer$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const orderId = decodeURIComponent(p.split('/')[2])
      const r = L2.confirmBankTransfer({
        order_id: orderId,
        bank_ref: b.value?.bank_ref,
        amount: b.value?.amount,
        paid_at: b.value?.paid_at,
        actor: 'owner',
      })
      return json(r.ok ? 200 : 400, r)
    }

    // 签发数字商品下载令牌
    if (m === 'POST' && /^\/orders\/[^/]+\/deliver-digital$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const orderId = decodeURIComponent(p.split('/')[2])
      const r = L2.deliverDigitalGood({ order_id: orderId })
      return json(r.ok ? 200 : 400, r)
    }

    // 主动查单同步支付状态（支付宝 AI 付 / 微信支付）
    if (m === 'POST' && /^\/orders\/[^/]+\/sync-payment$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const orderId = decodeURIComponent(p.split('/')[2])
      const order = L2.collections.orders.find((o) => o.order_id === orderId)
      if (!order) return json(404, { ok: false, code: 'UNKNOWN_ORDER', message: `订单不存在：${orderId}` })
      const chk = L2.collections.checkouts.find((c) => c.order_id === orderId)
      if (!chk) return json(400, { ok: false, code: 'UNKNOWN_CHECKOUT', message: '该订单尚未发起收银台' })
      const rail = (runtime.merchant?.payments?.rails ?? []).find((r) => r.rail_id === chk.rail_id)
      if (!rail || (rail.kind !== 'alipay_aipay' && rail.kind !== 'wechat_aipay')) {
        return json(400, { ok: false, code: 'UNSUPPORTED_RAIL', message: '仅支持支付宝 AI 付或微信支付订单主动查单' })
      }
      try {
        let ev = null
        let tradeState = null
        if (rail.kind === 'alipay_aipay') {
          const q = await queryAlipayTrade({ rail, checkoutId: chk.checkout_id })
          tradeState = q.trade_status
          if (q.trade_status === 'TRADE_SUCCESS' || q.trade_status === 'TRADE_FINISHED') {
            ev = { event_id: q.raw?.trade_no ?? `aliq_${chk.checkout_id}`, checkout_id: chk.checkout_id, amount: q.raw?.total_amount ?? order.total, currency: 'CNY', status: 'paid', occurred_at: new Date().toISOString() }
          } else if (q.trade_status === 'TRADE_CLOSED') {
            ev = { event_id: `aliq_${chk.checkout_id}_closed`, checkout_id: chk.checkout_id, amount: q.raw?.total_amount ?? order.total, currency: 'CNY', status: 'refunded', occurred_at: new Date().toISOString() }
          }
        } else {
          const q = await queryWechatOrder({ rail, checkoutId: chk.checkout_id })
          tradeState = q.trade_state
          if (q.trade_state === 'SUCCESS') {
            ev = { event_id: q.transaction_id ?? `wxq_${chk.checkout_id}`, checkout_id: chk.checkout_id, amount: q.amount_total !== null ? fromCents(q.amount_total) : order.total, currency: 'CNY', status: 'paid', occurred_at: q.raw?.success_time ?? new Date().toISOString() }
          } else if (q.trade_state === 'REFUND') {
            ev = { event_id: `wxq_${chk.checkout_id}_refund`, checkout_id: chk.checkout_id, amount: q.amount_total !== null ? fromCents(q.amount_total) : order.total, currency: 'CNY', status: 'refunded', occurred_at: new Date().toISOString() }
          }
        }
        if (!ev) {
          return json(200, { ok: true, synced: false, trade_state: tradeState, message: '渠道侧尚未进入已支付/已关闭终态' })
        }
        const vr = L2.verifyPaymentEvent({ payload: ev, headers: { 'x-dsh-signature': signEvent(ev, runtime.secret) } })
        return json(vr.ok ? 200 : 400, { ...vr, synced: vr.ok, trade_state: tradeState })
      } catch (err) {
        return json(400, { ok: false, code: 'QUERY_FAILED', message: err?.message ?? String(err) })
      }
    }

    // 关闭支付宝未付款交易（需店主显式触发，可选同时取消本地订单释放库存）
    if (m === 'POST' && /^\/orders\/[^/]+\/close-payment$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const orderId = decodeURIComponent(p.split('/')[2])
      const order = L2.collections.orders.find((o) => o.order_id === orderId)
      if (!order) return json(404, { ok: false, code: 'UNKNOWN_ORDER', message: `订单不存在：${orderId}` })
      if (order.status !== 'created' && order.status !== 'draft') {
        return json(400, { ok: false, code: 'ORDER_NOT_UNPAID', message: `仅未付款订单可关单（当前状态：${order.status}）` })
      }
      const chk = L2.collections.checkouts.find((c) => c.order_id === orderId)
      if (!chk) return json(400, { ok: false, code: 'UNKNOWN_CHECKOUT', message: '该订单尚未发起收银台' })
      const rail = (runtime.merchant?.payments?.rails ?? []).find((r) => r.rail_id === chk.rail_id)
      if (!rail || rail.kind !== 'alipay_aipay') {
        return json(400, { ok: false, code: 'UNSUPPORTED_RAIL', message: '仅支持支付宝 AI 付（alipay_aipay）未付款订单关单' })
      }
      let closed
      try {
        const bridgeUrl = rail.config?.bridge_url ? String(rail.config.bridge_url).replace(/\/+$/, '') : null
        if (bridgeUrl) {
          const token = bridgeTokenFor(rail)
          const res = await fetch(`${bridgeUrl}/close`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify({ checkout_id: chk.checkout_id }),
            signal: AbortSignal.timeout(10000),
          })
          closed = await res.json().catch(() => ({ ok: false, message: `桥接器返回 HTTP ${res.status}` }))
        } else {
          closed = await closeAlipayTrade({ rail, checkoutId: chk.checkout_id })
        }
      } catch (err) {
        return json(502, { ok: false, code: 'CLOSE_FAILED', message: err?.message ?? String(err) })
      }
      if (!closed?.ok) {
        return json(502, { ok: false, code: closed?.code ?? 'CLOSE_FAILED', message: closed?.message ?? '支付宝关单失败', trade: closed })
      }
      chk.status = 'cancelled'
      L2.save()
      L2.recordAudit({
        action: AUDIT_ACTIONS.PAYMENT_CLOSED,
        order_id: orderId,
        checkout_id: chk.checkout_id,
        trade_no: closed.trade_no ?? null,
      })
      const shouldCancel = b.value?.cancel_order !== false
      const cancel = shouldCancel ? L2.cancelOrder({ order_id: orderId, reason: '支付宝未付款交易已关闭' }) : null
      return json(200, { ok: true, closed: true, trade: closed, cancel })
    }

    // 议价报价单列表 / 卖方还价 / 锁定条款
    if (m === 'GET' && p === '/quotes') {
      const blocked = guard()
      if (blocked) return blocked
      return json(200, { ok: true, count: L2.collections.quotes.length, items: rows(L2.collections.quotes) })
    }
    if (m === 'POST' && /^\/quotes\/[^/]+\/counter$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const quoteId = decodeURIComponent(p.split('/')[2])
      const r = L2.counterOfferQuote({ quote_id: quoteId, price: b.value?.price, side: b.value?.side ?? 'seller', note: b.value?.note })
      return json(r.ok ? 200 : 400, r)
    }
    if (m === 'POST' && /^\/quotes\/[^/]+\/bind$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const quoteId = decodeURIComponent(p.split('/')[2])
      const r = L2.bindQuote({ quote_id: quoteId, expires_in_seconds: b.value?.expires_in_seconds ?? 900 })
      return json(r.ok ? 200 : 400, r)
    }

    // 引导态快速开店：店名 + 商品清单直接生成档案并热切换进入 live 模式
    if (m === 'POST' && p === '/setup/create') {
      const b = parseBody()
      if (!b.ok) return b.response
      const built = buildMerchantFromBrief(b.value ?? {})
      if (!built.ok) {
        return json(400, { ok: false, code: 'INVALID_BRIEF', message: built.errors?.join('；') || '开店信息不完整', errors: built.errors })
      }
      const saved = runtime.bootstrapMerchant({ merchant: built.merchant, save: true })
      if (!saved.ok) return json(400, saved)
      return json(200, { ok: true, mode: runtime.mode, notes: built.notes, overview: overview(runtime) })
    }

    // 争议调解 / 仲裁
    if (m === 'POST' && /^\/disputes\/[^/]+\/mediate$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const disputeId = decodeURIComponent(p.split('/')[2])
      const r = L2.mediateDispute({
        dispute_id: disputeId,
        resolution: b.value?.resolution,
        compensation_amount: b.value?.compensation_amount,
      })
      return json(r.ok ? 200 : 400, r)
    }
    if (m === 'POST' && /^\/disputes\/[^/]+\/arbitrate$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const disputeId = decodeURIComponent(p.split('/')[2])
      const r = L2.arbitrateDispute({
        dispute_id: disputeId,
        ruling: b.value?.ruling,
        note: b.value?.note,
      })
      return json(r.ok ? 200 : 400, r)
    }

    // 关闭工单
    if (m === 'POST' && /^\/tickets\/[^/]+\/close$/.test(p)) {
      const blocked = guard()
      if (blocked) return blocked
      const b = parseBody()
      if (!b.ok) return b.response
      const ticketId = decodeURIComponent(p.split('/')[2])
      const r = L2.closeTicket({ ticket_id: ticketId, resolution: b.value?.resolution })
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

    // 对账导出 CSV（管理面，UTF-8 BOM + 公式注入防护 + PII 脱敏）
    if (m === 'GET' && p === '/export/orders.csv') {
      const blocked = guard()
      if (blocked) return blocked
      const from = query?.from ?? null
      const to = query?.to ?? null
      const view = ordersView(runtime).items.filter((o) => inDateRange(o.created_at, from, to))
      const csv = toCsv(
        ['order_id', 'created_at', 'status', 'channel', 'item_id', 'item_name', 'item_count', 'quantity', 'subtotal', 'discount', 'coupon_code', 'shipping_fee', 'shipping_region', 'total', 'currency', 'payment_kind', 'payment_status', 'delivery_status', 'tracking_no', 'buyer_contact_masked', 'contract_ref'],
        view.map((o) => [
          o.order_id, o.created_at, o.status, o.channel, o.item_id, o.item_name ?? '',
          Array.isArray(o.items) ? o.items.length : 1, o.quantity,
          o.subtotal ?? o.total, o.discount ?? '0.00', o.coupon?.code ?? '',
          o.shipping_fee ?? '0.00', o.shipping_region ?? '', o.total, o.currency,
          o.checkout?.kind ?? '', o.checkout?.status ?? '', o.delivery?.status ?? '',
          o.delivery?.tracking_no ?? '', o.buyer?.contact ?? '', o.contract_ref ?? '',
        ]),
      )
      return csvResponse(`orders-${new Date().toISOString().slice(0, 10)}.csv`, csv)
    }
    if (m === 'GET' && p === '/export/refunds.csv') {
      const blocked = guard()
      if (blocked) return blocked
      const from = query?.from ?? null
      const to = query?.to ?? null
      const view = refundsView(runtime).items.filter((r) => inDateRange(r.created_at, from, to))
      const csv = toCsv(
        ['refund_id', 'created_at', 'processed_at', 'order_id', 'amount', 'currency', 'status', 'rail_kind', 'channel_status', 'out_request_no', 'reason', 'actor'],
        view.map((r) => [
          r.refund_id, r.created_at, r.processed_at ?? '', r.order_id, r.amount, r.currency,
          r.status, r.rail_kind ?? '', r.channel_refund?.status ?? '',
          r.channel_refund?.out_request_no ?? '', r.reason ?? '', r.actor ?? '',
        ]),
      )
      return csvResponse(`refunds-${new Date().toISOString().slice(0, 10)}.csv`, csv)
    }
    if (m === 'GET' && p === '/export/audit.csv') {
      const from = query?.from ?? null
      const to = query?.to ?? null
      const items = readAudit(runtime.config.dataDir, { limit: 1000 }).filter((a) => inDateRange(a.ts, from, to))
      const csv = toCsv(
        ['ts', 'action', 'order_id', 'amount', 'currency', 'count', 'channel_status', 'actor'],
        items.map((a) => [a.ts, a.action, a.order_id ?? '', a.amount ?? '', a.currency ?? '', a.count ?? '', a.channel_status ?? '', a.actor ?? '']),
      )
      return csvResponse(`audit-${new Date().toISOString().slice(0, 10)}.csv`, csv)
    }

    // 支付宝一键密钥与环境体检（绝不返回私钥/公钥原文）
    if (m === 'POST' && p === '/setup/alipay-test') {
      return await runAlipaySelfTest(runtime)
    }

    // 设置与安全基线（读写非密钥配置）
    if (m === 'GET' && p === '/settings') return json(200, settingsView(runtime))
    if (m === 'POST' && p === '/settings') {
      const b = parseBody()
      if (!b.ok) return b.response
      const r = runtime.updateSettings(b.value)
      return json(r.ok ? 200 : 400, r.ok ? { ...r, settings: settingsView(runtime) } : r)
    }
    if (m === 'POST' && p === '/settings/test-notify') {
      const res = await notifyMerchant(
        runtime,
        { type: 'test.ping', level: 'info', title: '测试通知', body: '来自 DSH 商家后台的 Webhook 连通性测试。' },
        log,
        { force: true },
      )
      if (!res.sent) {
        const msg =
          res.reason === 'not_configured'
            ? '尚未配置通知 Webhook 地址，请先填写并保存。'
            : `测试通知发送失败（${res.reason}）`
        return json(400, { ok: false, code: 'NOTIFY_FAILED', message: msg, reason: res.reason })
      }
      return json(200, { ok: true, sent: true, message: '测试通知已发送，请检查接收端是否收到带 x-dsh-signature 签名的请求。' })
    }

    // 发现目录接入（0.5 / 0.3 双代兼容）
    if (m === 'GET' && p === '/market') {
      return json(200, { ok: true, config: marketConfig(runtime.merchant), status: marketStatus(runtime.config.dataDir) })
    }
    if (m === 'POST' && p === '/market/list') {
      const b = parseBody()
      if (!b.ok) return b.response
      const cfg = marketConfig(runtime.merchant) ?? {}
      const marketUrl = (typeof b.value?.market_url === 'string' && b.value.market_url.trim().replace(/\/+$/, '')) || cfg.url
      const storefrontUrl =
        (typeof b.value?.storefront_url === 'string' && b.value.storefront_url.trim().replace(/\/+$/, '')) ||
        cfg.storefront_url ||
        runtime.merchant?.dsh?.agent?.public_base_url?.replace?.(/\/+$/, '')
      if (!marketUrl) return json(400, { ok: false, code: 'MARKET_NOT_CONFIGURED', message: '请填写目录服务地址（如 https://ai.coolha.com）' })
      if (!storefrontUrl) return json(400, { ok: false, code: 'MISSING_PUBLIC_URL', message: '请先配置公网地址（dsh.agent.public_base_url）' })
      try {
        const categories = Array.isArray(b.value?.categories) ? b.value.categories : cfg.categories ?? []
        const contact = typeof b.value?.contact === 'string' && b.value.contact.trim() ? b.value.contact.trim() : cfg.contact
        const result = await listOnMarket({
          marketUrl,
          storefrontUrl,
          categories,
          contact,
          dataDir: runtime.config.dataDir,
          merchant: runtime.merchant,
        })
        return json(200, { ok: true, ...result, status: marketStatus(runtime.config.dataDir) })
      } catch (err) {
        return json(400, { ok: false, code: err.code ?? 'MARKET_ERROR', message: err.message, data: err.data ?? null })
      }
    }
    if (m === 'POST' && p === '/market/verify') {
      const b = parseBody()
      if (!b.ok) return b.response
      const cfg = marketConfig(runtime.merchant) ?? {}
      const st = marketStatus(runtime.config.dataDir)
      const marketUrl = (typeof b.value?.market_url === 'string' && b.value.market_url.trim().replace(/\/+$/, '')) || st.market_url || cfg.url
      const merchantId = (typeof b.value?.merchant_id === 'string' && b.value.merchant_id.trim()) || st.merchant_id
      const token = (typeof b.value?.token === 'string' && b.value.token.trim()) || st.verification?.token
      if (!marketUrl) return json(400, { ok: false, code: 'MARKET_NOT_CONFIGURED', message: '未配置目录服务地址' })
      try {
        const result = await verifyListing({ marketUrl, merchantId, token, dataDir: runtime.config.dataDir })
        return json(result?.ok === false ? 400 : 200, { ...result, status: marketStatus(runtime.config.dataDir) })
      } catch (err) {
        return json(400, { ok: false, code: err.code ?? 'MARKET_ERROR', message: err.message })
      }
    }
    if (m === 'POST' && p === '/market/sync') {
      const b = parseBody()
      if (!b.ok) return b.response
      const cfg = marketConfig(runtime.merchant) ?? {}
      const st = marketStatus(runtime.config.dataDir)
      const marketUrl = (typeof b.value?.market_url === 'string' && b.value.market_url.trim().replace(/\/+$/, '')) || st.market_url || cfg.url
      if (!marketUrl) return json(400, { ok: false, code: 'MARKET_NOT_CONFIGURED', message: '未配置目录服务地址' })
      try {
        const result = await syncToMarket({ marketUrl, dataDir: runtime.config.dataDir, merchant: runtime.merchant })
        return json(result?.ok === false ? 400 : 200, { ...result, status: marketStatus(runtime.config.dataDir) })
      } catch (err) {
        return json(400, { ok: false, code: err.code ?? 'MARKET_ERROR', message: err.message })
      }
    }
    if (m === 'POST' && p === '/market/unlist') {
      const b = parseBody()
      if (!b.ok) return b.response
      const cfg = marketConfig(runtime.merchant) ?? {}
      const st = marketStatus(runtime.config.dataDir)
      const marketUrl = (typeof b.value?.market_url === 'string' && b.value.market_url.trim().replace(/\/+$/, '')) || st.market_url || cfg.url
      if (!marketUrl) return json(400, { ok: false, code: 'MARKET_NOT_CONFIGURED', message: '未配置目录服务地址' })
      try {
        const result = await unlistFromMarket({ marketUrl, dataDir: runtime.config.dataDir, merchant: runtime.merchant })
        return json(result?.ok === false ? 400 : 200, { ...result, status: marketStatus(runtime.config.dataDir) })
      } catch (err) {
        return json(400, { ok: false, code: err.code ?? 'MARKET_ERROR', message: err.message })
      }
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

function send(res, status, contentType, body, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': buf.length,
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(buf)
}

/**
 * 支付回调：兼容三种来源。
 * 1) 支付宝异步通知（form-urlencoded）：验签 → 归一化 → 内部重签 → 入账 → 回 "success"
 * 2) 微信支付 v3 通知（JSON + Wechatpay-Signature + resource.ciphertext）：验签 → AES-256-GCM 解密 → 入账 → 回 { code: "SUCCESS" }
 * 3) 内部桥接器（JSON + x-dsh-signature）：直接走 verifyPaymentEvent
 */
export function paymentWebhook(runtime, { raw, contentType = '', headers = {} }) {
  if (!runtime.ledger) {
    return { status: 503, contentType: 'application/json; charset=utf-8', body: { ok: false, code: 'NOT_LIVE', message: '商家档案未就绪' } }
  }
  const lower = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  const isAlipay = contentType.includes('application/x-www-form-urlencoded')
  const isWechat = !isAlipay && Boolean(lower['wechatpay-signature']) && raw.includes('"ciphertext"')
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
  } else if (isWechat) {
    const rail = (runtime.merchant?.payments?.rails ?? []).find((r) => r.kind === 'wechat_aipay' && r.config)
    if (!rail) return { status: 400, contentType: 'application/json; charset=utf-8', body: { code: 'FAIL', message: '未配置微信支付轨道' } }
    const cfg = wechatConfigOf(rail)
    let platformKey
    let apiV3Key
    try {
      platformKey = resolveWechatSecretRef(cfg.platform_cert_ref)
      apiV3Key = resolveWechatSecretRef(cfg.apiv3_key_ref)
    } catch (err) {
      return { status: 500, contentType: 'application/json; charset=utf-8', body: { code: 'FAIL', message: err.message } }
    }
    const v = verifyWechatNotifySignature({ headers: lower, rawBody: raw, platformPublicKeyPem: platformKey })
    if (!v.ok) return { status: 401, contentType: 'application/json; charset=utf-8', body: { code: 'FAIL', message: '验签失败' } }
    let envelope
    let decrypted
    try {
      envelope = JSON.parse(raw)
      decrypted = decryptWechatResource(envelope.resource, apiV3Key)
    } catch (err) {
      return { status: 400, contentType: 'application/json; charset=utf-8', body: { code: 'FAIL', message: err.message } }
    }
    if (cfg.mchid && decrypted.mchid && decrypted.mchid !== cfg.mchid) {
      return { status: 400, contentType: 'application/json; charset=utf-8', body: { code: 'FAIL', message: 'mchid 不匹配' } }
    }
    if (cfg.appid && decrypted.appid && decrypted.appid !== cfg.appid) {
      return { status: 400, contentType: 'application/json; charset=utf-8', body: { code: 'FAIL', message: 'appid 不匹配' } }
    }
    const n = wechatNotifyToEvent(decrypted, envelope.id ?? null)
    if (!n.ok) return { status: 200, contentType: 'application/json; charset=utf-8', body: { code: 'SUCCESS', message: '成功' } }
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
  if (isWechat) {
    return result.ok
      ? { status: 200, contentType: 'application/json; charset=utf-8', body: { code: 'SUCCESS', message: '成功' } }
      : { status: 500, contentType: 'application/json; charset=utf-8', body: { code: 'FAIL', message: result.message ?? '入账失败' } }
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
        if (result.contentType === 'image/svg+xml') send(res, result.status, 'image/svg+xml; charset=utf-8', result.body, result.headers)
        else if (result.contentType === 'text/html') send(res, result.status, 'text/html; charset=utf-8', result.body, result.headers)
        else if (String(result.contentType ?? '').startsWith('text/csv')) send(res, result.status, result.contentType, result.body, result.headers)
        else if (Buffer.isBuffer(result.body)) send(res, result.status, result.contentType ?? 'application/octet-stream', result.body, result.headers)
        else send(res, result.status, 'application/json; charset=utf-8', result.body, result.headers)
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
        rawPath.endsWith('/acs.json') ||
        rawPath.endsWith('/act-profile.json')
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
      if (rawPath.endsWith('/act-profile.json')) {
        // ACT 2.1 四域信任元数据投影（ADD / CID / PSD / TSD，自我声明不构成认证）
        return send(res, 200, 'application/json; charset=utf-8', buildActProfile(runtime.merchant))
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
      const out = paymentWebhook(runtime, { raw, contentType: String(req.headers['content-type'] ?? ''), headers: req.headers ?? {} })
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

  // A2A JSON-RPC 2.0 端点（POST /a2a）
  const a2aHandler = createA2aHandler(runtime)
  const registerA2a = () => webServer.register({
    kind: 'prefix',
    path: A2A_PATH,
    handler: async (req, res) => {
      const remote = req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '127.0.0.1'
      const rateScope = String(req.method ?? 'GET').toUpperCase() === 'GET' ? 'read' : 'write'
      const rate = checkRate(rateScope, clientIpOf(req.headers ?? {}, remote))
      if (!rate.ok) {
        return send(res, 429, 'application/json; charset=utf-8', { ok: false, code: 'RATE_LIMITED', retry_after: rate.retryAfter })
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
      const out = await a2aHandler({ method: req.method, body: raw, headers: req.headers ?? {} })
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

  // 面向人类买家的可读短链接（/shop、/shop/:item_id、/shop/orders/:order_id、/shop/download、/shop/payment-return）
  const registerShop = () => webServer.register({
    kind: 'prefix',
    path: SHOP_PATH,
    handler: async (req, res) => {
      if (String(req.method ?? 'GET').toUpperCase() !== 'GET') {
        return send(res, 405, 'application/json; charset=utf-8', { ok: false, code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET 访问' })
      }
      const rawUrl = String(req.url ?? '/')
      const qIdx = rawUrl.indexOf('?')
      const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
      const query = qIdx >= 0 ? Object.fromEntries(new URLSearchParams(rawUrl.slice(qIdx + 1))) : {}
      const idx = rawPath.indexOf(SHOP_PATH)
      const rest = (idx >= 0 ? rawPath.slice(idx + SHOP_PATH.length) : rawPath).replace(/\/+$/, '')

      let mappedPath = null
      let extraQuery = {}
      const orderMatch = /^\/orders\/([^/]+)$/.exec(rest)
      const itemPrefixedMatch = /^\/item\/([^/]+)$/.exec(rest)
      const singleMatch = /^\/([^/]+)$/.exec(rest)
      const reserved = new Set(['orders', 'download', 'payment-return', 'catalog.json', 'item'])

      if (rest === '' || rest === '/') {
        mappedPath = '/storefront'
        extraQuery = { _clean: '1' }
      } else if (rest === '/catalog.json') {
        mappedPath = '/cards/catalog.json'
      } else if (rest === '/download') {
        mappedPath = DOWNLOAD_PATH
      } else if (rest === '/payment-return') {
        mappedPath = ALIPAY_RETURN_PATH
      } else if (orderMatch) {
        const oid = orderMatch[1].replace(/\.html$/i, '')
        mappedPath = `/cards/orders/${decodeURIComponent(oid)}.html`
      } else if (itemPrefixedMatch) {
        const iid = itemPrefixedMatch[1].replace(/\.html$/i, '')
        mappedPath = `/cards/${decodeURIComponent(iid)}.html`
        extraQuery = { _clean: '1' }
      } else if (singleMatch && !reserved.has(singleMatch[1])) {
        const iid = singleMatch[1].replace(/\.html$/i, '')
        mappedPath = `/cards/${decodeURIComponent(iid)}.html`
        extraQuery = { _clean: '1' }
      } else {
        return send(res, 404, 'application/json; charset=utf-8', { ok: false, code: 'NOT_FOUND', message: `未知路径：${rawPath}` })
      }

      const remote = req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? '127.0.0.1'
      const clientIp = clientIpOf(req.headers ?? {}, remote)
      const auth = authorize(
        { path: mappedPath, method: 'GET', headers: req.headers ?? {}, remote },
        authConfigOf(runtime.merchant),
      )
      if (!auth.ok) {
        return send(res, auth.status, 'application/json; charset=utf-8', authFailure(auth))
      }
      const rate = checkRate(auth.scope, clientIp)
      if (!rate.ok) {
        return send(res, 429, 'application/json; charset=utf-8', {
          ok: false,
          code: 'RATE_LIMITED',
          message: '请求过于频繁，请稍后再试',
          retry_after: rate.retryAfter,
        })
      }
      const result = await handler({
        path: mappedPath,
        method: 'GET',
        query: { ...query, ...extraQuery },
        headers: req.headers ?? {},
        clientIp,
      })
      if (result.contentType === 'text/html') send(res, result.status, 'text/html; charset=utf-8', result.body, result.headers)
      else send(res, result.status, result.contentType ?? 'application/json; charset=utf-8', result.body, result.headers)
    },
  })

  if (typeof ctx.effect === 'function') {
    const offApi = ctx.effect(register, 'dsh-agent-business: backend api')
    const offShop = ctx.effect(registerShop, 'dsh-agent-business: shop clean routes')
    const offWellKnown = ctx.effect(registerWellKnown, 'dsh-agent-business: utp profile')
    const offWebhook = ctx.effect(registerWebhook, 'dsh-agent-business: payment webhook')
    const offHealth = ctx.effect(registerHealth, 'dsh-agent-business: healthz')
    const offMcp = ctx.effect(registerMcp, 'dsh-agent-business: storefront mcp')
    const offUtp = ctx.effect(registerUtpRest, 'dsh-agent-business: utp rest')
    const offA2a = ctx.effect(registerA2a, 'dsh-agent-business: a2a json-rpc')
    return () => {
      offApi?.()
      offShop?.()
      offWellKnown?.()
      offWebhook?.()
      offHealth?.()
      offMcp?.()
      offUtp?.()
      offA2a?.()
    }
  }
  register()
  registerShop()
  registerWellKnown()
  registerWebhook()
  registerHealth()
  registerMcp()
  registerUtpRest()
  registerA2a()
  return () => {}
}
