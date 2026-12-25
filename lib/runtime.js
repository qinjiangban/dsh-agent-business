/**
 * 运行时装配：配置解析、merchant.json 加载、密钥来源、引导模式。
 * 本模块不 import 任何 dsh 包，可在测试中直接构造。
 * @module dsh-agent-business/lib/runtime
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Ledger } from './ledger.js'
import { validateMerchant, normalizeMerchant } from './schema.js'
import { buildCatalogItem } from './onboarding.js'
import { trackAgentDescription } from './description-history.js'
import { resolveEnv, resolvePaths } from './env.js'
import { toCents, fromCents } from './money.js'
import { AUDIT_ACTIONS } from './audit-log.js'
import { isValidImageUrl } from './constants.js'

/**
 * 配置解析：config 块 → 环境变量 → 默认值（见 docs/DETAIL.md 配置表）。
 * dev/prod 使用不同的默认档案与数据目录，避免测试数据进入商家生产环境。
 */
export function resolveConfig(config = {}, baseDir, envInfo = resolveEnv({ config })) {
  const paths = resolvePaths(config, baseDir, envInfo)
  return {
    env: envInfo.mode,
    isDev: envInfo.isDev,
    envSource: envInfo.source,
    envWarnings: envInfo.warnings,
    merchantFile: paths.merchantFile,
    dataDir: paths.dataDir,
  }
}

/**
 * 密钥来源：DSH_WEBHOOK_SECRET 环境变量优先；否则在数据目录生成一次并复用。
 * 密钥绝不进入 merchant.json（校验器对 env:// 之外的值报错）。
 */
