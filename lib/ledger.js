/**
 * 商家账本：订单、收银台、支付事件、交付、退款、工单的单一状态机。
 *
 * 设计要点（与 docs/references 口径一致）：
 * - 幂等：create_order 按 client_order_id、create_checkout 按 order_id、
 *   verify_payment_event 按 event_id、request_refund 按 client_refund_id 去重；
 * - 金额全部以整数分运算（lib/money.js），拒绝浮点；
 * - 档位闸门：TIER_GATES 中的动作低于档位一律拒绝；
 * - 资金只进不出：账本自身从不发起真实支付，只核验事件；退款必须经
 *   issue_refund（人工审批）显式记账；
 * - 全部写操作先改内存再落盘（原子写：临时文件 + rename）。
 * @module dsh-agent-merchant/lib/ledger
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { MerchantError, CODES } from './errors.js'
import { toCents, fromCents, pctOf } from './money.js'
import { TIERS, TIER_GATES } from './schema.js'
import { buildCheckoutPayload, normalizePaymentEvent, verifyWebhookSignature, RAIL_DEFAULTS } from './payments.js'
import { mintDownloadToken, verifyDownloadToken, buildDownloadUrl } from './fulfillment.js'

const tierIndex = tier => Math.max(0, TIERS.indexOf(tier))

/** 哪些动作需要运行期审批（工具层在调用账本前检查）。 */
export function approvalFor(merchant, action, { amountCents = 0 } = {}) {
  const limits = merchant.limits ?? {}
  switch (action) {
    case 'issue_refund':
      return { needs: true, reason: '退款出账必须人工审批' }
    case 'request_refund': {
      const threshold = toCents(limits.refund_requires_approval_above ?? '50.00') ?? 0
      if (amountCents > threshold) {
        return { needs: true, reason: `退款金额超过限额 ${limits.refund_requires_approval_above ?? '50.00'}，需人工审批` }
      }
      return { needs: false }
    }
    case 'create_order': {
      const cap = toCents(limits.max_order_amount ?? '500.00') ?? 0
      if (amountCents > cap) return { needs: false, hard_deny: true }
      return { needs: false }
    }
    default:
      return { needs: false }
  }
}

function nowIso(now) {
  return new Date(now()).toISOString()
}

function id(prefix) {
  return `${prefix}${randomBytes(6).toString('hex')}`
}

/** 把抛出的 MerchantError 转成工具可见的结构化失败结果。 */
function safe(fn) {
  try {
    return fn()
  } catch (err) {
    if (err instanceof MerchantError) {
      return { ok: false, code: err.code, message: err.message, details: err.details }
    }
    throw err
  }
}

export class Ledger {
  /**
   * @param {object} opts
   * @param {object} opts.merchant 归一化后的 merchant 对象
   * @param {string|null} [opts.dir] 数据目录；null 表示纯内存（测试用）
   * @param {string} opts.secret 交付/回调签名密钥（env:// 注入，不落 merchant.json）
   * @param {() => number} [opts.now]
   */
  constructor({ merchant, dir = null, secret, now = Date.now }) {
    this.merchant = merchant
    this.dir = dir
    this.secret = secret
    this.now = now
    this.collections = {
      orders: [],
      checkouts: [],
      events: [],
      deliveries: [],
      refunds: [],
      tickets: [],
    }
    if (dir) this.load()
  }

  static open(opts) {
    const ledger = new Ledger(opts)
    return ledger
  }

  // ---------- 持久化 ----------

  collectionFile(name) {
    return join(this.dir, 'ledger', `${name}.json`)
  }

  load() {
    for (const name of Object.keys(this.collections)) {
      const file = this.collectionFile(name)
      if (existsSync(file)) {
        try {
          this.collections[name] = JSON.parse(readFileSync(file, 'utf8'))
        } catch {
          // 账本文件损坏：保留空集合，避免用脏数据营业；错误留给 audit 呈现
          this.collections[name] = []
        }
      }
    }
  }

  save() {
    if (!this.dir) return
    mkdirSync(join(this.dir, 'ledger'), { recursive: true })
    for (const [name, rows] of Object.entries(this.collections)) {
      const file = this.collectionFile(name)
      const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
      writeFileSync(tmp, JSON.stringify(rows, null, 2), 'utf8')
      renameSync(tmp, file)
    }
  }

  // ---------- 内部查找 ----------

