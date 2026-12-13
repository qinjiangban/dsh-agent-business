/**
 * 智能体市场客户端（可选功能）：把商家店头上架/下架到开放市场
 * （agentbus.top，注册 / 注销 / 同步三接口）。
 *
 * 数据边界铁律：只发「店头 URL + 品类 + 联系方式」这类公开索引，
 * 商品卡快照由市场自行从店头拉取；账本、订单、买家数据永不外发。
 *
 * 本模块只依赖 Node 内置能力（fetch/fs），测试中可直接 mock 全局 fetch。
 * @module dsh-agent-business/lib/market
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const REGISTER_PATH = '/api/register'
const UNREGISTER_PATH = '/api/unregister'
const SYNC_PATH = '/api/sync'
const REQUEST_TIMEOUT_MS = 15000

/** 解析 merchant.json 的 market 块 + 环境变量兜底。未配置市场时返回 null。 */
export function marketConfig(merchant, env = process.env) {
  const cfg = merchant?.market
  if (!cfg || !cfg.url) return null
  const strip = (s) => (typeof s === 'string' && s ? s.replace(/\/+$/, '') : '')
  return {
    url: strip(cfg.url),
    auto_list: cfg.auto_list === true,
    storefront_url: strip(cfg.storefront_url || env.DSH_STOREFRONT_URL || merchant?.dsh?.agent?.public_base_url),
    categories: Array.isArray(cfg.categories) ? cfg.categories.filter((c) => typeof c === 'string').slice(0, 10) : [],
    contact: typeof cfg.contact === 'string' ? cfg.contact : undefined,
  }
}

/** 本地市场状态文件：记录 merchant_id / manage_token / 上架时间与最近错误。 */
export function marketStateFile(dataDir) {
  return join(dataDir, 'market-state.json')
}

export function readMarketState(dataDir) {
  try {
    const file = marketStateFile(dataDir)
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      if (raw && typeof raw === 'object') return raw
    }
  } catch {
    /* 状态损坏按未上架处理 */
  }
  return null
}

export function writeMarketState(dataDir, state) {
  mkdirSync(dataDir, { recursive: true })
  const file = marketStateFile(dataDir)
  // 里面有 manage_token（凭它能下架店铺），与账本密钥同级保护
  writeFileSync(file, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {
    /* Windows 或只读挂载：忽略 */
  }
}

export function clearMarketState(dataDir) {
  try {
    rmSync(marketStateFile(dataDir), { force: true })
  } catch {
    /* 忽略 */
  }
}

/** 向市场发请求；非 2xx 时把市场返回的 message 透传为错误。 */
async function http(marketUrl, path, { method = 'GET', body, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const res = await fetch(`${marketUrl}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = await res.json().catch(() => ({
    ok: false,
    code: 'BAD_RESPONSE',
    message: `市场返回非 JSON 响应（HTTP ${res.status}）`,
  }))
  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.message || `市场请求失败（HTTP ${res.status}）`)
    err.code = data?.code ?? 'MARKET_ERROR'
    err.data = data
    throw err
  }
  return data
}

/**
 * 上架：POST /api/register，成功后把 manage_token 等写进本地状态文件。
 * 幂等：市场对同一店头重复注册返回同一 manage_token。
 */
export async function listOnMarket({ marketUrl, storefrontUrl, categories = [], contact, dataDir }) {
  const data = await http(marketUrl, REGISTER_PATH, {
    method: 'POST',
    body: { storefront_url: storefrontUrl, categories, contact },
  })
  const state = {
    listed: true,
    market_url: marketUrl,
    storefront_url: storefrontUrl,
    merchant_id: data.merchant_id,
    manage_token: data.manage_token,
    listed_at: data.last_synced_at ?? new Date().toISOString(),
    last_synced_at: data.last_synced_at ?? null,
    last_error: null,
  }
  writeMarketState(dataDir, state)
  return { ...data, state }
}

/** 下架：POST /api/unregister（凭状态文件里的 manage_token），成功后清状态。 */
export async function unlistFromMarket({ marketUrl, dataDir }) {
  const state = readMarketState(dataDir)
  if (!state?.listed || !state.manage_token) {
    return { ok: false, code: 'NOT_LISTED', message: '本地没有上架记录，无需下架' }
  }
  const data = await http(marketUrl, UNREGISTER_PATH, {
    method: 'POST',
    body: { merchant_id: state.merchant_id, manage_token: state.manage_token },
  })
  clearMarketState(dataDir)
  return { ...data, state: null }
}

/** 主动同步：POST /api/sync?merchant_id=<id>，让市场立即重拉商品快照。 */
export async function syncToMarket({ marketUrl, dataDir }) {
  const state = readMarketState(dataDir)
  if (!state?.listed || !state.merchant_id) {
    return { ok: false, code: 'NOT_LISTED', message: '本地没有上架记录，无法同步' }
  }
  const data = await http(marketUrl, `${SYNC_PATH}?merchant_id=${encodeURIComponent(state.merchant_id)}`, { method: 'POST' })
  if (state) {
    state.last_synced_at = new Date().toISOString()
    state.last_error = null
    writeMarketState(dataDir, state)
  }
  return { ...data, state }
}

/** 本地上架状态快照（不访问网络）。 */
export function marketStatus(dataDir) {
  const state = readMarketState(dataDir)
  if (!state?.listed) {
    return { ok: true, listed: false, note: '尚未上架。配置 market.url 与 storefront_url 后用 merchant_market_list 上架。' }
  }
  return { ok: true, listed: true, ...state }
}

/**
 * 启动时自动上架（fire-and-forget）：仅当 market.auto_list=true 且
 * 有 storefront_url 且本地无上架记录时执行。失败只记日志，绝不阻塞营业。
 */
export async function maybeAutoList(runtime, logger) {
  const cfg = marketConfig(runtime.merchant)
  if (!cfg || !cfg.auto_list) return null
  if (!cfg.storefront_url) {
    logger?.warn?.('[dsh-agent-business] market.auto_list=true 但缺少 storefront_url（market.storefront_url 或 dsh.agent.public_base_url），跳过自动上架')
    return null
  }
  if (readMarketState(runtime.config.dataDir)?.listed) return null
  try {
    const result = await listOnMarket({
      marketUrl: cfg.url,
      storefrontUrl: cfg.storefront_url,
      categories: cfg.categories,
      contact: cfg.contact,
      dataDir: runtime.config.dataDir,
    })
    logger?.info?.(`[dsh-agent-business] 已自动上架市场 ${cfg.url}（merchant_id=${result.merchant_id}）`)
    return result
  } catch (err) {
    logger?.warn?.(`[dsh-agent-business] 自动上架失败：${err.message}`)
    return { ok: false, code: err.code ?? 'AUTO_LIST_FAILED', message: err.message }
  }
}
