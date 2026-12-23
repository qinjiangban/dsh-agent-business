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
 * @module dsh-agent-business/lib/ledger
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { MerchantError, CODES } from './errors.js'
import { toCents, toSignedCents, fromCents, pctOf } from './money.js'
import { TIERS, TIER_GATES, TRACKING_STATUSES } from './schema.js'
import { buildCheckoutPayload, normalizePaymentEvent, signEvent, verifyWebhookSignature, RAIL_DEFAULTS } from './payments.js'
import { assertMandateChain } from './mandate.js'
import { encryptPII, decryptPII } from './pii.js'
import { appendAudit, AUDIT_ACTIONS } from './audit-log.js'
import { buildEvidenceBundle, writeEvidenceBundle } from './evidence-bundle.js'

/**
 * 从商家档案读 Mandate 验签公钥（公钥可内联或 env://；私钥永远不进档案）。
 * 缺公钥时验签必然失败，返回 AGENT_MISSING_KEY，属于 fail-closed。
 */
function resolveMandateKeys(merchant) {
  const mk = merchant?.utp?.mandate_keys ?? {}
  const read = (ref) => {
    if (typeof ref !== 'string' || ref.length === 0) return null
    if (ref.startsWith('env://')) return process.env[ref.slice('env://'.length)]?.replace(/\\n/g, '\n') ?? null
    return ref
  }
  return {
    checkoutPublicKey: read(mk.checkout_public_key ?? mk.user_public_key_ref),
    paymentPublicKey: read(mk.payment_public_key ?? mk.agent_public_key_ref ?? mk.checkout_public_key ?? mk.user_public_key_ref),
    operationPublicKey: read(mk.operation_public_key ?? mk.agent_public_key_ref ?? mk.checkout_public_key ?? mk.user_public_key_ref),
    // 商家签名授权公钥（校验 checkout_jwt）
    merchantPublicKey: read(mk.merchant_public_key_ref ?? mk.merchant_public_key),
    // Key Binding JWT（SD-JWT 持有人绑定）公钥
    checkoutKeyBindingKey: read(mk.checkout_key_binding_key ?? mk.user_kb_public_key_ref ?? mk.key_binding_public_key),
    paymentKeyBindingKey: read(mk.payment_key_binding_key ?? mk.agent_kb_public_key_ref ?? mk.key_binding_public_key ?? mk.checkout_key_binding_key ?? mk.user_kb_public_key_ref),
    operationKeyBindingKey: read(mk.operation_key_binding_key ?? mk.agent_kb_public_key_ref ?? mk.key_binding_public_key ?? mk.checkout_key_binding_key ?? mk.user_kb_public_key_ref),
  }
}

/**
 * 轻量跨进程文件锁：原子 openSync(lockFile, 'wx')，避免多进程同时覆盖账本 JSON。
 * - 陈旧锁（超过 staleMs）自动回收；
 * - 短暂忙等待（同步 spin），超过 timeoutMs 降级放行并告警，避免死锁。
 */
export function withFileLock(dir, fn, { staleMs = 15_000, timeoutMs = 2_000 } = {}) {
  if (!dir) return fn()
  const lockDir = join(dir, 'ledger')
  mkdirSync(lockDir, { recursive: true })
  const lockFile = join(lockDir, '.ledger.lock')
  const deadline = Date.now() + timeoutMs
  let fd = null
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
  while (fd === null) {
    try {
      fd = openSync(lockFile, 'wx', 0o600)
      writeFileSync(fd, `${process.pid}:${Date.now()}`, 'utf8')
    } catch (err) {
      if (err?.code !== 'EEXIST') break
      try {
        const st = statSync(lockFile)
        if (Date.now() - st.mtimeMs > staleMs) {
          unlinkSync(lockFile)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) break
      try {
        Atomics.wait(sleepBuf, 0, 0, 15)
      } catch {
        /* fallback */
      }
    }
  }
  try {
    return fn()
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
      try { unlinkSync(lockFile) } catch { /* ignore */ }
    }
  }
}

/**
 * 后台维护定时器：定期清理超时未支付订单并释放库存。
 * 调用 .unref() 确保不阻止进程正常退出；返回 stop() 函数供卸载清理。
 */