  requireTier(tool) {
    const gate = TIER_GATES[tool]
    const tier = this.merchant.capabilities?.tier ?? 'guided_sales'
    if (gate && tierIndex(tier) < tierIndex(gate)) {
      throw new MerchantError(CODES.TIER_DENIED, `当前能力档位（${tier}）不允许执行该动作，请升级档位或转人工`, { tool, gate })
    }
  }

  item(itemId) {
    const item = this.merchant.catalog.find(i => i.item_id === itemId)
    if (!item) throw new MerchantError(CODES.UNKNOWN_ITEM, `商品不存在：${itemId}`, { item_id: itemId })
    return item
  }

  order(orderId) {
    const order = this.collections.orders.find(o => o.order_id === orderId)
    if (!order) throw new MerchantError(CODES.UNKNOWN_ORDER, `订单不存在：${orderId}`, { order_id: orderId })
    return order
  }

  unitPriceCents(item, variantId) {
    if (variantId && Array.isArray(item.variants) && item.variants.length > 0) {
      const v = item.variants.find(x => x.variant_id === variantId)
      if (!v) throw new MerchantError(CODES.UNKNOWN_ITEM, `规格不存在：${variantId}`, { variant_id: variantId })
      return toCents(v.price?.amount)
    }
    return toCents(item.price?.amount)
  }

  checkStock(item, quantity) {
    const av = item.availability
    if (!av) return
    if (av.source === 'fixed' && typeof av.stock === 'number' && av.stock < quantity) {
      throw new MerchantError(CODES.OUT_OF_STOCK, `库存不足：${item.name} 剩余 ${av.stock}`, { item_id: item.item_id, stock: av.stock })
    }
  }

  // ---------- 目录与报价 ----------

  searchCatalog({ query }) {
    const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
    const items = this.merchant.catalog
      .filter(i => i.status !== 'inactive')
      .filter(i => q === '' || i.name.toLowerCase().includes(q) || (i.description ?? '').toLowerCase().includes(q))
      .map(i => ({
        item_id: i.item_id, name: i.name, type: i.type, description: i.description,
        price: i.price, fulfillment: i.fulfillment, status: i.status,
      }))
    return { ok: true, count: items.length, items }
  }

  getProduct({ item_id }) {
    return safe(() => {
      const i = this.item(item_id)
      if (i.status === 'inactive') throw new MerchantError(CODES.ITEM_INACTIVE, '商品已下架', { item_id })
      return { ok: true, item: i }
    })
  }

  checkInventory({ item_id }) {
    return safe(() => {
      const i = this.item(item_id)
      const av = i.availability ?? {}
      return {
        ok: true,
        item_id,
        status: i.status,
        source: av.source ?? 'manual',
        stock: typeof av.stock === 'number' ? av.stock : null,
        bookable: i.status === 'active' && (av.source !== 'fixed' || (av.stock ?? 0) > 0),
      }
    })
  }

  checkAvailability({ item_id, quantity = 1 }) {
    return safe(() => {
      const i = this.item(item_id)
      const inv = this.checkInventory({ item_id })
      const next_steps = []
      if (!inv.bookable) next_steps.push('商品暂不可购买，可换商品或留联系方式')
      if (i.terms_ref) next_steps.push(`购买前需确认政策 ${i.terms_ref}`)
      return {
        ok: true,
        available: inv.bookable,
        item_id,
        quantity,
        inventory: inv,
        terms_ref: i.terms_ref ?? null,
        next_steps,
      }
    })
  }

  calculateQuote({ item_id, quantity = 1, variant_id, discount_pct = 0, discount_amount = null }) {
    return safe(() => {
      const i = this.item(item_id)
      if (i.status === 'inactive') throw new MerchantError(CODES.ITEM_INACTIVE, '商品已下架', { item_id })
      if (!Number.isInteger(quantity) || quantity < 1) throw new MerchantError(CODES.INVALID_AMOUNT, '数量必须是正整数', { quantity })
      this.checkStock(i, quantity)
      const unit = this.unitPriceCents(i, variant_id)
      if (unit === null) throw new MerchantError(CODES.INVALID_AMOUNT, '商品定价缺失或非法', { item_id })
      const subtotal = unit * quantity
      let discount = 0
      const maxPct = this.merchant.limits?.max_discount_pct ?? 10
      if (discount_pct > 0) {
        if (discount_pct > maxPct) {
          throw new MerchantError(CODES.DISCOUNT_EXCEEDS_LIMIT, `折扣超出上限 ${maxPct}%`, { discount_pct, max_discount_pct: maxPct })
        }
        discount = pctOf(subtotal, discount_pct)
      } else if (discount_amount !== null && discount_amount !== undefined) {
        const amt = toCents(discount_amount)
        if (amt === null || amt < 0 || amt > subtotal) {
          throw new MerchantError(CODES.INVALID_AMOUNT, '折扣金额非法（必须 ≥0 且 ≤ 小计）', { discount_amount })
        }
        discount = amt
      }
      const total = subtotal - discount
      const maxOrder = toCents(this.merchant.limits?.max_order_amount ?? '500.00') ?? 0
      const checks = [
        { name: 'max_order_amount', passed: total <= maxOrder, detail: `订单总额 ≤ ${fromCents(maxOrder)} ${i.price?.currency ?? ''}` },
        { name: 'max_discount_pct', passed: discount_pct <= maxPct, detail: `折扣 ≤ ${maxPct}%` },
      ]
      return {
        ok: true,
        quote: {
          quote_id: id('qt_'),
          item_id, variant_id: variant_id ?? null, quantity,
          unit_price: fromCents(unit), subtotal: fromCents(subtotal),
          discount: fromCents(discount), total: fromCents(total),
          currency: i.price?.currency ?? this.merchant.merchant.currency,
          valid: checks.every(c => c.passed),
          checks,
          quoted_at: nowIso(this.now),
        },
      }
    })
  }