export function readSecret({ dataDir, merchant }) {
  const env = process.env.DSH_WEBHOOK_SECRET
  if (env) return { secret: env, source: 'env:DSH_WEBHOOK_SECRET' }
  if (dataDir) {
    mkdirSync(dataDir, { recursive: true })
    const file = join(dataDir, 'secret.key')
    if (existsSync(file)) {
      // 老版本生成的文件可能是 0644，这里顺手收紧（失败不阻断营业）
      try {
        chmodSync(file, 0o600)
      } catch {
        /* Windows 或只读挂载：忽略 */
      }
      return { secret: readFileSync(file, 'utf8').trim(), source: file }
    }
    const generated = randomBytes(32).toString('hex')
    // 0600：这是支付回调的 HMAC 密钥，泄露就能伪造「已支付」事件免费拿货。
    // 默认 0644 在多用户主机上会被同机其他账号读到。
    writeFileSync(file, generated, { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(file, 0o600)
    } catch {
      /* Windows 或只读挂载：忽略 */
    }
    return { secret: generated, source: file, generated: true }
  }
  // 纯内存模式（测试）：用 merchant.merchant.id 派生即可
  return { secret: merchant?.merchant?.id ?? 'memory', source: 'memory' }
}

/** 读取并校验 merchant.json；任何失败都进入引导模式并保留错误。 */
export function loadMerchant(merchantFile) {
  if (!existsSync(merchantFile)) {
    return { merchant: null, error: { code: 'NOT_FOUND', message: `未找到 ${merchantFile}。请由商家提供自己的 merchant.json（字段见 docs/references/01-merchant-state.md），或调用 bootstrap_merchant 工具建档；不要使用示例数据营业。` } }
  }
  let raw
  try {
    raw = JSON.parse(readFileSync(merchantFile, 'utf8'))
  } catch (err) {
    return { merchant: null, error: { code: 'PARSE_ERROR', message: `merchant.json 解析失败：${err.message}` } }
  }
  const report = validateMerchant(raw)
  if (!report.ok) {
    return { merchant: null, error: { code: 'MERCHANT_INVALID', message: 'merchant.json 校验未通过', report } }
  }
  return { merchant: normalizeMerchant(raw), warnings: report.warnings }
}

/**
 * 装配运行时。返回：
 * - mode: 'live'（正常营业）或 'bootstrap'（无 merchant.json / 校验失败）
 * - bootstrapMerchant({ merchant, save })：引导模式下写入并启用商家档案
 */
export function createRuntime({ baseDir, config = {}, approval }) {
  const envInfo = resolveEnv({ config })
  const resolved = resolveConfig(config, baseDir, envInfo)
  const loaded = loadMerchant(resolved.merchantFile)
  const { secret, source, generated } = readSecret({ dataDir: resolved.dataDir, merchant: loaded.merchant })
  const ledger = loaded.merchant ? Ledger.open({ merchant: loaded.merchant, dir: resolved.dataDir, secret }) : null

  function bootstrapMerchant({ merchant, save }) {
    const report = validateMerchant(merchant)
    if (!report.ok) return { ok: false, code: 'MERCHANT_INVALID', message: '商家档案校验未通过', errors: report.errors, warnings: report.warnings }
    if (save === true) {
      const tmp = `${resolved.merchantFile}.${randomBytes(4).toString('hex')}.tmp`
      writeFileSync(tmp, JSON.stringify(merchant, null, 2), 'utf8')
      renameSync(tmp, resolved.merchantFile)
      // 写盘后立即热刷新进入营业模式，无需重启宿主
      runtime.refresh()
      return {
        ok: true,
        written: true,
        hot_reloaded: true,
        mode: runtime.mode,
        path: resolved.merchantFile,
        note: '商家档案已写入并立即进入营业模式，无需重启。',
        errors: report.errors,
        warnings: report.warnings,
      }
    }
    return { ok: true, written: false, dry: true, errors: report.errors, warnings: report.warnings }
  }

  const runtime = {
    env: { mode: envInfo.mode, isDev: envInfo.isDev, source: envInfo.source },
    mode: loaded.merchant ? 'live' : 'bootstrap',
    merchant: loaded.merchant,
    loadError: loaded.error ?? null,
    warnings: loaded.warnings ?? [],
    ledger,
    approval: approval ?? undefined,
    secret,
    secretSource: source,
    secretGenerated: generated === true,
    config: resolved,
    bootstrapMerchant,
  }

  /**
   * 热刷新：重读 merchant.json 并按新档案重建账本（不重启插件）。
   * 工具执行体在调用时读取 runtime.ledger，因此替换引用即刻生效。
   */
  runtime.refresh = () => {
    const next = loadMerchant(resolved.merchantFile)
    const s = readSecret({ dataDir: resolved.dataDir, merchant: next.merchant })
    runtime.merchant = next.merchant
    runtime.ledger = next.merchant ? Ledger.open({ merchant: next.merchant, dir: resolved.dataDir, secret: s.secret }) : null
    runtime.mode = next.merchant ? 'live' : 'bootstrap'
    runtime.loadError = next.error ?? null
    runtime.warnings = next.warnings ?? []
    runtime.secret = s.secret
    runtime.secretSource = s.source
    runtime.secretGenerated = s.generated === true
    // 描述修订记录（GB/Z 185.4）：档案变了才升修订号；写失败不影响刷新
    if (next.merchant) {
      try {
        trackAgentDescription(next.merchant, { dataDir: resolved.dataDir })
      } catch {
        /* 忽略 */
      }
    }
    return runtime
  }

  /**
   * 追加一个商品到 merchant.json 并热刷新。
   * 直接改原文件而不是写归一化后的对象，保留商家自己的字段与顺序。
   * 追加后整份档案重新校验，不合格就不落盘。
   */
  runtime.appendCatalogItem = (raw) => {
    const file = resolved.merchantFile
    if (!existsSync(file)) {
      return { ok: false, code: 'MERCHANT_NOT_FOUND', message: `未找到 ${file}，请先开店（merchant_create）` }
    }
    let current
    try {
      current = JSON.parse(readFileSync(file, 'utf8'))
    } catch (err) {
      return { ok: false, code: 'MERCHANT_INVALID', message: `merchant.json 解析失败：${err.message}` }
    }
    const catalog = Array.isArray(current.catalog) ? current.catalog : []
    const usedIds = new Set(catalog.map((i) => i?.item_id))
    const built = buildCatalogItem(raw, {
      currency: current.merchant?.currency ?? 'CNY',
      usedIds,
      index: catalog.length,
    })
    if (!built.ok) return { ok: false, code: 'INVALID_ITEM', message: built.error }

    const next = { ...current, catalog: [...catalog, built.item] }
    const report = validateMerchant(next)
    if (!report.ok) {
      return { ok: false, code: 'MERCHANT_INVALID', message: '追加后整份档案校验未通过，未写入', errors: report.errors }
    }
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file)
    runtime.refresh()
    return {
      ok: true,
      item: built.item,
      note: built.note ?? null,
      catalog_count: next.catalog.length,
      warnings: report.warnings,
      hot_reloaded: true,
    }
  }

  /**
   * 修改已有商品的常用营业字段（改价、补货/不限量、上下架、数字文件地址、描述）并热刷新。
   * 整份档案重新校验，不合格不落盘。
   */
  runtime.updateCatalogItem = (itemId, patch = {}) => {
    const file = resolved.merchantFile
    if (!existsSync(file)) {
      return { ok: false, code: 'MERCHANT_NOT_FOUND', message: `未找到 ${file}，请先开店（merchant_create）` }
    }
    let current
    try {
      current = JSON.parse(readFileSync(file, 'utf8'))
    } catch (err) {
      return { ok: false, code: 'MERCHANT_INVALID', message: `merchant.json 解析失败：${err.message}` }
    }
    const catalog = Array.isArray(current.catalog) ? [...current.catalog] : []
    const idx = catalog.findIndex((i) => i?.item_id === itemId)
    if (idx < 0) {
      return { ok: false, code: 'UNKNOWN_ITEM', message: `商品不存在：${itemId}` }
    }
    const prev = structuredClone(catalog[idx])
    const changed = []

    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string' || patch.name.trim() === '') {
        return { ok: false, code: 'INVALID_ITEM', message: '商品名不能为空' }
      }
      prev.name = patch.name.trim()
      changed.push('name')
    }
    if (patch.price !== undefined) {
      const cents = toCents(patch.price)
      if (cents === null || cents < 0) {
        return { ok: false, code: 'INVALID_AMOUNT', message: `价格不合法：${patch.price}` }
      }
      prev.price = { ...(prev.price ?? {}), amount: fromCents(cents), currency: prev.price?.currency ?? current.merchant?.currency ?? 'CNY' }
      changed.push('price')
    }
    if (patch.stock !== undefined) {
      if (patch.stock === null || patch.stock === '') {
        prev.availability = { ...(prev.availability ?? {}), source: 'manual', stock: null }
      } else {
        const n = Number(patch.stock)
        if (!Number.isInteger(n) || n < 0) {
          return { ok: false, code: 'INVALID_ITEM', message: '库存必须是非负整数，或留空设为不限量' }
        }
        prev.availability = { ...(prev.availability ?? {}), source: 'fixed', stock: n }
      }
      changed.push('stock')
    }
    if (patch.status !== undefined) {
      if (!['active', 'inactive'].includes(patch.status)) {
        return { ok: false, code: 'INVALID_ITEM', message: '商品状态必须是 active（在售）或 inactive（已下架）' }
      }
      prev.status = patch.status
      changed.push('status')
    }
    if (patch.delivery_url !== undefined) {
      const v = typeof patch.delivery_url === 'string' ? patch.delivery_url.trim() : patch.delivery_url
      if (v === null || v === '') {
        delete prev.delivery_url
      } else if (typeof v === 'string' && /^https?:\/\//i.test(v)) {
        prev.delivery_url = v
      } else {
        return { ok: false, code: 'INVALID_ITEM', message: '数字商品文件地址必须以 http:// 或 https:// 开头' }
      }
      changed.push('delivery_url')
    }
    if (patch.description !== undefined) {
      const v = typeof patch.description === 'string' ? patch.description.trim() : patch.description
      if (v === null || v === '') {
        delete prev.description
      } else if (typeof v === 'string') {
        prev.description = v
      }
      changed.push('description')
    }
    if (patch.image_url !== undefined) {
      const v = typeof patch.image_url === 'string' ? patch.image_url.trim() : patch.image_url
      if (v === null || v === '') {
        delete prev.image_url
      } else if (isValidImageUrl(v)) {
        prev.image_url = v
      } else {
        return { ok: false, code: 'INVALID_ITEM', message: '商品主图地址必须以 http(s):// 开头或为本店上传图片路径' }
      }
      changed.push('image_url')
    }

    catalog[idx] = prev
    const next = { ...current, catalog }
    const report = validateMerchant(next)
    if (!report.ok) {
      return { ok: false, code: 'MERCHANT_INVALID', message: '修改后整份档案校验未通过，未写入', errors: report.errors }
    }
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file)
    runtime.refresh()
    runtime.ledger?.recordAudit({ action: AUDIT_ACTIONS.CATALOG_ITEM_UPDATED, item_id: itemId, fields: changed })
    return {
      ok: true,
      item: runtime.merchant?.catalog?.find((i) => i.item_id === itemId) ?? prev,
      changed,
      warnings: report.warnings,
      hot_reloaded: true,
    }
  }

  /**
   * 更新非密钥的运维设置（无人值守额度与通知、MCP 开关、公网地址、库存展示、未付款超时、目录配置）并热刷新。
   * 严禁写入任何密钥或 *_ref 字段。
   */
  runtime.updateSettings = (patch = {}) => {
    const file = resolved.merchantFile
    if (!existsSync(file)) {
      return { ok: false, code: 'MERCHANT_NOT_FOUND', message: `未找到 ${file}，请先开店（merchant_create）` }
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, code: 'BAD_BODY', message: '设置必须是 JSON 对象' }
    }
    let current
    try {
      current = JSON.parse(readFileSync(file, 'utf8'))
    } catch (err) {
      return { ok: false, code: 'MERCHANT_INVALID', message: `merchant.json 解析失败：${err.message}` }
    }
    const next = structuredClone(current)
    const changed = []

    if (patch.autonomy !== undefined) {
      if (!patch.autonomy || typeof patch.autonomy !== 'object' || Array.isArray(patch.autonomy)) {
        return { ok: false, code: 'BAD_BODY', message: 'autonomy 必须是对象' }
      }
      next.dsh ??= {}
      next.dsh.autonomy = { ...(next.dsh.autonomy ?? {}) }
      if (patch.autonomy.auto_refund_max !== undefined) {
        const cents = toCents(patch.autonomy.auto_refund_max)
        if (cents === null || cents < 0) {
          return { ok: false, code: 'INVALID_AMOUNT', message: '自动退款上限必须是合法的非负金额' }
        }
        next.dsh.autonomy.auto_refund_max = fromCents(cents)
      }
      if (patch.autonomy.notify_webhook_url !== undefined) {
        const v = typeof patch.autonomy.notify_webhook_url === 'string' ? patch.autonomy.notify_webhook_url.trim() : patch.autonomy.notify_webhook_url
        if (v === null || v === '') {
          delete next.dsh.autonomy.notify_webhook_url
        } else {
          next.dsh.autonomy.notify_webhook_url = v
        }
      }
      if (patch.autonomy.notify_events !== undefined) {
        next.dsh.autonomy.notify_events = patch.autonomy.notify_events
      }
      changed.push('autonomy')
    }

    if (patch.mcp_enabled !== undefined) {
      if (typeof patch.mcp_enabled !== 'boolean') {
        return { ok: false, code: 'BAD_BODY', message: 'mcp_enabled 必须是布尔值' }
      }
      next.dsh ??= {}
      next.dsh.mcp = { ...(next.dsh.mcp ?? {}), enabled: patch.mcp_enabled }
      changed.push('mcp_enabled')
    }

    if (patch.public_base_url !== undefined) {
      const v = typeof patch.public_base_url === 'string' ? patch.public_base_url.trim() : patch.public_base_url
      next.dsh ??= {}
      next.dsh.agent = { ...(next.dsh.agent ?? {}) }
      if (v === null || v === '') {
        delete next.dsh.agent.public_base_url
      } else if (typeof v === 'string' && /^https?:\/\//i.test(v)) {
        next.dsh.agent.public_base_url = v.replace(/\/+$/, '')
      } else {
        return { ok: false, code: 'BAD_BODY', message: '公网地址必须以 http:// 或 https:// 开头' }
      }
      changed.push('public_base_url')
    }

    if (patch.stock_display !== undefined) {
      next.dsh ??= {}
      next.dsh.privacy = { ...(next.dsh.privacy ?? {}), stock_display: patch.stock_display }
      changed.push('stock_display')
    }

    if (patch.unpaid_order_ttl_minutes !== undefined) {
      const n = Number(patch.unpaid_order_ttl_minutes)
      if (!Number.isInteger(n) || n <= 0) {
        return { ok: false, code: 'BAD_BODY', message: '未付款超时释放必须是正整数（分钟）' }
      }
      next.limits = { ...(next.limits ?? {}), unpaid_order_ttl_minutes: n }
      changed.push('unpaid_order_ttl_minutes')
    }

    if (patch.market !== undefined) {
      if (!patch.market || typeof patch.market !== 'object' || Array.isArray(patch.market)) {
        return { ok: false, code: 'BAD_BODY', message: 'market 必须是对象' }
      }
      next.market = { ...(next.market ?? {}) }
      if (patch.market.url !== undefined) {
        const v = typeof patch.market.url === 'string' ? patch.market.url.trim() : patch.market.url
        if (v === null || v === '') delete next.market.url
        else next.market.url = v
      }
      if (patch.market.storefront_url !== undefined) {
        const v = typeof patch.market.storefront_url === 'string' ? patch.market.storefront_url.trim() : patch.market.storefront_url
        if (v === null || v === '') delete next.market.storefront_url
        else next.market.storefront_url = v
      }
      if (patch.market.categories !== undefined) next.market.categories = patch.market.categories
      if (patch.market.contact !== undefined) {
        const v = typeof patch.market.contact === 'string' ? patch.market.contact.trim() : patch.market.contact
        if (v === null || v === '') delete next.market.contact
        else next.market.contact = v
      }
      if (patch.market.auto_list !== undefined) next.market.auto_list = Boolean(patch.market.auto_list)
      changed.push('market')
    }
    if (patch.promotions !== undefined) {
      if (patch.promotions === null) {
        delete next.promotions
      } else if (typeof patch.promotions === 'object' && !Array.isArray(patch.promotions)) {
        next.promotions = { ...(next.promotions ?? {}), ...patch.promotions }
      } else {
        return { ok: false, code: 'MERCHANT_INVALID', message: 'promotions 必须是对象' }
      }
      changed.push('promotions')
    }
    if (patch.shipping !== undefined) {
      if (patch.shipping === null) {
        delete next.shipping
      } else if (typeof patch.shipping === 'object' && !Array.isArray(patch.shipping)) {
        next.shipping = { ...(next.shipping ?? {}), ...patch.shipping }
      } else {
        return { ok: false, code: 'MERCHANT_INVALID', message: 'shipping 必须是对象' }
      }
      changed.push('shipping')
    }

    const report = validateMerchant(next)
    if (!report.ok) {
      return { ok: false, code: 'MERCHANT_INVALID', message: '设置校验未通过，未写入', errors: report.errors }
    }
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file)
    runtime.refresh()
    runtime.ledger?.recordAudit({ action: AUDIT_ACTIONS.SETTINGS_UPDATED, fields: changed })
    return { ok: true, changed, warnings: report.warnings, hot_reloaded: true }
  }

  /**
   * 写入/更新支付轨道（alipay_aipay 主推 / wechat_aipay 可选）到 merchant.json 并热刷新。
   * 密钥只接受 env:// 引用（裸环境变量名会自动补 env:// 前缀），绝不内联。
   * 配置不完整时轨道标记为 pending，不会伪装成可收款。
   */
  runtime.updatePaymentRail = (raw = {}) => {
    const file = resolved.merchantFile
    if (!existsSync(file)) {
      return { ok: false, code: 'MERCHANT_NOT_FOUND', message: `未找到 ${file}，请先开店（merchant_create）` }
    }
    const kind = raw.kind ?? 'alipay_aipay'
    if (kind !== 'alipay_aipay' && kind !== 'wechat_aipay') {
      return { ok: false, code: 'UNSUPPORTED_RAIL', message: '当前向导支持支付宝 AI 付（alipay_aipay）与可选微信支付（wechat_aipay）' }
    }
    let current
    try {
      current = JSON.parse(readFileSync(file, 'utf8'))
    } catch (err) {
      return { ok: false, code: 'MERCHANT_INVALID', message: `merchant.json 解析失败：${err.message}` }
    }
    const text = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
    const ref = (v) => {
      const s = text(v)
      if (s === undefined) return undefined
      return s.startsWith('env://') ? s : `env://${s}`
    }

    let railId
    let mergedConfig
    let requiredKeys
    let defaultCheckoutMode
    if (kind === 'alipay_aipay') {
      railId = text(raw.rail_id) ?? 'alipay'
      mergedConfig = {
        app_id: text(raw.app_id),
        private_key_ref: ref(raw.private_key_ref),
        alipay_public_key_ref: ref(raw.alipay_public_key_ref),
        notify_url: text(raw.notify_url),
        return_url: raw.return_url === false || raw.return_url === 'none' ? raw.return_url : text(raw.return_url),
        seller_id: text(raw.seller_id),
        bridge_url: text(raw.bridge_url),
        bridge_token_ref: ref(raw.bridge_token_ref),
        ...(typeof raw.sandbox === 'boolean' ? { sandbox: raw.sandbox } : {}),
      }
      requiredKeys = ['app_id', 'private_key_ref', 'alipay_public_key_ref', 'notify_url']
      defaultCheckoutMode = 'redirect_url'
    } else {
      railId = text(raw.rail_id) ?? 'wechat'
      mergedConfig = {
        mchid: text(raw.mchid),
        appid: text(raw.appid),
        serial_no: text(raw.serial_no),
        private_key_ref: ref(raw.private_key_ref),
        apiv3_key_ref: ref(raw.apiv3_key_ref),
        platform_cert_ref: ref(raw.platform_cert_ref),
        notify_url: text(raw.notify_url),
        bridge_url: text(raw.bridge_url),
        bridge_token_ref: ref(raw.bridge_token_ref),
      }
      requiredKeys = ['mchid', 'appid', 'serial_no', 'private_key_ref', 'apiv3_key_ref', 'platform_cert_ref', 'notify_url']
      defaultCheckoutMode = 'payment_link'
    }
    for (const k of Object.keys(mergedConfig)) if (mergedConfig[k] === undefined) delete mergedConfig[k]

    const rails = Array.isArray(current.payments?.rails) ? [...current.payments.rails] : []
    const idx = rails.findIndex((r) => r && r.rail_id === railId)
    const existing = idx >= 0 ? rails[idx] : null
    const nextConfig = { ...(existing?.config ?? {}), ...mergedConfig }
    const missing = requiredKeys.filter((k) => !nextConfig[k])
    const rail = {
      rail_id: railId,
      kind,
      status: missing.length === 0 && (raw.status === undefined || raw.status === 'connected') ? 'connected' : 'pending',
      merchant_account_verified: raw.merchant_account_verified === true || existing?.merchant_account_verified === true,
      currencies: ['CNY'],
      checkout_mode: text(raw.checkout_mode) ?? existing?.checkout_mode ?? defaultCheckoutMode,
      callback_verified: raw.callback_verified === undefined ? existing?.callback_verified === true : raw.callback_verified === true,
      config: nextConfig,
    }
    if (text(raw.notes)) rail.notes = text(raw.notes)
    if (idx >= 0) rails[idx] = rail
    else rails.push(rail)
    const next = { ...current, payments: { ...(current.payments ?? {}), rails } }
    const report = validateMerchant(next)
    if (!report.ok) {
      return { ok: false, code: 'MERCHANT_INVALID', message: '写入后整份档案校验未通过，未写入', errors: report.errors }
    }
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file)
    runtime.refresh()
    return {
      ok: true,
      rail: (runtime.merchant?.payments?.rails ?? []).find((r) => r.rail_id === railId) ?? rail,
      rails: runtime.merchant?.payments?.rails ?? rails,
      missing,
      connected: missing.length === 0,
      warnings: report.warnings,
      hot_reloaded: true,
    }
  }

  return runtime
}