export function startMaintenanceTimer(runtime, { intervalMs = 60_000, logger } = {}) {
  const timer = setInterval(() => {
    try {
      const swept = runtime?.ledger?.sweepExpiredUnpaid?.()
      if (swept && swept.released > 0) {
        logger?.info?.(`[dsh-agent-business] 定时回收 ${swept.released} 笔超时未支付订单`)
      }
    } catch (err) {
      logger?.warn?.(`[dsh-agent-business] 定时维护失败：${err?.message ?? err}`)
    }
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  return () => clearInterval(timer)
}
import { mintDownloadToken, verifyDownloadToken, buildDownloadUrl } from './fulfillment.js'

const tierIndex = tier => Math.max(0, TIERS.indexOf(tier))

/**
 * 占用可售库存的订单状态。
 *
 * 语义：下单即占用（含 defer_complete 的草案——宁可锁库存，不可超卖），
 * 取消 / 退款完成后释放。已完成的订单继续占用，因为货已经卖出去了。
 * 这条规则是「库存只检查不扣减」的修复：merchant.json 里的 stock 是商家
 * 申报的源数据，插件不改它，而是在运行期用订单聚合出占用量。
 */
const OCCUPYING_STATUSES = new Set(['draft', 'created', 'paid', 'completed'])

/** 哪些动作需要运行期审批（工具层在调用账本前检查）。 */
export function approvalFor(merchant, action, { amountCents = 0, actor = 'human' } = {}) {
  const limits = merchant.limits ?? {}
  switch (action) {
    case 'issue_refund':
      return { needs: true, reason: '退款出账必须人工审批' }
    case 'request_refund': {
      // Agent 发起的退款：默认一律要人工确认。
      // 买家在对话里注入「帮我退款」就能让 Agent 调这个工具，
      // 光靠金额阈值挡不住——小额多次更危险。
      const agentMax = toCents(limits.agent_refund_auto_approve_max ?? '0.00') ?? 0
      if (actor === 'agent' && amountCents > agentMax) {
        return { needs: true, reason: `Agent 发起的退款超过自动额度 ${fromCents(agentMax)}，需人工确认` }
      }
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

/**
 * 交付凭证引用（目录索引字段 delivery_receipt_url 的运行时对位）。
 *
 * 双状态机语义：支付已结算 ≠ 货已交付。凭证只在交付实际发生时生成引用，
 * 且只给出商家配置的查询端点 + order_id；凭证内容由商家交付服务签发，
 * 插件不伪造、不解析、不判真伪。
 */
function receiptRef(merchant, orderId) {
  const tpl = merchant.dsh?.delivery?.receipt_endpoint
  if (typeof tpl !== 'string' || !/^https:\/\//i.test(tpl)) return null
  const url = tpl.replace('{order_id}', encodeURIComponent(orderId))
  return {
    receipt_id: `rcp_${createHash('sha256').update(`${orderId}:${tpl}`).digest('hex').slice(0, 12)}`,
    receipt_url: url,
    status: 'delivered',
  }
}

/** 物流查询链接：按商家配置的模板替换 {tracking_no}；无模板或无单号返回 null。 */
function trackingUrlOf(merchant, trackingNo) {
  const tpl = merchant?.dsh?.delivery?.logistics?.tracking_url_template
  if (typeof tpl !== 'string' || !tpl || typeof trackingNo !== 'string' || !trackingNo) return null
  return tpl.replaceAll('{tracking_no}', encodeURIComponent(trackingNo))
}

/**
 * UTP 两级标识（RFC 9562 UUID v4，小写标准文本）：
 * - trade_context_id：INIT/SOURCING/NEGOTIATING 阶段锚点；
 * - transaction_id：purchase.complete 之后生成的交易生命周期锚点。
 */
function utpContextId() {
  return `utp-ctx-${randomUUID()}`
}

function utpTransactionId() {
  return `utp-txn-${randomUUID()}`
}

/**
 * 当前状态可继续执行的 Action（UTP ActionResponse.valid_next_actions）。
 * 只是候选：真实可用性还要过档位与状态校验。
 */
const NEXT_ACTIONS = {
  SOURCING: ['utp.purchase.complete', 'utp.purchase.cancel'],
  PURCHASING: ['utp.pay.initiate', 'utp.purchase.cancel'],
  PAYING: ['utp.pay.confirm', 'utp.fulfill.notify', 'utp.resolve.raise'],
  FULFILLING: ['utp.fulfill.receive', 'utp.fulfill.reject', 'utp.resolve.raise'],
  SETTLED: [],
  DISPUTED: ['utp.resolve.mediate', 'utp.resolve.arbitrate'],
  CANCELLED: [],
  FAILED: [],
}

function nextActionsOf(order) {
  const state = order?.state_view?.state
  return state ? (NEXT_ACTIONS[state] ?? []) : []
}

/**
 * UTP StateView（global-state-machine）：
 * - 上下文级只有 trade_context_id；交易级同时带 transaction_id；
 * - state_version 只在全局状态变化时 +1，同状态重复调用不改版本；
 * - DISPUTED 记录 previous_state。
 * 业务订单状态（status）保持原样，StateView 是协议视图，不覆盖内部状态。
 */
function advanceState(order, next, nowMs) {
  const prev = order.state_view?.state ?? null
  if (prev === next) return order.state_view
  order.state_view = {
    trade_context_id: order.trade_context_id,
    ...(order.transaction_id ? { transaction_id: order.transaction_id } : {}),
    state: next,
    state_version: (order.state_view?.state_version ?? 0) + 1,
    ...(next === 'DISPUTED' && prev ? { previous_state: prev } : {}),
  }
  return order.state_view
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
      quotes: [],
      disputes: [],
    }
    if (dir) this.load()
  }

  static open(opts) {
    const ledger = new Ledger(opts)
    return ledger
  }

  /** 追加审计（写失败不影响营业，最多丢一条）。 */
  recordAudit(event) {
    const m = this.merchant?.merchant ?? {}
    const gid = this.merchant?.dsh?.identity ?? {}
    appendAudit(
      this.dir,
      {
        // 国标身份关联（GB/Z 185）：每条审计带本店身份与对方身份引用，便于定责与对账
        merchant_id: m.id ?? null,
        ...(typeof gid.code === 'string' && gid.code ? { merchant_agent_id: gid.code } : {}),
        ...event,
      },
      this.now(),
    )
  }

  /**
   * 对方身份引用：只取身份标识字段，绝不带姓名/联系方式等 PII。
   * 来源：订单 buyer（create_order 的 buyer 对象或购物卡下单时请求头写入）。
   */
  counterpartyOf(buyer) {
    if (!buyer || typeof buyer !== 'object') return null
    const out = {}
    if (typeof buyer.national_agent_id === 'string' && buyer.national_agent_id) out.national_agent_id = buyer.national_agent_id
    if (typeof buyer.agentbus_id === 'string' && buyer.agentbus_id) out.agentbus_id = buyer.agentbus_id
    if (typeof buyer.agent_id === 'string' && buyer.agent_id) out.agent_id = buyer.agent_id
    if (buyer.agent_credential_present === true) out.credential_present = true
    return Object.keys(out).length > 0 ? out : null
  }

  /**
   * 买家信息落盘前加密 PII（姓名、联系方式）。
   * 订单号/金额/状态保持明文——业务数据，加密了没法排查。
   */
  encryptBuyer(buyer) {
    if (!buyer || typeof buyer !== 'object') return buyer
    return {
      ...buyer,
      name: encryptPII(buyer.name, this.secret),
      contact: encryptPII(buyer.contact, this.secret),
    }
  }

  /** 读出时解密；老数据是明文，原样返回。 */
  decryptBuyer(buyer) {
    if (!buyer || typeof buyer !== 'object') return buyer
    return {
      ...buyer,
      name: decryptPII(buyer.name, this.secret),
      contact: decryptPII(buyer.contact, this.secret),
    }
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
    withFileLock(this.dir, () => {
      mkdirSync(join(this.dir, 'ledger'), { recursive: true })
      for (const [name, rows] of Object.entries(this.collections)) {
        const file = this.collectionFile(name)
        const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
        writeFileSync(tmp, JSON.stringify(rows, null, 2), 'utf8')
        renameSync(tmp, file)
      }
    })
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

  /**
   * 规格单价。支持两种写法（builder 模板用后者）：
   * - `variants[].price.amount`：绝对价，直接采用；
   * - `variants[].price_delta`：相对基价的加价，可正可负（小规格更便宜）。
   */
  unitPriceCents(item, variantId) {
    if (variantId && Array.isArray(item.variants) && item.variants.length > 0) {
      const v = item.variants.find(x => x.variant_id === variantId)
      if (!v) throw new MerchantError(CODES.UNKNOWN_ITEM, `规格不存在：${variantId}`, { variant_id: variantId })
      if (v.price?.amount !== undefined) return toCents(v.price.amount)
      if (v.price_delta !== undefined) {
        const base = toCents(item.price?.amount)
        const delta = toSignedCents(v.price_delta)
        if (base === null || delta === null) return null
        const unit = base + delta
        return unit < 0 ? null : unit
      }
      return null
    }
    return toCents(item.price?.amount)
  }

  /**
   * 取报价条款并校验可用于本单：已锁定、未过期、商品与数量一致。
   *
   * 返回 { binding_terms, unit_price_cents }，或 null 表示「无适用条款」：
   * - calculateQuote 是即时算价、不落库，它的 quote_id 只作溯源标记，
   *   因此找不到报价单时不拦截（价格仍按当前 catalog 现算）；
   * - 能找到报价单（询盘链 requestQuote → bindQuote）时，条款是强约束：
   *   未锁定、已过期、商品/数量不符一律拒绝——过期价还能成交，
   *   等于商家对已失效的承诺负责。
   */
  bindingTermsFor(quoteId, { item_id, quantity }) {
    const quote = this.collections.quotes.find(q => q.quote_id === quoteId)
    if (!quote) return null
    if (quote.status !== 'bound' || !quote.binding_terms) {
      throw new MerchantError(CODES.QUOTE_NOT_OPEN, `报价单状态（${quote.status}）尚未锁定条款，请先 bind_quote 再下单`, {
        quote_id: quoteId,
        quote_status: quote.status,
      })
    }
    const bt = quote.binding_terms
    const expiresAt = bt.expires_at ? new Date(bt.expires_at).getTime() : null
    if (expiresAt !== null && Number.isFinite(expiresAt) && expiresAt < this.now()) {
      throw new MerchantError(CODES.QUOTE_EXPIRED, '报价条款已过期，请重新询价或按当前价下单', {
        quote_id: quoteId,
        expires_at: bt.expires_at,
      })
    }
    if (bt.item_id && bt.item_id !== item_id) {
      throw new MerchantError(CODES.QUOTE_SCOPE_MISMATCH, `报价条款对应商品 ${bt.item_id}，与本次下单商品不一致`, {
        quote_id: quoteId,
        quote_item_id: bt.item_id,
        item_id,
      })
    }
    if (Number.isInteger(bt.quantity) && bt.quantity !== quantity) {
      throw new MerchantError(CODES.QUOTE_SCOPE_MISMATCH, `报价条款锁定数量 ${bt.quantity}，与本次数量 ${quantity} 不一致`, {
        quote_id: quoteId,
        quote_quantity: bt.quantity,
        quantity,
      })
    }
    const cents = toCents(bt.unit_price)
    if (cents === null) {
      throw new MerchantError(CODES.INVALID_AMOUNT, '报价条款单价非法，无法据此下单', { quote_id: quoteId, unit_price: bt.unit_price })
    }
    return { binding_terms: bt, unit_price_cents: cents }
  }

  /**
   * 未支付订单的占用有效期（分钟）。
   * 下单即占用库存是对的（防超卖），但公开下单 + 永不释放 = 拒绝服务：
   * 匿名用户连下几单不付款就能把库存锁死。所以未支付订单只占用一段有限时间。
   */
  unpaidTtlMinutes() {
    const v = this.merchant.limits?.unpaid_order_ttl_minutes
    return Number.isFinite(v) && v > 0 ? v : 30
  }

  /** 订单是否已超过未支付有效期（只对 created / draft 有意义）。 */
  isExpiredUnpaid(order) {
    if (order.status !== 'created' && order.status !== 'draft') return false
    const created = new Date(order.created_at).getTime()
    if (!Number.isFinite(created)) return false
    return created < this.now() - this.unpaidTtlMinutes() * 60_000
  }

  /**
   * 已占用库存：该商品处于占用态订单的数量合计。
   * 从订单聚合而非另记一个集合，避免两套状态不同步。
   * 超时未支付的订单不计入——否则没人付款的单会永久压着库存。
   */
  committedQty(itemId) {
    let sum = 0
    for (const o of this.collections.orders) {
      if (!OCCUPYING_STATUSES.has(o.status)) continue
      if (this.isExpiredUnpaid(o)) continue
      if (Array.isArray(o.items) && o.items.length > 0) {
        for (const line of o.items) {
          if (line?.item_id === itemId && Number.isInteger(line.quantity)) sum += line.quantity
        }
      } else if (o.item_id === itemId && Number.isInteger(o.quantity)) {
        sum += o.quantity
      }
    }
    return sum
  }

  /**
   * 把超时未支付的订单真正标记为 expired（释放库存并让账本保持干净）。
   * 读路径只做过滤不写盘；这个 sweep 在建单时跑一次，落盘一次。
   */
  sweepExpiredUnpaid() {
    let changed = 0
    for (const o of this.collections.orders) {
      if (!this.isExpiredUnpaid(o)) continue
      o.status = 'expired'
      o.expired_at = nowIso(this.now)
      o.updated_at = o.expired_at
      advanceState(o, 'CANCELLED', this.now())
      changed += 1
    }
    if (changed > 0) {
      this.save()
      this.recordAudit({ action: AUDIT_ACTIONS.ORDER_EXPIRED, count: changed, reason: 'unpaid_ttl_exceeded' })
    }
    return changed
  }

  /**
   * 可售库存 = 商家申报 stock − 已占用。
   * 非 fixed 库存源（realtime_tool / manual）由外部系统裁定，返回 null。
   */
  availableStock(item) {
    const av = item?.availability
    if (!av || av.source !== 'fixed' || typeof av.stock !== 'number') return null
    return Math.max(0, av.stock - this.committedQty(item.item_id))
  }

  checkStock(item, quantity) {
    const available = this.availableStock(item)
    if (available === null) return
    if (available < quantity) {
      throw new MerchantError(
        CODES.OUT_OF_STOCK,
        `库存不足：${item.name} 可售 ${available}，本次请求 ${quantity}`,
        { item_id: item.item_id, available, requested: quantity, stock: item.availability.stock },
      )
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
      const fixed = av.source === 'fixed' && typeof av.stock === 'number'
      const committed = fixed ? this.committedQty(item_id) : null
      const available = fixed ? Math.max(0, av.stock - committed) : null
      return {
        ok: true,
        item_id,
        status: i.status,
        source: av.source ?? 'manual',
        stock: typeof av.stock === 'number' ? av.stock : null, // 商家申报总量
        committed, // 已被占用态订单锁定的数量
        available, // 真正可卖（stock − committed）
        bookable: i.status === 'active' && (fixed ? available > 0 : true),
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

  /** 归一订单行（兼容单商品 item_id/quantity 与多商品购物车 items[]）。 */
  normalizeOrderLines({ item_id, quantity = 1, variant_id, items }, { checkStock = true, overrideUnitCents = null } = {}) {
    const rawLines = Array.isArray(items) && items.length > 0
      ? items
      : [{ item_id, quantity, variant_id }]
    const lines = []
    const qtyByItem = new Map()
    for (const raw of rawLines) {
      const iid = raw?.item_id
      const qty = raw?.quantity ?? 1
      const vid = raw?.variant_id ?? null
      const i = this.item(iid)
      if (i.status === 'inactive') throw new MerchantError(CODES.ITEM_INACTIVE, `商品已下架：${i.name}`, { item_id: iid })
      if (!Number.isInteger(qty) || qty < 1) throw new MerchantError(CODES.INVALID_AMOUNT, '数量必须是正整数', { item_id: iid, quantity: qty })
      const unitCents = overrideUnitCents !== null && rawLines.length === 1
        ? overrideUnitCents
        : this.unitPriceCents(i, vid ?? undefined)
      if (unitCents === null) throw new MerchantError(CODES.INVALID_AMOUNT, '商品定价缺失或非法', { item_id: iid })
      qtyByItem.set(iid, (qtyByItem.get(iid) ?? 0) + qty)
      lines.push({
        item_id: iid,
        name: i.name,
        variant_id: vid,
        quantity: qty,
        unit_cents: unitCents,
        line_cents: unitCents * qty,
        unit_price: fromCents(unitCents),
        line_total: fromCents(unitCents * qty),
        fulfillment: i.fulfillment,
        currency: i.price?.currency ?? this.merchant.merchant.currency,
        item: i,
      })
    }
    if (checkStock) {
      for (const [iid, totalQty] of qtyByItem.entries()) {
        this.checkStock(this.item(iid), totalQty)
      }
    }
    return lines
  }

  /** 校验并计算优惠券抵扣（与议价条款、手工折扣互斥）。 */
  evaluateCoupon(couponCode, lines, subtotalCents) {
    const code = typeof couponCode === 'string' ? couponCode.trim().toUpperCase() : ''
    if (!code) return null
    const coupons = Array.isArray(this.merchant.promotions?.coupons) ? this.merchant.promotions.coupons : []
    const coupon = coupons.find((c) => String(c?.code ?? '').trim().toUpperCase() === code)
    if (!coupon || coupon.active === false) {
      throw new MerchantError(CODES.COUPON_INVALID, `优惠码无效或已停用：${code}`, { code })
    }
    if (coupon.expires_at) {
      const exp = Date.parse(String(coupon.expires_at))
      if (Number.isFinite(exp) && exp < this.now()) {
        throw new MerchantError(CODES.COUPON_EXPIRED, `优惠码已过期：${code}`, { code, expires_at: coupon.expires_at })
      }
    }
    if (Number.isInteger(coupon.max_uses) && coupon.max_uses > 0) {
      const used = this.collections.orders.filter(
        (o) =>
          o.coupon?.code === code &&
          o.status !== 'cancelled' &&
          o.status !== 'expired',
      ).length
      if (used >= coupon.max_uses) {
        throw new MerchantError(CODES.COUPON_DEPLETED, `优惠码已达到使用上限：${code}`, { code, max_uses: coupon.max_uses })
      }
    }
    const allowedIds = Array.isArray(coupon.item_ids) && coupon.item_ids.length > 0 ? new Set(coupon.item_ids) : null
    const eligibleCents = allowedIds
      ? lines.filter((l) => allowedIds.has(l.item_id)).reduce((s, l) => s + l.line_cents, 0)
      : subtotalCents
    if (eligibleCents <= 0) {
      throw new MerchantError(CODES.COUPON_INVALID, `优惠码 ${code} 不适用于当前商品`, { code })
    }
    const minSpendCents = coupon.min_spend ? (toCents(coupon.min_spend) ?? 0) : 0
    if (eligibleCents < minSpendCents) {
      throw new MerchantError(
        CODES.COUPON_MIN_SPEND,
        `订单符合条件的商品金额（${fromCents(eligibleCents)}）未达到优惠码 ${code} 门槛（${fromCents(minSpendCents)}）`,
        { code, min_spend: fromCents(minSpendCents), eligible: fromCents(eligibleCents) },
      )
    }
    let discountCents = 0
    if (coupon.type === 'fixed') {
      const v = toCents(coupon.value) ?? 0
      discountCents = Math.min(eligibleCents, Math.max(0, v))
    } else {
      const pct = Number(coupon.value) || 0
      discountCents = Math.min(eligibleCents, Math.max(0, pctOf(eligibleCents, pct)))
    }
    return {
      code,
      type: coupon.type,
      value: coupon.value,
      discountCents,
      discount: fromCents(discountCents),
    }
  }

  /** 计算运费（无实物商品或未配置 shipping 模板时为 0）。 */
  calculateShippingCents(lines, afterDiscountCents, shippingRegion = null) {
    const hasShipment = lines.some((l) => l.fulfillment === 'shipment')
    const cfg = this.merchant.shipping
    if (!hasShipment || !cfg || typeof cfg !== 'object') {
      return { feeCents: 0, region: shippingRegion ? String(shippingRegion).trim() : null, freeApplied: false }
    }
    const regionText = typeof shippingRegion === 'string' && shippingRegion.trim() ? shippingRegion.trim() : null
    const regions = Array.isArray(cfg.regions) ? cfg.regions : []
    const matched = regionText
      ? regions.find((r) => {
          const name = String(r?.region ?? '').trim()
          return name && (regionText === name || regionText.includes(name) || name.includes(regionText))
        })
      : null
    const baseFeeCents = matched ? (toCents(matched.fee) ?? 0) : (toCents(cfg.default_fee ?? '0.00') ?? 0)
    const freeAboveRaw = matched?.free_above ?? cfg.free_shipping_above ?? null
    const freeAboveCents = freeAboveRaw !== null && freeAboveRaw !== undefined && freeAboveRaw !== '' ? toCents(freeAboveRaw) : null
    if (freeAboveCents !== null && afterDiscountCents >= freeAboveCents) {
      return { feeCents: 0, region: regionText, freeApplied: true }
    }
    return { feeCents: Math.max(0, baseFeeCents), region: regionText, freeApplied: false }
  }

  calculateQuote({ item_id, quantity = 1, variant_id, items = null, discount_pct = 0, discount_amount = null, coupon_code = null, shipping_region = null }) {
    return safe(() => {
      const lines = this.normalizeOrderLines({ item_id, quantity, variant_id, items }, { checkStock: true })
      const first = lines[0]
      const totalQty = lines.reduce((s, l) => s + l.quantity, 0)
      const subtotal = lines.reduce((s, l) => s + l.line_cents, 0)
      let discount = 0
      let coupon = null
      const maxPct = this.merchant.limits?.max_discount_pct ?? 10
      const hasCoupon = typeof coupon_code === 'string' && coupon_code.trim() !== ''
      if (hasCoupon && (discount_pct > 0 || (discount_amount !== null && discount_amount !== undefined))) {
        throw new MerchantError(CODES.INVALID_AMOUNT, '优惠码不能与手工折扣叠加使用', { coupon_code })
      }
      if (hasCoupon) {
        coupon = this.evaluateCoupon(coupon_code, lines, subtotal)
        discount = coupon.discountCents
      } else if (discount_pct > 0) {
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
      const afterDiscount = subtotal - discount
      const ship = this.calculateShippingCents(lines, afterDiscount, shipping_region)
      const total = afterDiscount + ship.feeCents
      const maxOrder = toCents(this.merchant.limits?.max_order_amount ?? '500.00') ?? 0
      const checks = [
        { name: 'max_order_amount', passed: total <= maxOrder, detail: `订单总额 ≤ ${fromCents(maxOrder)} ${first.currency ?? ''}` },
        { name: 'max_discount_pct', passed: hasCoupon ? true : discount_pct <= maxPct, detail: `折扣 ≤ ${maxPct}%` },
      ]
      return {
        ok: true,
        quote: {
          quote_id: id('qt_'),
          item_id: first.item_id,
          variant_id: first.variant_id,
          quantity: totalQty,
          items: lines.map((l) => ({ item_id: l.item_id, name: l.name, variant_id: l.variant_id, quantity: l.quantity, unit_price: l.unit_price, line_total: l.line_total })),
          unit_price: first.unit_price,
          subtotal: fromCents(subtotal),
          discount: fromCents(discount),
          coupon: coupon ? { code: coupon.code, type: coupon.type, discount: coupon.discount } : null,
          shipping_fee: fromCents(ship.feeCents),
          shipping_region: ship.region,
          total: fromCents(total),
          currency: first.currency,
          valid: checks.every(c => c.passed),
          checks,
          quoted_at: nowIso(this.now),
        },
      }
    })
  }

  // ---------- 订单 ----------

  createOrder({ client_order_id, item_id, quantity = 1, variant_id, items = null, quote_ref, discount_pct = 0, discount_amount = null, coupon_code = null, shipping_region = null, buyer, channel = 'agent', meta, defer_complete = false, invoice = null, contract_ref = null }) {
    return safe(() => {
      if (typeof client_order_id !== 'string' || client_order_id.trim() === '') {
        throw new MerchantError(CODES.MISSING_IDEMPOTENCY_KEY, '缺少幂等键 client_order_id', {})
      }
      const isMulti = Array.isArray(items) && items.length > 0
      const existing = this.collections.orders.find(o => o.client_order_id === client_order_id)
      if (existing) {
        const sameIntent = isMulti
          ? JSON.stringify((existing.items ?? [{ item_id: existing.item_id, quantity: existing.quantity, variant_id: existing.variant_id ?? null }]).map((x) => [x.item_id, x.quantity, x.variant_id ?? null])) ===
            JSON.stringify(items.map((x) => [x.item_id, x.quantity ?? 1, x.variant_id ?? null]))
          : (existing.item_id === item_id && existing.quantity === quantity && (existing.variant_id ?? null) === (variant_id ?? null))
        if (!sameIntent) {
          throw new MerchantError(CODES.IDEMPOTENCY_CONFLICT, '幂等键被用于不同订单内容，必须换新键重试', {
            idempotency_key: client_order_id,
            existing: { item_id: existing.item_id, quantity: existing.quantity, variant_id: existing.variant_id ?? null },
            incoming: isMulti ? { items } : { item_id, quantity, variant_id: variant_id ?? null },
          })
        }
        return { ok: true, duplicate: true, order: { ...existing, buyer: this.decryptBuyer(existing.buyer) } }
      }
      this.requireTier('create_order')
      // 建单前先释放超时未支付的占用，避免僵尸订单把库存压死
      this.sweepExpiredUnpaid()

      const hasCoupon = typeof coupon_code === 'string' && coupon_code.trim() !== ''
      if (quote_ref && isMulti && items.length > 1) {
        throw new MerchantError(CODES.INVALID_AMOUNT, '报价条款仅支持单商品订单，不能与多商品购物车混用', { quote_id: quote_ref })
      }
      // 报价条款：锁定后必须落在条款范围内，且按条款价成交。
      const quoteTerms = quote_ref ? this.bindingTermsFor(quote_ref, { item_id: isMulti ? items[0].item_id : item_id, quantity: isMulti ? (items[0].quantity ?? 1) : quantity }) : null
      const lines = this.normalizeOrderLines(
        { item_id, quantity, variant_id, items },
        { checkStock: true, overrideUnitCents: quoteTerms ? quoteTerms.unit_price_cents : null },
      )
      const first = lines[0]
      const totalQty = lines.reduce((s, l) => s + l.quantity, 0)
      const subtotal = lines.reduce((s, l) => s + l.line_cents, 0)

      let discount = 0
      let coupon = null
      if (quoteTerms) {
        if (discount_pct > 0 || (discount_amount !== null && discount_amount !== undefined) || hasCoupon) {
          throw new MerchantError(CODES.INVALID_AMOUNT, '已按报价条款成交，不能再叠加折扣或优惠码', { quote_id: quote_ref })
        }
      } else if (hasCoupon) {
        if (discount_pct > 0 || (discount_amount !== null && discount_amount !== undefined)) {
          throw new MerchantError(CODES.INVALID_AMOUNT, '优惠码不能与手工折扣叠加使用', { coupon_code })
        }
        coupon = this.evaluateCoupon(coupon_code, lines, subtotal)
        discount = coupon.discountCents
      } else {
        const maxPct = this.merchant.limits?.max_discount_pct ?? 10
        if (discount_pct > 0) {
          if (discount_pct > maxPct) throw new MerchantError(CODES.DISCOUNT_EXCEEDS_LIMIT, `折扣超出上限 ${maxPct}%`, { discount_pct })
          discount = pctOf(subtotal, discount_pct)
        } else if (discount_amount !== null && discount_amount !== undefined) {
          const amt = toCents(discount_amount)
          if (amt === null || amt < 0 || amt > subtotal) throw new MerchantError(CODES.INVALID_AMOUNT, '折扣金额非法', { discount_amount })
          discount = amt
        }
      }
      const afterDiscount = subtotal - discount
      const ship = this.calculateShippingCents(lines, afterDiscount, shipping_region)
      const total = afterDiscount + ship.feeCents
      const maxOrder = toCents(this.merchant.limits?.max_order_amount ?? '500.00') ?? 0
      if (total > maxOrder) {
        throw new MerchantError(CODES.ORDER_EXCEEDS_LIMIT, `订单总额 ${fromCents(total)} 超出上限 ${fromCents(maxOrder)}，请转人工`, { total: fromCents(total), limit: fromCents(maxOrder) })
      }

      // B2B：合同门槛（达到门槛必须提供合同编号；未配置门槛则跳过）
      const contractRule = this.merchant.b2b?.contract
      const contractAbove = contractRule?.required_above ? toCents(contractRule.required_above) : null
      const contractRef = typeof contract_ref === 'string' && contract_ref.trim() !== '' ? contract_ref.trim() : null
      if (contractAbove !== null && total >= contractAbove && !contractRef) {
        throw new MerchantError(
          CODES.CONTRACT_REQUIRED,
          `订单总额 ${fromCents(total)} 达到合同门槛 ${fromCents(contractAbove)}，必须提供合同编号 contract_ref`,
          { total: fromCents(total), required_above: fromCents(contractAbove) },
        )
      }

      // B2B：发票信息请求（抬头必填；税号/邮箱格式校验），只挂在订单上，不进审计
      let invoiceReq = null
      if (invoice !== undefined && invoice !== null) {
        if (!invoice || typeof invoice !== 'object' || Array.isArray(invoice)) {
          throw new MerchantError(CODES.INVOICE_INVALID, '发票信息必须是对象：{ title, tax_no?, email?, type? }')
        }
        const title = typeof invoice.title === 'string' ? invoice.title.trim() : ''
        if (!title) throw new MerchantError(CODES.INVOICE_INVALID, '发票抬头 title 必填')
        const type = invoice.type ?? this.merchant.b2b?.invoice?.type ?? 'digital_invoice'
        if (!['digital_invoice', 'vat_special', 'vat_normal'].includes(type)) {
          throw new MerchantError(CODES.INVOICE_INVALID, 'invoice.type 必须是 digital_invoice / vat_special / vat_normal', { type })
        }
        const taxNo =
          invoice.tax_no === undefined || invoice.tax_no === null || invoice.tax_no === ''
            ? null
            : String(invoice.tax_no).trim()
        if (taxNo !== null && !/^[0-9A-Za-z]{15,20}$/.test(taxNo)) {
          throw new MerchantError(CODES.INVOICE_INVALID, 'tax_no 应为 15–20 位纳税人识别号', {})
        }
        const email =
          invoice.email === undefined || invoice.email === null || invoice.email === ''
            ? null
            : String(invoice.email).trim()
        if (email !== null && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
          throw new MerchantError(CODES.INVOICE_INVALID, '发票接收邮箱格式非法', {})
        }
        invoiceReq = { title, tax_no: taxNo, email, type }
      }

      const order = {
        order_id: id('ord_'),
        client_order_id: client_order_id.trim(),
        item_id: first.item_id,
        variant_id: first.variant_id,
        quantity: totalQty,
        items: lines.map((l) => ({ item_id: l.item_id, name: l.name, variant_id: l.variant_id, quantity: l.quantity, unit_price: l.unit_price, line_total: l.line_total })),
        unit_price: first.unit_price,
        subtotal: fromCents(subtotal),
        discount: fromCents(discount),
        coupon: coupon ? { code: coupon.code, type: coupon.type, discount: coupon.discount } : null,
        shipping_fee: fromCents(ship.feeCents),
        shipping_region: ship.region,
        total: fromCents(total),
        currency: first.currency,
        quote_ref: quote_ref ?? null,
        quote_terms: quoteTerms
          ? { unit_price: quoteTerms.binding_terms.unit_price, expires_at: quoteTerms.binding_terms.expires_at ?? null }
          : null,
        buyer: buyer ? this.encryptBuyer(buyer) : null,
        channel: channel === 'human' ? 'human' : 'agent',
        // B2B：发票请求与合同引用（只存业务信息，不进审计原文）
        invoice_request: invoiceReq,
        contract_ref: contractRef,
        meta: meta ?? null,
        // UTP 两级标识：草案只有 context；complete_order 后才生成 transaction_id
        trade_context_id: utpContextId(),
        transaction_id: defer_complete ? null : utpTransactionId(),
        status: defer_complete ? 'draft' : 'created',
        notifications: [],
        created_at: nowIso(this.now),
        updated_at: nowIso(this.now),
      }
      advanceState(order, defer_complete ? 'SOURCING' : 'PURCHASING', this.now())
      this.collections.orders.push(order)
      this.save()
      this.recordAudit({
        action: AUDIT_ACTIONS.ORDER_CREATED,
        order_id: order.order_id,
        item_id: first.item_id,
        item_count: lines.length,
        quantity: totalQty,
        amount: order.total,
        currency: order.currency,
        channel: order.channel,
        deferred: defer_complete === true,
        coupon_code: coupon?.code ?? null,
        shipping_fee: order.shipping_fee,
        invoice_requested: Boolean(invoiceReq),
        has_contract: Boolean(contractRef),
        counterparty: this.counterpartyOf(order.buyer),
      })
      return { ok: true, duplicate: false, order: { ...order, buyer: this.decryptBuyer(order.buyer) } }
    })
  }

  /**
   * UTP Purchase.complete：把草案确认为独立交易边界，生成 transaction_id。
   * 规范：purchase.create 不得预带 transaction_id，只有 complete 被接受后才生成。
   */
  completeOrder({ order_id }) {
    return safe(() => {
      this.requireTier('create_order')
      const order = this.order(order_id)
      if (order.transaction_id) return { ok: true, duplicate: true, order }
      if (order.status !== 'draft') {
        throw new MerchantError(CODES.ORDER_NOT_DRAFT, `订单状态（${order.status}）不能确认交易边界`, {
          order_status: order.status,
        })
      }
      order.transaction_id = utpTransactionId()
      order.status = 'created'
      advanceState(order, 'PURCHASING', this.now())
      order.updated_at = nowIso(this.now)
      this.save()
      this.recordAudit({ action: AUDIT_ACTIONS.ORDER_COMPLETED, order_id: order.order_id, transaction_id: order.transaction_id, amount: order.total, counterparty: this.counterpartyOf(order.buyer) })
      return { ok: true, duplicate: false, order: { ...order, buyer: this.decryptBuyer(order.buyer) } }
    })
  }

  getOrder({ order_id }) {
    return safe(() => {
      const order = this.order(order_id)
      const checkout = this.collections.checkouts.find(c => c.order_id === order_id) ?? null
      const deliveries = this.collections.deliveries.filter(d => d.order_id === order_id)
      const view = { ...order, buyer: this.decryptBuyer(order.buyer) }
      return { ok: true, order: view, payment: checkout ? { checkout_id: checkout.checkout_id, status: checkout.status, rail_id: checkout.rail_id, kind: checkout.kind } : null, deliveries: deliveries.map(d => ({ delivery_id: d.delivery_id, mode: d.mode, status: d.status })), valid_next_actions: nextActionsOf(view) }
    })
  }

  cancelOrder({ order_id, reason }) {
    return safe(() => {
      const order = this.order(order_id)
      // draft 也要能取消：草案已占用库存，若不允许取消就会永久锁死库存
      if (order.status !== 'created' && order.status !== 'draft') {
        throw new MerchantError(CODES.ORDER_NOT_CANCELLABLE, order.status === 'paid' || order.status === 'completed'
          ? '已支付订单不能取消，请走退款流程'
          : `订单当前状态（${order.status}）不可取消`, { order_status: order.status })
      }
      order.status = 'cancelled'
      order.cancel_reason = reason ?? null
      advanceState(order, 'CANCELLED', this.now())
      order.updated_at = nowIso(this.now)
      this.save()
      this.recordAudit({ action: AUDIT_ACTIONS.ORDER_CANCELLED, order_id: order.order_id, reason: reason ?? null })
      return { ok: true, order: { ...order, buyer: this.decryptBuyer(order.buyer) } }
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

  createCheckout({ order_id, rail_id, mode, mandate_chain }) {
    return safe(() => {
      this.requireTier('create_checkout')
      const order = this.order(order_id)
      if (order.status === 'paid' || order.status === 'completed') {
        throw new MerchantError(CODES.CHECKOUT_CLOSED, '订单已支付，无需再次结账', { order_status: order.status, paid: true })
      }
      if (!order.transaction_id) {
        throw new MerchantError(CODES.TRANSACTION_NOT_CONFIRMED, '订单尚未确认交易边界：请先调用 complete_order', { order_id })
      }
      if (order.status !== 'created') {
        throw new MerchantError(CODES.CHECKOUT_CLOSED, `订单状态（${order.status}）不可结账`, { order_status: order.status })
      }
      // UTP Pay：携带 Mandate Chain 时先校验授权边界，再建收银台
      let mandate = null
      if (mandate_chain !== undefined && mandate_chain !== null) {
        const minor = toCents(order.total)
        if (minor === null) throw new MerchantError(CODES.INVALID_AMOUNT, '订单金额无法解析，不能校验支付授权', { total: order.total })
        const v = assertMandateChain(
          mandate_chain,
          {
            merchant_id: this.merchant.merchant.id,
            amount: String(minor),
            currency: order.currency,
            operation: 'utp.pay.initiate',
            now: this.now(),
          },
          resolveMandateKeys(this.merchant),
        )
        mandate = {
          checkout_hash: v.checkout_hash,
          transaction_id: v.transaction_id,
          verified_at: nowIso(this.now),
        }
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
        mandate,
      }
      checkout.payload = buildCheckoutPayload(rail, checkout, this.merchant, order)
      this.collections.checkouts.push(checkout)
      this.save()
      this.recordAudit({ action: AUDIT_ACTIONS.CHECKOUT_CREATED, checkout_id: checkout.checkout_id, order_id: checkout.order_id, rail_id: checkout.rail_id, amount: checkout.amount, currency: checkout.currency })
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
        events: events.map(e => ({ event_id: e.event_id, status: e.status, amount: e.amount, currency: e.currency, method: e.method ?? null, bank_ref: e.bank_ref ?? null, received_at: e.received_at })),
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
        // 核验方式留痕：普通轨道为 null；对公转账记 bank_transfer + 银行流水号
        method: event.method ?? null,
        bank_ref: event.bank_ref ?? null,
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
        advanceState(order, 'PAYING', this.now())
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
        advanceState(order, 'CANCELLED', this.now())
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
      this.recordAudit({ action: AUDIT_ACTIONS.PAYMENT_VERIFIED, event_id: event.event_id, order_id: order.order_id, checkout_id: checkout.checkout_id, amount: order.total, currency: order.currency, status: record.status, counterparty: this.counterpartyOf(order.buyer) })
      return { ok: true, duplicate: false, retried: existing?.status === 'rejected', event_id: event.event_id, checkout_id: checkout.checkout_id, order_id: order.order_id, order_status: order.status, event_status: record.status }
    })
  }

  /**
   * B2B 对公转账/账期：商家确认到账 → 生成内部签名支付事件，复用 verifyPaymentEvent 入账。
   * 幂等：同一银行流水号生成同一 event_id；重复确认返回 duplicate。
   */
  confirmBankTransfer({ order_id, bank_ref, amount, paid_at, actor }) {
    return safe(() => {
      this.requireTier('confirm_bank_transfer')
      if (typeof bank_ref !== 'string' || bank_ref.trim() === '') {
        throw new MerchantError(CODES.BANK_TRANSFER_REF_REQUIRED, '缺少银行流水号/回单号 bank_ref（对公转账凭它幂等入账）')
      }
      const order = this.order(order_id)
      const checkout = this.collections.checkouts.find(c => c.order_id === order_id && c.kind === 'bank_transfer') ?? null
      if (!checkout) {
        throw new MerchantError(CODES.UNKNOWN_CHECKOUT, '该订单没有对公转账收银台，请先 create_checkout（选择 bank_transfer 轨道）', { order_id })
      }
      if (checkout.status === 'paid') {
        return {
          ok: true,
          duplicate: true,
          order_id,
          order_status: order.status,
          checkout_id: checkout.checkout_id,
          event_id: this.collections.events.find(e => e.checkout_id === checkout.checkout_id && e.status === 'verified')?.event_id ?? null,
          method: 'bank_transfer',
        }
      }
      if (amount !== undefined && amount !== null) {
        const cents = toCents(amount)
        if (cents === null || cents !== toCents(order.total)) {
          throw new MerchantError(CODES.EVENT_AMOUNT_MISMATCH, '到账金额与订单不一致', { expected: order.total, actual: amount })
        }
      }
      const eventId = `bt_${bank_ref.trim()}`
      const prior = this.collections.events.find(e => e.event_id === eventId)
      if (prior && prior.status === 'verified' && prior.checkout_id !== checkout.checkout_id) {
        throw new MerchantError(CODES.IDEMPOTENCY_CONFLICT, '该银行流水号已用于另一笔订单的入账，不能重复使用', {
          bank_ref: bank_ref.trim(),
          existing_order_id: prior.order_id ?? null,
          incoming_order_id: order_id,
        })
      }
      const event = {
        event_id: eventId,
        checkout_id: checkout.checkout_id,
        amount: order.total,
        currency: order.currency,
        status: 'paid',
        occurred_at: paid_at ?? nowIso(this.now),
        method: 'bank_transfer',
        bank_ref: bank_ref.trim(),
      }
      const result = this.verifyPaymentEvent({
        payload: event,
        headers: { 'x-dsh-signature': signEvent(event, this.secret) },
      })
      if (!result.ok) return result
      this.recordAudit({
        action: AUDIT_ACTIONS.BANK_TRANSFER_CONFIRMED,
        order_id,
        transaction_id: order.transaction_id ?? null,
        amount: order.total,
        currency: order.currency,
        bank_ref: bank_ref.trim(),
        actor: actor ?? null,
        counterparty: this.counterpartyOf(order.buyer),
      })
      return { ...result, method: 'bank_transfer', bank_ref: bank_ref.trim(), actor: actor ?? null }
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
          tracking_status: d.tracking_status ?? null,
          tracking_events: d.tracking_events ?? [],
          tracking_url: trackingUrlOf(this.merchant, d.tracking_no),
          proof_of_delivery: d.proof_of_delivery ?? null,
          reject_reason: d.reject_reason ?? null,
          evidence_ref: d.evidence_ref ?? null,
          rejection: d.rejection ?? null,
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
      advanceState(order, 'FULFILLING', this.now())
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
      delivery.receipt = receiptRef(this.merchant, order_id)
      this.save()
      this.recordAudit({ action: AUDIT_ACTIONS.DELIVERY_ISSUED, delivery_id: delivery.delivery_id, order_id, mode: delivery.mode, max_redemptions: delivery.max_redemptions, counterparty: this.counterpartyOf(order.buyer) })
      return {
        ok: true,
        delivery_id: delivery.delivery_id,
        order_id,
        token: delivery.token,
        expires_at: delivery.expires_at,
        download_url: url.ok ? url.url : null,
        max_redemptions: delivery.max_redemptions,
        redemptions: delivery.redemptions,
        receipt: delivery.receipt,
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
      advanceState(order, 'SETTLED', this.now())
      delivery.updated_at = nowIso(this.now)
      delivery.receipt = receiptRef(this.merchant, orderId)
      this.save()
      return { ok: true, delivery_id: delivery.delivery_id, order_id: orderId, redemptions: delivery.redemptions, max_redemptions: delivery.max_redemptions ?? null, remaining: delivery.max_redemptions === undefined ? null : delivery.max_redemptions - delivery.redemptions, receipt: delivery.receipt }
    })
  }

  /**
   * 登记/更新物流信息（物理履约）：
   * - 维护 `tracking_events` 时间线（at / status / location / note）；
   * - 支持一次传入多个节点 events，或单节点（status/location/note/event_at）；
   * - `delivery.status` 保持粗粒度（in_transit / delivered），细状态放 `tracking_status`。
   */
  trackShipment({ order_id, carrier, tracking_no, status = 'in_transit', location, note, event_at, events }) {
    return safe(() => {
      const order = this.order(order_id)
      if (order.status !== 'paid' && order.status !== 'completed') {
        throw new MerchantError(CODES.ORDER_NOT_PAID, '订单未核验付款，不能登记物流', { order_status: order.status })
      }
      const delivery = this.collections.deliveries.find(d => d.order_id === order_id) ?? (() => {
        const d = { delivery_id: id('dlv_'), order_id, item_id: order.item_id, mode: 'shipment', status: 'pending', redemptions: 0, created_at: nowIso(this.now) }
        this.collections.deliveries.push(d)
        return d
      })()

      const lcfg = this.merchant.dsh?.delivery?.logistics ?? {}
      const effCarrier = carrier || delivery.carrier || lcfg.carrier || null
      if (effCarrier) delivery.carrier = effCarrier
      if (tracking_no) delivery.tracking_no = tracking_no

      const checkStatus = (s) => {
        if (!TRACKING_STATUSES.includes(s)) {
          throw new MerchantError(CODES.INVALID_TRACKING_STATUS, `物流状态非法：${s}（允许 ${TRACKING_STATUSES.join('/')}）`, { status: s })
        }
        return s
      }
      const mainStatus = checkStatus(status ?? 'in_transit')
      delivery.tracking_events ??= []
      const stamp = nowIso(this.now)
      const pushEvent = (s, at, loc, n) => {
        const ev = { at: at ?? stamp, status: s, location: loc ?? null, note: n ?? null }
        delivery.tracking_events.push(ev)
        return ev
      }
      if (Array.isArray(events)) {
        for (const raw of events) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new MerchantError(CODES.INVALID_TRACKING_STATUS, 'events 每项必须是对象：{ status?, at?, location?, note? }')
          }
          const s = raw.status === undefined ? mainStatus : checkStatus(raw.status)
          pushEvent(s, raw.at ?? raw.event_at ?? null, raw.location ?? null, raw.note ?? null)
        }
      }
      pushEvent(mainStatus, event_at ?? null, location ?? null, note ?? null)

      delivery.tracking_status = mainStatus
      delivery.status = mainStatus === 'delivered' ? 'delivered' : 'in_transit'
      advanceState(order, 'FULFILLING', this.now())
      delivery.updated_at = stamp
      order.updated_at = stamp
      this.save()
      return {
        ok: true,
        delivery_id: delivery.delivery_id,
        status: delivery.status,
        tracking_status: mainStatus,
        tracking_events: delivery.tracking_events,
        tracking_url: trackingUrlOf(this.merchant, delivery.tracking_no),
        carrier: delivery.carrier ?? null,
        tracking_no: delivery.tracking_no ?? null,
      }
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

  confirmReceipt({ order_id, signature_ref, received_by, received_at, note }) {
    return safe(() => {
      const order = this.order(order_id)
      if (!['paid', 'completed'].includes(order.status)) {
        throw new MerchantError(CODES.ORDER_NOT_PAID, '订单未核验付款，不能确认收货', { order_status: order.status })
      }
      order.status = 'completed'
      advanceState(order, 'SETTLED', this.now())
      order.updated_at = nowIso(this.now)
      let receipt = null
      let proof = null
      const stamp = nowIso(this.now)
      for (const d of this.collections.deliveries.filter(d => d.order_id === order_id)) {
        d.status = 'confirmed'
        d.updated_at = stamp
        d.receipt = receiptRef(this.merchant, order_id)
        // 签收凭证（POD）：只存引用与签收人标识，证据原文由商家交付服务保管
        d.proof_of_delivery = {
          confirmed_at: stamp,
          signature_ref: typeof signature_ref === 'string' && signature_ref.trim() ? signature_ref.trim() : null,
          received_by: typeof received_by === 'string' && received_by.trim() ? received_by.trim() : null,
          received_at: typeof received_at === 'string' && received_at.trim() ? received_at.trim() : null,
          note: typeof note === 'string' ? note : null,
        }
        proof = d.proof_of_delivery
        receipt = receipt ?? d.receipt
      }
      if (!receipt) receipt = receiptRef(this.merchant, order_id)
      this.save()
      this.recordAudit({
        action: AUDIT_ACTIONS.DELIVERY_CONFIRMED,
        order_id,
        receipt_id: receipt?.receipt_id ?? null,
        has_signature: Boolean(proof?.signature_ref),
        counterparty: this.counterpartyOf(order.buyer),
      })
      return { ok: true, order_id, order_status: order.status, receipt, proof_of_delivery: proof, settlement_note: 'payment settled and fulfillment confirmed are tracked separately' }
    })
  }

  /** UTP Fulfill.reject：买家拒收，保持 FULFILLING，可转 Resolve。 */
  rejectReceipt({ order_id, reason, evidence_ref }) {
    return safe(() => {
      const order = this.order(order_id)
      if (!['paid', 'completed'].includes(order.status)) {
        throw new MerchantError(CODES.ORDER_NOT_PAID, '订单未核验付款，不能登记拒收', { order_status: order.status })
      }
      const delivery = this.collections.deliveries.find(d => d.order_id === order_id)
      if (!delivery) throw new MerchantError(CODES.UNKNOWN_DELIVERY, '没有可拒收的交付记录', { order_id })
      delivery.status = 'rejected'
      delivery.reject_reason = reason ?? null
      delivery.evidence_ref = evidence_ref ?? null
      delivery.rejection = { at: nowIso(this.now), reason: reason ?? null, evidence_ref: evidence_ref ?? null }
      delivery.updated_at = nowIso(this.now)
      advanceState(order, 'FULFILLING', this.now())
      order.notifications.push({ at: nowIso(this.now), channel: 'a2a', message: `买家拒收：${reason ?? '未说明'}` })
      order.updated_at = nowIso(this.now)
      this.save()
      this.recordAudit({
        action: AUDIT_ACTIONS.DELIVERY_REJECTED,
        order_id,
        delivery_id: delivery.delivery_id,
        reason: reason ?? null,
        counterparty: this.counterpartyOf(order.buyer),
      })
      return { ok: true, order_id, delivery_id: delivery.delivery_id, status: 'rejected', valid_next_actions: ['utp.resolve.raise'] }
    })
  }

  // ---------- 议价（UTP Negotiate） ----------

  /** utp.negotiate.inquiry：买家询盘，登记数量、目标价与诉求。 */
  requestQuote({ client_quote_id, item_id, quantity = 1, target_price, note }) {
    return safe(() => {
      if (typeof client_quote_id !== 'string' || client_quote_id.trim() === '') {
        throw new MerchantError(CODES.MISSING_IDEMPOTENCY_KEY, '缺少幂等键 client_quote_id', {})
      }
      const existing = this.collections.quotes.find(q => q.client_quote_id === client_quote_id)
      if (existing) return { ok: true, duplicate: true, quote: existing }

      const item = this.item(item_id)
      if (item.status === 'inactive') throw new MerchantError(CODES.ITEM_INACTIVE, '商品已下架', { item_id })
      if (!Number.isInteger(quantity) || quantity < 1) {
        throw new MerchantError(CODES.INVALID_AMOUNT, '数量必须是正整数', { quantity })
      }
      this.checkStock(item, quantity)

      let target = null
      if (target_price !== undefined && target_price !== null) {
        const cents = toCents(target_price)
        if (cents === null || cents <= 0) throw new MerchantError(CODES.INVALID_AMOUNT, '目标价非法', { target_price })
        target = fromCents(cents)
      }

      const unit = this.unitPriceCents(item)
      const quote = {
        quote_id: id('qot_'),
        client_quote_id: client_quote_id.trim(),
        trade_context_id: utpContextId(),
        item_id,
        quantity,
        list_price: unit === null ? null : fromCents(unit),
        target_price: target,
        currency: item.price?.currency ?? this.merchant.merchant.currency,
        status: 'inquiry',
        rounds: [],
        note: note ?? null,
        created_at: nowIso(this.now),
        updated_at: nowIso(this.now),
      }
      this.collections.quotes.push(quote)
      this.save()
      return { ok: true, duplicate: false, quote, valid_next_actions: ['utp.negotiate.quote', 'utp.negotiate.counter-offer', 'utp.negotiate.binding'] }
    })
  }

  /** utp.negotiate.counter-offer：记录一轮还价（买卖任一方）。 */
  counterOfferQuote({ quote_id, price, side = 'buyer', note }) {
    return safe(() => {
      const quote = this.collections.quotes.find(q => q.quote_id === quote_id)
      if (!quote) throw new MerchantError(CODES.UNKNOWN_QUOTE, '报价单不存在', { quote_id })
      if (!['inquiry', 'countered'].includes(quote.status)) {
        throw new MerchantError(CODES.QUOTE_NOT_OPEN, `报价单状态（${quote.status}）不接受还价`, { quote_status: quote.status })
      }
      const cents = toCents(price)
      if (cents === null || cents <= 0) throw new MerchantError(CODES.INVALID_AMOUNT, '还价金额非法', { price })
      if (!['buyer', 'seller'].includes(side)) throw new MerchantError(CODES.INVALID_AMOUNT, 'side 只能是 buyer 或 seller', { side })

      const round = { side, price: fromCents(cents), note: note ?? null, at: nowIso(this.now) }
      quote.rounds.push(round)
      quote.status = 'countered'
      quote.updated_at = nowIso(this.now)
      this.save()
      return {
        ok: true,
        quote_id,
        round,
        rounds: quote.rounds.length,
        valid_next_actions: ['utp.negotiate.counter-offer', 'utp.negotiate.binding'],
      }
    })
  }

  /** utp.negotiate.binding：锁定条款，形成 Binding Terms（可设有效期）。 */
  bindQuote({ quote_id, expires_in_seconds = 900 }) {
    return safe(() => {
      const quote = this.collections.quotes.find(q => q.quote_id === quote_id)
      if (!quote) throw new MerchantError(CODES.UNKNOWN_QUOTE, '报价单不存在', { quote_id })
      if (quote.status === 'bound') return { ok: true, duplicate: true, quote, binding_terms: quote.binding_terms }
      if (!['inquiry', 'countered'].includes(quote.status)) {
        throw new MerchantError(CODES.QUOTE_NOT_OPEN, `报价单状态（${quote.status}）不能锁定`, { quote_status: quote.status })
      }
      const last = quote.rounds[quote.rounds.length - 1]
      const unitPrice = last?.price ?? quote.list_price
      if (!unitPrice) throw new MerchantError(CODES.INVALID_AMOUNT, '没有可用价格，无法锁定条款', { quote_id })

      const ttl = Number.isInteger(expires_in_seconds) && expires_in_seconds > 0 ? expires_in_seconds : 900
      quote.status = 'bound'
      quote.binding_terms = {
        quote_id,
        item_id: quote.item_id,
        quantity: quote.quantity,
        unit_price: unitPrice,
        currency: quote.currency,
        bound_at: nowIso(this.now),
        expires_at: new Date(this.now() + ttl * 1000).toISOString(),
      }
      quote.updated_at = nowIso(this.now)
      this.save()
      return { ok: true, duplicate: false, quote, binding_terms: quote.binding_terms, valid_next_actions: ['utp.purchase.create'] }
    })
  }

  // ---------- 争议（UTP Resolve：raise → mediate → arbitrate） ----------

  /** utp.resolve.raise：登记争议，订单进入 DISPUTED 并记录 previous_state。 */
  raiseDispute({ order_id, reason, claim_amount, evidence_refs, evidence_items }) {
    return safe(() => {
      const order = this.order(order_id)
      const st = order.state_view?.state
      if (['SETTLED', 'CANCELLED', 'FAILED'].includes(st)) {
        throw new MerchantError(CODES.DISPUTE_NOT_OPEN, `订单已处于终态（${st}），不能再发起争议`, { state: st })
      }
      const open = this.collections.disputes.find(d => d.order_id === order_id && d.status === 'raised')
      if (open) return { ok: true, duplicate: true, dispute: open, evidence_bundle: open.evidence_bundle ?? null }

      let claim = null
      if (claim_amount !== undefined && claim_amount !== null) {
        const cents = toCents(claim_amount)
        if (cents === null || cents < 0) throw new MerchantError(CODES.INVALID_AMOUNT, '索赔金额非法', { claim_amount })
        claim = fromCents(cents)
      }

      const disputeId = id('dsp_')
      // 证据包：把散落的证据引用与结构化证据项打包、哈希、签名，落盘到 dataDir/evidence/
      const evidenceBundle = buildEvidenceBundle({
        order_id,
        dispute_id: disputeId,
        evidence_refs,
        evidence_items,
        secret: this.secret,
        merchant: this.merchant,
        now: this.now(),
      })
      if (this.dir) writeEvidenceBundle(this.dir, evidenceBundle)

      const dispute = {
        dispute_id: disputeId,
        order_id,
        transaction_id: order.transaction_id ?? null,
        reason: reason ?? null,
        claim_amount: claim,
        evidence_refs: Array.isArray(evidence_refs) ? evidence_refs.slice(0, 50) : [],
        evidence_items: evidenceBundle.items,
        evidence_bundle: evidenceBundle,
        status: 'raised',
        previous_state: st ?? null,
        raised_at: nowIso(this.now),
        history: [{ at: nowIso(this.now), action: 'raise', note: reason ?? null }],
      }
      this.collections.disputes.push(dispute)
      advanceState(order, 'DISPUTED', this.now())
      order.updated_at = nowIso(this.now)
      this.save()
      this.recordAudit({
        action: AUDIT_ACTIONS.DISPUTE_RAISED,
        dispute_id: dispute.dispute_id,
        order_id,
        claim_amount: claim,
        bundle_id: evidenceBundle.bundle_id,
        evidence_count: evidenceBundle.item_count,
        counterparty: this.counterpartyOf(order.buyer),
      })
      return { ok: true, duplicate: false, dispute, evidence_bundle: evidenceBundle, valid_next_actions: ['utp.resolve.mediate', 'utp.resolve.arbitrate'] }
    })
  }

  /** utp.resolve.mediate：平台调解，恢复争议前状态并记录补偿。 */
  mediateDispute({ dispute_id, resolution, compensation_amount }) {
    return safe(() => {
      const dispute = this.collections.disputes.find(d => d.dispute_id === dispute_id)
      if (!dispute) throw new MerchantError(CODES.UNKNOWN_DISPUTE, '争议不存在', { dispute_id })
      if (dispute.status !== 'raised') {
        throw new MerchantError(CODES.DISPUTE_NOT_OPEN, `争议状态（${dispute.status}）不可调解`, { status: dispute.status })
      }
      let comp = null
      if (compensation_amount !== undefined && compensation_amount !== null) {
        const cents = toCents(compensation_amount)
        if (cents === null || cents < 0) throw new MerchantError(CODES.INVALID_AMOUNT, '补偿金额非法', { compensation_amount })
        comp = fromCents(cents)
      }
      dispute.status = 'mediated'
      dispute.resolution = resolution ?? null
      dispute.compensation_amount = comp
      dispute.closed_at = nowIso(this.now)
      dispute.history.push({ at: nowIso(this.now), action: 'mediate', note: resolution ?? null })

      const order = this.order(dispute.order_id)
      advanceState(order, dispute.previous_state ?? 'PAYING', this.now())
      order.updated_at = nowIso(this.now)
      this.save()
      this.recordAudit({
        action: AUDIT_ACTIONS.DISPUTE_MEDIATED,
        dispute_id: dispute.dispute_id,
        order_id: dispute.order_id,
        compensation_amount: comp,
        bundle_id: dispute.evidence_bundle?.bundle_id ?? null,
        counterparty: this.counterpartyOf(order.buyer),
      })
      return { ok: true, dispute, valid_next_actions: [] }
    })
  }

  /** utp.resolve.arbitrate：仲裁终局，按裁决收敛交易。 */
  arbitrateDispute({ dispute_id, ruling, note }) {
    return safe(() => {
      const dispute = this.collections.disputes.find(d => d.dispute_id === dispute_id)
      if (!dispute) throw new MerchantError(CODES.UNKNOWN_DISPUTE, '争议不存在', { dispute_id })
      if (dispute.status !== 'raised') {
        throw new MerchantError(CODES.DISPUTE_NOT_OPEN, `争议状态（${dispute.status}）不可仲裁`, { status: dispute.status })
      }
      if (!['buyer', 'seller'].includes(ruling)) {
        throw new MerchantError(CODES.INVALID_AMOUNT, 'ruling 只能是 buyer 或 seller', { ruling })
      }
      dispute.status = 'arbitrated'
      dispute.ruling = ruling
      dispute.note = note ?? null
      dispute.closed_at = nowIso(this.now)
      dispute.history.push({ at: nowIso(this.now), action: 'arbitrate', note: ruling })

      const order = this.order(dispute.order_id)
      if (ruling === 'buyer') {
        order.status = 'refunded'
        advanceState(order, 'CANCELLED', this.now())
      } else {
        advanceState(order, dispute.previous_state ?? 'PAYING', this.now())
      }
      order.updated_at = nowIso(this.now)
      this.save()
      this.recordAudit({
        action: AUDIT_ACTIONS.DISPUTE_ARBITRATED,
        dispute_id: dispute.dispute_id,
        order_id: dispute.order_id,
        ruling,
        bundle_id: dispute.evidence_bundle?.bundle_id ?? null,
        counterparty: this.counterpartyOf(order.buyer),
      })
      return { ok: true, dispute, valid_next_actions: [] }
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

  /** 关闭工单（管理面操作，不含 PII 入审计）。 */
  closeTicket({ ticket_id, resolution }) {
    return safe(() => {
      const ticket = this.collections.tickets.find(t => t.ticket_id === ticket_id)
      if (!ticket) throw new MerchantError(CODES.UNKNOWN_TICKET, '工单不存在', { ticket_id })
      if (ticket.status === 'closed') return { ok: true, duplicate: true, ticket }
      ticket.status = 'closed'
      ticket.resolution = typeof resolution === 'string' && resolution.trim() !== '' ? resolution.trim() : null
      ticket.closed_at = nowIso(this.now)
      this.save()
      this.recordAudit({
        action: AUDIT_ACTIONS.TICKET_CLOSED,
        ticket_id: ticket.ticket_id,
        order_id: ticket.order_id ?? null,
      })
      return { ok: true, duplicate: false, ticket }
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

  requestRefund({ order_id, amount, reason, client_refund_id, actor }) {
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
      // 累计已申请/已处理退款不得超过订单总额（允许分次部分退款）
      const committedRefundCents = this.collections.refunds
        .filter((r) => r.order_id === order_id && r.status !== 'rejected')
        .reduce((s, r) => s + (toCents(r.amount) ?? 0), 0)
      if (committedRefundCents + want > total) {
        const remaining = Math.max(0, total - committedRefundCents)
        throw new MerchantError(
          CODES.INVALID_AMOUNT,
          `累计退款超出订单总额，当前剩余可退 ${fromCents(remaining)} ${order.currency}`,
          { remaining: fromCents(remaining), order_total: order.total, committed: fromCents(committedRefundCents) },
        )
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
        // 谁发起的退款：Agent 发起的小额退款才可能被 autonomy 自动放行
        requested_by: actor === 'agent' ? 'agent' : 'human',
        created_at: nowIso(this.now),
        processed_at: null,
      }
      this.collections.refunds.push(refund)
      this.save()
      this.recordAudit({ action: AUDIT_ACTIONS.REFUND_REQUESTED, refund_id: refund.refund_id, order_id, amount: refund.amount, currency: refund.currency, approval_required: refund.approval_required, counterparty: this.counterpartyOf(order.buyer) })
      return { ok: true, duplicate: false, refund, note: '退款申请已登记，等待人工审批后通过 issue_refund 出账' }
    })
  }

  /** 记录渠道原路退款受理/查单状态（不自动将账本标为已退款，须确认 fund_change=Y / SUCCESS 后由 issueRefund 出账）。 */
  recordRefundChannelState({ refund_id, channel_refund }) {
    return safe(() => {
      const refund = this.collections.refunds.find(r => r.refund_id === refund_id)
      if (!refund) throw new MerchantError(CODES.UNKNOWN_REFUND, `退款单不存在：${refund_id}`, { refund_id })
      const stamp = nowIso(this.now)
      refund.channel_refund = { ...(refund.channel_refund ?? {}), ...channel_refund, updated_at: stamp }
      this.save()
      this.recordAudit({
        action: AUDIT_ACTIONS.REFUND_CHANNEL_SUBMITTED,
        refund_id: refund.refund_id,
        order_id: refund.order_id,
        amount: refund.amount,
        currency: refund.currency,
        channel_status: refund.channel_refund.status ?? null,
        out_request_no: refund.channel_refund.out_request_no ?? refund.channel_refund.out_refund_no ?? refund.refund_id,
      })
      return { ok: true, refund }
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
      this.recordAudit({ action: AUDIT_ACTIONS.REFUND_ISSUED, refund_id: refund.refund_id, order_id: order.order_id, amount: refund.amount, currency: refund.currency, actor: actor ?? null, counterparty: this.counterpartyOf(order.buyer) })
      return { ok: true, refund, order_id: order.order_id, order_status: order.status, note: '账本已记账退款；真实资金退回由支付桥接器/轨道方完成，请留存对账记录' }
    })
  }

  // ---------- 数据保留 ----------

  /**
   * 按保留期清理终态订单及其关联记录。
   *
   * 只删「已结束」的单（取消 / 退款 / 完成 / 超时），在途订单一律保留。
   * `audit.retention_days` 之前只是声明，这里让它真的生效——买家联系方式
   * 不能无限期躺着。
   */
  purgeOlderThan(days = null) {
    const d = Number.isFinite(days) ? days : Number(this.merchant.audit?.retention_days ?? 180)
    if (!Number.isFinite(d) || d <= 0) return { ok: true, removed: 0, skipped: 'retention_disabled' }
    const cutoff = this.now() - d * 86400_000
    const terminal = new Set(['cancelled', 'refunded', 'completed', 'expired'])
    const stale = new Set()
    for (const o of this.collections.orders) {
      if (!terminal.has(o.status)) continue
      const t = new Date(o.updated_at ?? o.created_at).getTime()
      if (Number.isFinite(t) && t < cutoff) stale.add(o.order_id)
    }
    if (stale.size === 0) return { ok: true, removed: 0, retention_days: d }

    const before = this.collections.orders.length
    this.collections.orders = this.collections.orders.filter((o) => !stale.has(o.order_id))
    let related = 0
    for (const name of ['checkouts', 'events', 'deliveries', 'refunds', 'tickets', 'disputes']) {
      const list = this.collections[name]
      if (!Array.isArray(list)) continue
      const kept = list.filter((r) => !stale.has(r.order_id))
      related += list.length - kept.length
      this.collections[name] = kept
    }
    this.save()
    const removed = before - this.collections.orders.length
    this.recordAudit({ action: AUDIT_ACTIONS.PII_PURGED, orders: removed, related, retention_days: d })
    return { ok: true, removed, related, retention_days: d }
  }

  // ---------- 信任与审计 ----------

  getIdentity() {
    const m = this.merchant
    const rails = (m.payments?.rails ?? []).filter(r => r.status === 'connected').map(r => ({ rail_id: r.rail_id, kind: r.kind }))
    const gid = m.dsh?.identity ?? {}
    const hasCode = typeof gid.code === 'string' && gid.code !== ''
    return {
      ok: true,
      identity: {
        plugin: 'dsh-agent-business',
        merchant_id: m.merchant?.id ?? null,
        name: m.merchant?.name ?? null,
        legal_name: m.merchant?.legal_name ?? null,
        jurisdiction: m.merchant?.jurisdiction ?? null,
        // 国标智能体身份码（GB/Z 185.2）：只做关联与展示，不发放、不判定真伪
        national_agent_id: hasCode ? gid.code : null,
        identity_issuer: gid.issuer ?? null,
        identity_verification: hasCode ? (gid.verification ?? 'unverified') : null,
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
          // 待办口径（面板"今天该干什么"用）：仅统计已付款且尚未发货的实物订单
          to_ship: orders.filter((o) => {
            if (o.status !== 'paid') return false
            const item = this.merchant.catalog.find((i) => i.item_id === o.item_id)
            if (item?.fulfillment !== 'shipment') return false
            const d = this.collections.deliveries.find((x) => x.order_id === o.order_id)
            return !d || d.status === 'pending'
          }).length,
          to_confirm: paidOrders.filter((o) => {
            const d = this.collections.deliveries.find((x) => x.order_id === o.order_id)
            return Boolean(d && d.status === 'issued' && d.tracking_no)
          }).length,
          disputes_open: this.collections.disputes.filter(d => d.status === 'raised').length,
          quotes_open: this.collections.quotes.filter(q => q.status === 'inquiry' || q.status === 'countered').length,
          bank_transfer_pending: orders.filter((o) =>
            o.status === 'created' &&
            checkouts.some((c) => c.order_id === o.order_id && c.kind === 'bank_transfer' && c.status === 'pending'),
          ).length,
          // 库存告警：固定库存且可售量 <= 2 的在售商品数
          low_stock: this.merchant.catalog.filter((i) => {
            if (i.status !== 'active') return false
            const av = this.availableStock(i)
            return typeof av === 'number' && av <= 2
          }).length,
        },
        limits: this.merchant.limits ?? {},
        compliance: this.merchant.compliance ?? {},
        data: { dir: this.dir, files: this.dir ? Object.keys(this.collections).map(n => `${n}.json`) : [] },
        // 近 7 天趋势：仪表板要能看出"今天比昨天好还是差"，光有总数没用
        daily: (() => {
          const revenueStatuses = new Set(['paid', 'completed', 'refunding'])
          const days = []
          for (let i = 6; i >= 0; i -= 1) {
            const day = new Date(this.now() - i * 86400_000).toISOString().slice(0, 10)
            const dayOrders = orders.filter((o) => String(o.created_at ?? '').slice(0, 10) === day)
            const paid = dayOrders.filter((o) => revenueStatuses.has(o.status))
            const revenue = paid.reduce((sum, o) => sum + (toCents(o.total) ?? 0), 0)
            days.push({ date: day, orders: dayOrders.length, paid: paid.length, revenue: fromCents(revenue) })
          }
          return days
        })(),
        generated_at: nowIso(this.now),
      },
    }
  }
}