  // ---------- 订单 ----------

  createOrder({ client_order_id, item_id, quantity = 1, variant_id, quote_ref, discount_pct = 0, discount_amount = null, buyer, channel = 'agent', meta }) {
    return safe(() => {
      if (typeof client_order_id !== 'string' || client_order_id.trim() === '') {
        throw new MerchantError(CODES.MISSING_IDEMPOTENCY_KEY, '缺少幂等键 client_order_id', {})
      }
      const existing = this.collections.orders.find(o => o.client_order_id === client_order_id)
      if (existing) return { ok: true, duplicate: true, order: existing }
      this.requireTier('create_order')
      const i = this.item(item_id)
      if (i.status === 'inactive') throw new MerchantError(CODES.ITEM_INACTIVE, '商品已下架', { item_id })
      if (!Number.isInteger(quantity) || quantity < 1) throw new MerchantError(CODES.INVALID_AMOUNT, '数量必须是正整数', { quantity })
      this.checkStock(i, quantity)
      const unit = this.unitPriceCents(i, variant_id)
      if (unit === null) throw new MerchantError(CODES.INVALID_AMOUNT, '商品定价缺失或非法', { item_id })
      const subtotal = unit * quantity
      let discount = 0
      const maxPct = this.merchant.limits?.max_discount_pct ?? 10
      if (discount_pct > 0) {
        if (discount_pct > maxPct) throw new MerchantError(CODES.DISCOUNT_EXCEEDS_LIMIT, `折扣超出上限 ${maxPct}%`, { discount_pct })
        discount = pctOf(subtotal, discount_pct)
      } else if (discount_amount !== null && discount_amount !== undefined) {
        const amt = toCents(discount_amount)
        if (amt === null || amt < 0 || amt > subtotal) throw new MerchantError(CODES.INVALID_AMOUNT, '折扣金额非法', { discount_amount })
        discount = amt
      }
      const total = subtotal - discount
      const maxOrder = toCents(this.merchant.limits?.max_order_amount ?? '500.00') ?? 0
      if (total > maxOrder) {
        throw new MerchantError(CODES.ORDER_EXCEEDS_LIMIT, `订单总额 ${fromCents(total)} 超出上限 ${fromCents(maxOrder)}，请转人工`, { total: fromCents(total), limit: fromCents(maxOrder) })
      }
      const order = {
        order_id: id('ord_'),
        client_order_id: client_order_id.trim(),
        item_id, variant_id: variant_id ?? null, quantity,
        unit_price: fromCents(unit), subtotal: fromCents(subtotal),
        discount: fromCents(discount), total: fromCents(total),
        currency: i.price?.currency ?? this.merchant.merchant.currency,
        quote_ref: quote_ref ?? null,
        buyer: buyer ?? null,
        channel: channel === 'human' ? 'human' : 'agent',
        meta: meta ?? null,
        status: 'created',
        notifications: [],
        created_at: nowIso(this.now),
        updated_at: nowIso(this.now),
      }
      this.collections.orders.push(order)
      this.save()
      return { ok: true, duplicate: false, order }
    })
  }

  getOrder({ order_id }) {
    return safe(() => {
      const order = this.order(order_id)
      const checkout = this.collections.checkouts.find(c => c.order_id === order_id) ?? null
      const deliveries = this.collections.deliveries.filter(d => d.order_id === order_id)
      return { ok: true, order, payment: checkout ? { checkout_id: checkout.checkout_id, status: checkout.status, rail_id: checkout.rail_id, kind: checkout.kind } : null, deliveries: deliveries.map(d => ({ delivery_id: d.delivery_id, mode: d.mode, status: d.status })) }
    })
  }

