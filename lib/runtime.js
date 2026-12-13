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

/** 配置解析：config 块 → 环境变量 → 默认值（见 docs/DETAIL.md 配置表）。 */
export function resolveConfig(config = {}, baseDir) {
  return {
    merchantFile: config.merchantFile || process.env.DSH_MERCHANT_FILE || join(baseDir, 'merchant.json'),
    dataDir: config.dataDir || process.env.DSH_MERCHANT_DATA_DIR || join(baseDir, '.merchant-data'),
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
  const resolved = resolveConfig(config, baseDir)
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
      return { ok: true, written: true, path: resolved.merchantFile, note: '商家档案已写入。重启 dsh 后插件将以营业模式启动。', errors: report.errors, warnings: report.warnings }
    }
    return { ok: true, written: false, dry: true, errors: report.errors, warnings: report.warnings }
  }

  const runtime = {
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

  return runtime
}