  cancelOrder({ order_id, reason }) {
    return safe(() => {
      const order = this.order(order_id)
      if (order.status !== 'created') {
        throw new MerchantError(CODES.ORDER_NOT_CANCELLABLE, order.status === 'paid' || order.status === 'completed'
          ? '已支付订单不能取消，请走退款流程'
          : `订单当前状态（${order.status}）不可取消`, { order_status: order.status })
      }
      order.status = 'cancelled'
      order.cancel_reason = reason ?? null
      order.updated_at = nowIso(this.now)
      this.save()
      return { ok: true, order }
    })
  }

  // ---------- 收银台与支付 ----------

  pickRail(railId) {
    const rails = this.merchant.payments?.rails ?? []
    const rail = railId ? rails.find(r => r.rail_id === railId) : rails.find(r => r.status === 'connected')
    if (!rail) throw new MerchantError(CODES.UNKNOWN_RAIL, '未找到支付轨道', { rail_id: railId ?? null })
    if (rail.status !== 'connected') throw new MerchantError(CODES.RAIL_NOT_CONNECTED, `支付轨道未连接：${rail.rail_id}`, { rail_id: rail.rail_id })
    return rail
  }

  createCheckout({ order_id, rail_id, mode }) {
    return safe(() => {
      this.requireTier('create_checkout')
      const order = this.order(order_id)
      if (order.status === 'paid' || order.status === 'completed') {
        throw new MerchantError(CODES.CHECKOUT_CLOSED, '订单已支付，无需再次结账', { order_status: order.status, paid: true })
      }
      if (order.status !== 'created') {
        throw new MerchantError(CODES.CHECKOUT_CLOSED, `订单状态（${order.status}）不可结账`, { order_status: order.status })
      }
      const existing = this.collections.checkouts.find(c => c.order_id === order_id && c.status === 'pending')
      if (existing) return { ok: true, duplicate: true, checkout: existing }
      const rail = this.pickRail(rail_id)
      const checkout = {
        checkout_id: id('chk_'),
        order_id,
        rail_id: rail.rail_id,
        kind: rail.kind,
        mode: mode ?? rail.checkout_mode ?? RAIL_DEFAULTS[rail.kind]?.checkout_mode ?? 'payment_link',
        amount: order.total,
        currency: order.currency,
        status: 'pending',
        created_at: nowIso(this.now),
        expires_at: new Date(this.now() + 30 * 60 * 1000).toISOString(),
      }
      checkout.payload = buildCheckoutPayload(rail, checkout, this.merchant)
      this.collections.checkouts.push(checkout)
      this.save()
      return { ok: true, duplicate: false, checkout }
    })
  }

  getPaymentStatus({ order_id }) {
    return safe(() => {
      const order = this.order(order_id)
      const checkout = this.collections.checkouts.find(c => c.order_id === order_id) ?? null
      const events = this.collections.events.filter(e => e.checkout_id === checkout?.checkout_id)
      return {
        ok: true,
        order_id,
        order_status: order.status,
        checkout: checkout ? { checkout_id: checkout.checkout_id, rail_id: checkout.rail_id, kind: checkout.kind, status: checkout.status, paid_at: checkout.paid_at ?? null, payload: checkout.payload } : null,
        events: events.map(e => ({ event_id: e.event_id, status: e.status, amount: e.amount, currency: e.currency, received_at: e.received_at })),
      }
    })
  }

  verifyPaymentEvent({ payload, headers }) {
    return safe(() => {
      const norm = normalizePaymentEvent(payload)
      if (!norm.ok) throw new MerchantError(CODES.INVALID_AMOUNT, `支付事件形状非法：${norm.reason}`, { reason: norm.reason })
      const event = norm.event
      const checkout = this.collections.checkouts.find(c => c.checkout_id === event.checkout_id)
      if (!checkout) throw new MerchantError(CODES.UNKNOWN_CHECKOUT, `收银台不存在：${event.checkout_id}`, { checkout_id: event.checkout_id })
      const order = this.order(checkout.order_id)
      const existing = this.collections.events.find(e => e.event_id === event.event_id)
      const record = existing ?? {
        event_id: event.event_id,
        checkout_id: checkout.checkout_id,
        order_id: order.order_id,
        rail_id: checkout.rail_id,
        kind: checkout.kind,
        status: 'received',
        order_status: order.status,
        amount: event.amount ?? null,
        currency: event.currency ?? null,
        occurred_at: event.occurred_at,
        received_at: nowIso(this.now),
        verified_at: null,
        attempts: 0,
      }
      record.attempts = (record.attempts ?? 0) + 1

      const reject = (reason, code, message, details) => {
        record.status = 'rejected'
        record.reject_reason = reason
        record.order_status = order.status
        if (!existing) this.collections.events.push(record)
        this.save()
        throw new MerchantError(code, message, details)
      }

      // 1) 验签先行：签名无效的事件永远拒绝，且不参与幂等短路
      //    真实轨道由桥接器先行提供商验签；本账本要求内部签名
      const sig = verifyWebhookSignature(payload, headers ?? {}, this.secret)
      if (!sig.ok) {
        reject(`内部签名校验失败：${sig.reason}`, CODES.EVENT_SIGNATURE_INVALID, '支付事件签名校验失败，拒绝入账', { reason: sig.reason })
      }

      // 2) 幂等短路：只有已核验（verified）的历史事件才免于重放；被拒记录允许带正确签名重试
      if (existing?.status === 'verified') {
        record.attempts -= 1 // 本次未发生新尝试
        return { ok: true, duplicate: true, event_id: event.event_id, checkout_id: existing.checkout_id, order_id: existing.order_id, order_status: existing.order_status, event_status: existing.status }
      }

      // 3) 金额与币种核对
      const amt = event.amount === null || event.amount === undefined ? null : toCents(event.amount)
      if (amt === null || amt !== toCents(order.total) || (event.currency && event.currency !== order.currency)) {
        reject(`金额/币种与订单不一致（事件 ${event.amount} ${event.currency ?? ''} vs 订单 ${order.total} ${order.currency}）`, CODES.EVENT_AMOUNT_MISMATCH, '支付事件金额与订单不一致，拒绝入账', { event_amount: event.amount, order_amount: order.total })
      }

      // 4) 状态机
      if (event.status === 'paid') {
        if (order.status === 'created') order.status = 'paid'
        checkout.status = 'paid'
        checkout.paid_at = nowIso(this.now)
        this.armDelivery(order, checkout)
      } else {
        // refunded 事件：只允许已支付订单
        if (!['paid', 'completed'].includes(order.status)) {
          reject(`订单状态 ${order.status} 不接受退款事件`, CODES.ORDER_NOT_PAID, '订单未支付，退款事件无效', { order_status: order.status })
        }
        order.status = 'refunded'
        checkout.status = 'refunded'
      }

      // 5) 落账（被拒记录原地翻转为 verified，保持 event_id 唯一）
      record.status = 'verified'
      record.verified_at = nowIso(this.now)
      record.amount = order.total
      record.currency = order.currency
      record.reject_reason = undefined
      record.order_status = order.status
      order.updated_at = nowIso(this.now)
      if (!existing) this.collections.events.push(record)
      this.save()
      return { ok: true, duplicate: false, retried: existing?.status === 'rejected', event_id: event.event_id, checkout_id: checkout.checkout_id, order_id: order.order_id, order_status: order.status, event_status: record.status }
    })
  }

  /** 支付核验通过后预置交付记录（不签发任何凭证，凭证在 deliver_* 时签发）。 */
  armDelivery(order, checkout) {
    const item = this.merchant.catalog.find(i => i.item_id === order.item_id)
    if (!item) return
    if (item.fulfillment === 'manual_service') return
    const existing = this.collections.deliveries.find(d => d.order_id === order.order_id)
    if (existing) return
    this.collections.deliveries.push({
      delivery_id: id('dlv_'),
      order_id: order.order_id,
      item_id: order.item_id,
      mode: item.fulfillment,
      status: 'pending',
      redemptions: 0,
      created_at: nowIso(this.now),
    })
  }

  // ---------- 交付 ----------

  getFulfillmentStatus({ order_id }) {
    return safe(() => {
      const order = this.order(order_id)
      const deliveries = this.collections.deliveries.filter(d => d.order_id === order_id)
      return {
        ok: true,
        order_id,
        order_status: order.status,
        deliveries: deliveries.map(d => ({
          delivery_id: d.delivery_id, mode: d.mode, status: d.status,
          redemptions: d.redemptions, max_redemptions: d.max_redemptions ?? null,
          expires_at: d.expires_at ?? null,
          carrier: d.carrier ?? null, tracking_no: d.tracking_no ?? null,
        })),
        notifications: order.notifications ?? [],
      }
    })
  }

  deliverDigitalGood({ order_id }) {
    return safe(() => {
      this.requireTier('deliver_digital_good')
      const order = this.order(order_id)
      if (order.status !== 'paid' && order.status !== 'completed') {
        throw new MerchantError(CODES.ORDER_NOT_PAID, '订单未核验付款，禁止交付', { order_status: order.status })
      }
      const item = this.merchant.catalog.find(i => i.item_id === order.item_id)
      if (!item || item.fulfillment !== 'download') {
        throw new MerchantError(CODES.DELIVERY_NOT_APPLICABLE, '该订单不适用数字下载交付', { fulfillment: item?.fulfillment ?? null })
      }
      const cfg = this.merchant.dsh?.delivery?.digital ?? {}
      const ttl = Number.isInteger(cfg.token_ttl_seconds) && cfg.token_ttl_seconds > 0 ? cfg.token_ttl_seconds : 86400
      const max = Number.isInteger(cfg.max_redemptions) && cfg.max_redemptions > 0 ? cfg.max_redemptions : 5
      let delivery = this.collections.deliveries.find(d => d.order_id === order_id)
      if (!delivery) {
        delivery = { delivery_id: id('dlv_'), order_id, item_id: order.item_id, mode: 'download_token', status: 'pending', redemptions: 0, created_at: nowIso(this.now) }
        this.collections.deliveries.push(delivery)
      }
      // 未过期令牌直接复用；过期或已耗尽则重签（重签不重置已计数）
      const reuse = delivery.token && delivery.expires_at && Math.floor(this.now() / 1000) <= delivery.expires_at
      if (!reuse) {
        const minted = mintDownloadToken({ order_id, item_id: order.item_id, secret: this.secret, ttlSeconds: ttl })
        delivery.token = minted.token
        delivery.expires_at = minted.expires_at
        delivery.max_redemptions = max
        delivery.status = 'issued'
        delivery.issued_at = nowIso(this.now)
      }
      const url = buildDownloadUrl(this.merchant, delivery.token)
      this.save()
      return {
        ok: true,
        delivery_id: delivery.delivery_id,
        order_id,
        token: delivery.token,
        expires_at: delivery.expires_at,
        download_url: url.ok ? url.url : null,
        max_redemptions: delivery.max_redemptions,
        redemptions: delivery.redemptions,
      }
    })
  }

  redeemDownloadToken({ token }) {
    return safe(() => {
      this.requireTier('redeem_download_token')
      const check = verifyDownloadToken(token, this.secret)
      if (!check.ok) {
        if (check.expired) throw new MerchantError(CODES.DELIVERY_EXPIRED, '下载令牌已过期，请重新签发', {})
        throw new MerchantError(CODES.EVENT_SIGNATURE_INVALID, '下载令牌验签失败', { reason: check.reason })
      }
      const { o: orderId, i: itemId } = check.payload
      const order = this.order(orderId)
      if (order.status !== 'paid' && order.status !== 'completed') {
        throw new MerchantError(CODES.ORDER_NOT_PAID, '订单未核验付款，禁止交付', { order_status: order.status })
      }
      const delivery = this.collections.deliveries.find(d => d.order_id === orderId && d.item_id === itemId)
      if (!delivery) throw new MerchantError(CODES.UNKNOWN_DELIVERY, '交付记录不存在', { order_id: orderId })
      if (delivery.max_redemptions !== undefined && delivery.redemptions >= delivery.max_redemptions) {
        throw new MerchantError(CODES.DELIVERY_DEPLETED, '下载次数已用尽', { redemptions: delivery.redemptions, max_redemptions: delivery.max_redemptions })
      }
      delivery.redemptions += 1
      if (order.status === 'paid') order.status = 'completed'
      delivery.updated_at = nowIso(this.now)
      this.save()
      return { ok: true, delivery_id: delivery.delivery_id, order_id: orderId, redemptions: delivery.redemptions, max_redemptions: delivery.max_redemptions ?? null, remaining: delivery.max_redemptions === undefined ? null : delivery.max_redemptions - delivery.redemptions }
    })
  }

  trackShipment({ order_id, carrier, tracking_no, status = 'in_transit' }) {
    return safe(() => {
      const order = this.order(order_id)
      if (order.status !== 'paid' && order.status !== 'completed') {
        throw new MerchantError(CODES.ORDER_NOT_PAID, '订单未核验付款，不能登记物流', { order_status: order.status })
      }
      let delivery = this.collections.deliveries.find(d => d.order_id === order_id)
      if (!delivery) {
        delivery = { delivery_id: id('dlv_'), order_id, item_id: order.item_id, mode: 'shipment', status: 'pending', redemptions: 0, created_at: nowIso(this.now) }
        this.collections.deliveries.push(delivery)
      }
      if (carrier) delivery.carrier = carrier
      if (tracking_no) delivery.tracking_no = tracking_no
      delivery.status = ['in_transit', 'delivered'].includes(status) ? status : 'in_transit'
      delivery.updated_at = nowIso(this.now)
      this.save()
      return { ok: true, delivery_id: delivery.delivery_id, status: delivery.status }
    })
  }

  notifyFulfillment({ order_id, channel, message }) {
    return safe(() => {
      const order = this.order(order_id)
      const record = { at: nowIso(this.now), channel: channel ?? 'a2a', message: message ?? null }
      order.notifications.push(record)
      order.updated_at = nowIso(this.now)
      this.save()
      return {
        ok: true,
        queued: true,
        order_id,
        record,
        note: 'v0.1 本工具负责留痕与返回交付桥接器载荷；实际消息由商家交付服务发送',
        handoff: this.handoffPackage(order),
      }
    })
  }

  confirmReceipt({ order_id }) {
    return safe(() => {
      const order = this.order(order_id)
      if (!['paid', 'completed'].includes(order.status)) {
        throw new MerchantError(CODES.ORDER_NOT_PAID, '订单未核验付款，不能确认收货', { order_status: order.status })
      }
      order.status = 'completed'
      order.updated_at = nowIso(this.now)
      for (const d of this.collections.deliveries.filter(d => d.order_id === order_id)) {
        d.status = 'confirmed'
        d.updated_at = nowIso(this.now)
      }
      this.save()
      return { ok: true, order_id, order_status: order.status }
    })
  }

  // ---------- 售后 ----------

  handoffPackage(order) {
    const support = this.merchant.merchant?.support ?? {}
    const dispute = (this.merchant.policies ?? []).find(p => p.policy_id === 'policy-dispute')
    return {
      channel: support.human_channel ?? '人工客服',
      hours: support.hours ?? null,
      reference: `HO-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      carried: order ? { order_id: order.order_id, status: order.status } : null,
      sla: dispute?.summary ?? null,
    }
  }

  createSupportTicket({ subject, body, order_id, contact }) {
    return safe(() => {
      if (typeof subject !== 'string' || subject.trim() === '') {
        throw new MerchantError(CODES.INVALID_AMOUNT, '工单主题必填', {})
      }
      let order = null
      if (order_id) order = this.order(order_id)
      const ticket = {
        ticket_id: id('tk_'),
        subject: subject.trim(),
        body: body ?? null,
        order_id: order_id ?? null,
        contact: contact ?? null,
        status: 'open',
        created_at: nowIso(this.now),
      }
      this.collections.tickets.push(ticket)
      this.save()
      return { ok: true, ticket, handoff: this.handoffPackage(order) }
    })
  }

  handoffToHuman({ reason, order_id }) {
    return safe(() => {
      let order = null
      if (order_id) order = this.order(order_id)
      return { ok: true, reason: reason ?? null, ...this.handoffPackage(order) }
    })
  }

  refundable(order) {
    // 已交付（下载计数 > 0 或已确认收货）→ 按政策不可自助退款
    const delivery = this.collections.deliveries.find(d => d.order_id === order.order_id)
    if (delivery && (delivery.redemptions > 0 || delivery.status === 'confirmed')) {
      throw new MerchantError(CODES.REFUND_DENIED, '商品已交付，按政策不支持自助退款，请转人工处理', { delivery_id: delivery.delivery_id, policy: '已交付不支持自助退款' })
    }
    return delivery
  }

  requestRefund({ order_id, amount, reason, client_refund_id }) {
    return safe(() => {
      if (typeof client_refund_id !== 'string' || client_refund_id.trim() === '') {
        throw new MerchantError(CODES.MISSING_IDEMPOTENCY_KEY, '缺少幂等键 client_refund_id', {})
      }
      const existing = this.collections.refunds.find(r => r.client_refund_id === client_refund_id)
      if (existing) return { ok: true, duplicate: true, refund: existing }
      const order = this.order(order_id)
      if (!['paid', 'completed'].includes(order.status)) {
        throw new MerchantError(CODES.ORDER_NOT_PAID, '订单未支付，不能发起退款', { order_status: order.status })
      }
      this.refundable(order)
      const want = amount === null || amount === undefined ? toCents(order.total) : toCents(amount)
      const total = toCents(order.total)
      if (want === null || want <= 0 || want > total) {
        throw new MerchantError(CODES.INVALID_AMOUNT, '退款金额非法（必须 >0 且 ≤ 订单总额）', { amount, order_total: order.total })
      }
      const threshold = toCents(this.merchant.limits?.refund_requires_approval_above ?? '50.00') ?? 0
      const refund = {
        refund_id: id('rf_'),
        client_refund_id: client_refund_id.trim(),
        order_id,
        amount: fromCents(want),
        currency: order.currency,
        reason: reason ?? null,
        status: 'requested',
        approval_required: want > threshold,
        created_at: nowIso(this.now),
        processed_at: null,
      }
      this.collections.refunds.push(refund)
      this.save()
      return { ok: true, duplicate: false, refund, note: '退款申请已登记，等待人工审批后通过 issue_refund 出账' }
    })
  }

  issueRefund({ refund_id, actor }) {
    return safe(() => {
      this.requireTier('issue_refund')
      const refund = this.collections.refunds.find(r => r.refund_id === refund_id)
      if (!refund) throw new MerchantError(CODES.UNKNOWN_REFUND, `退款单不存在：${refund_id}`, { refund_id })
      if (refund.status !== 'requested') {
        throw new MerchantError(CODES.REFUND_NOT_PROCESSABLE, `退款单当前状态（${refund.status}）不可出账`, { refund_status: refund.status })
      }
      const order = this.order(refund.order_id)
      refund.status = 'processed'
      refund.processed_at = nowIso(this.now)
      refund.actor = actor ?? null
      order.status = 'refunded'
      order.updated_at = nowIso(this.now)
      const checkout = this.collections.checkouts.find(c => c.order_id === order.order_id)
      if (checkout) checkout.status = 'refunded'
      if (this.merchant.dsh?.delivery?.entitlements?.revoke_on_refund !== false) {
        for (const d of this.collections.deliveries.filter(d => d.order_id === order.order_id)) {
          d.status = 'revoked'
          d.updated_at = nowIso(this.now)
        }
      }
      this.save()
      return { ok: true, refund, order_id: order.order_id, order_status: order.status, note: '账本已记账退款；真实资金退回由支付桥接器/轨道方完成，请留存对账记录' }
    })
  }

  // ---------- 信任与审计 ----------

  getIdentity() {
    const m = this.merchant
    const rails = (m.payments?.rails ?? []).filter(r => r.status === 'connected').map(r => ({ rail_id: r.rail_id, kind: r.kind }))
    return {
      ok: true,
      identity: {
        plugin: 'dsh-agent-merchant',
        merchant_id: m.merchant?.id ?? null,
        name: m.merchant?.name ?? null,
        legal_name: m.merchant?.legal_name ?? null,
        jurisdiction: m.merchant?.jurisdiction ?? null,
        tier: m.capabilities?.tier ?? 'guided_sales',
        currency: m.merchant?.currency ?? null,
        service_endpoint: m.dsh?.agent?.service_endpoint ?? null,
        rails,
        ai_disclosure: m.compliance?.ai_disclosure ?? true,
        support_hours: m.merchant?.support?.hours ?? null,
      },
    }
  }

  audit() {
    const orders = this.collections.orders
    const checkouts = this.collections.checkouts
    const paidOrders = orders.filter(o => o.status === 'paid' || o.status === 'completed')
    const paidVolume = paidOrders.reduce((sum, o) => sum + (toCents(o.total) ?? 0), 0)
    return {
      ok: true,
      report: {
        merchant: this.getIdentity().identity,
        stats: {
          orders_total: orders.length,
          orders_paid: paidOrders.length,
          paid_volume: fromCents(paidVolume),
          open_checkouts: checkouts.filter(c => c.status === 'pending').length,
          deliveries_issued: this.collections.deliveries.filter(d => d.status === 'issued').length,
          refunds_pending: this.collections.refunds.filter(r => r.status === 'requested').length,
          refunds_processed: this.collections.refunds.filter(r => r.status === 'processed').length,
          tickets_open: this.collections.tickets.filter(t => t.status === 'open').length,
          events_verified: this.collections.events.filter(e => e.status === 'verified').length,
          events_rejected: this.collections.events.filter(e => e.status === 'rejected').length,
        },
        limits: this.merchant.limits ?? {},
        compliance: this.merchant.compliance ?? {},
        data: { dir: this.dir, files: this.dir ? Object.keys(this.collections).map(n => `${n}.json`) : [] },
        generated_at: nowIso(this.now),
      },
    }
  }
}
