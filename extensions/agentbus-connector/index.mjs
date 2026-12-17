/**
 * agentbus connector：独立的目录注册连接器（零依赖、无账本依赖）。
 *
 * 职责边界：
 * - 只读 merchant.json 的**公开索引字段**（店头 URL、品类、联系方式、身份码）；
 * - 只做「上架 / 下架 / 同步 / 本地状态」四件事，不接触订单、买家、账本；
 * - 不 import 插件业务模块（lib/ledger、lib/tools 等），可被任何 Runtime
 *   （DSH 插件、OpenClaw、自研 Node 脚本、CLI）直接复用；
 * - 只依赖 Node 内置能力（fetch/fs），测试可 mock 全局 fetch。
 *
 * 目录契约（agentbus.top 或任何兼容目录）：
 * - POST /api/register      { storefront_url, categories, contact } → { merchant_id, manage_token, ... }
 * - POST /api/unregister    { merchant_id, manage_token }
 * - POST /api/sync?merchant_id=<id>
 *
 * 状态文件：`<dataDir>/market-state.json`（0600，内含 manage_token）。
 *
 * @module dsh-agent-business/extensions/agentbus-connector
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export const DIRECTORY_PROTOCOL = 'dsh-agent-directory/0.3'
export const DIRECTORY_ENDPOINTS = {
  register: '/api/register',
  unregister: '/api/unregister',
  sync: '/api/sync',
}

const REGISTER_PATH = DIRECTORY_ENDPOINTS.register
const UNREGISTER_PATH = DIRECTORY_ENDPOINTS.unregister
const SYNC_PATH = DIRECTORY_ENDPOINTS.sync
const REQUEST_TIMEOUT_MS = 15000

/** 解析 merchant.json 的 market 块 + 环境变量兜底。未配置目录时返回 null。 */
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

/** 本地目录状态文件：记录 merchant_id / manage_token / 上架时间与最近错误。 */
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

/** 向目录发请求；非 2xx 时把目录返回的 message 透传为错误。 */
export async function directoryRequest(url, path, { method = 'GET', body, timeoutMs = REQUEST_TIMEOUT_MS, headers = {} } = {}) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      // 出站身份（GB/Z 185.3 双向鉴别）：有国标身份码/商家 ID 就附上，供目录识别来源
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = await res.json().catch(() => ({
    ok: false,
    code: 'BAD_RESPONSE',
    message: `目录返回非 JSON 响应（HTTP ${res.status}）`,
  }))
  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.message || `目录请求失败（HTTP ${res.status}）`)
    err.code = data?.code ?? 'MARKET_ERROR'
    err.data = data
    throw err
  }
  return data
}

/**
 * 出站身份头：把商家自己的国标身份码与商家 ID 附到请求上。
 * 只发标识，不发凭证与任何业务数据。
 */
export function identityHeadersOf(merchant) {
  const id = merchant?.dsh?.identity ?? {}
  const out = {}
  if (typeof id.code === 'string' && id.code) out['x-agent-id'] = id.code
  if (typeof merchant?.merchant?.id === 'string' && merchant.merchant.id) out['x-agentbus-id'] = merchant.merchant.id
  return out
}

/**
 * 上架：POST /api/register，成功后把 manage_token 等写进本地状态文件。
 * 幂等：目录对同一店头重复注册返回同一 manage_token。
 */
export async function listOnMarket({ marketUrl, storefrontUrl, categories = [], contact, dataDir, merchant }) {
  const data = await directoryRequest(marketUrl, REGISTER_PATH, {
    method: 'POST',
    body: { storefront_url: storefrontUrl, categories, contact },
    headers: identityHeadersOf(merchant),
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
export async function unlistFromMarket({ marketUrl, dataDir, merchant }) {
  const state = readMarketState(dataDir)
  if (!state?.listed || !state.manage_token) {
    return { ok: false, code: 'NOT_LISTED', message: '本地没有上架记录，无需下架' }
  }
  const data = await directoryRequest(marketUrl, UNREGISTER_PATH, {
    method: 'POST',
    body: { merchant_id: state.merchant_id, manage_token: state.manage_token },
    headers: identityHeadersOf(merchant),
  })
  clearMarketState(dataDir)
  return { ...data, state: null }
}

/** 主动同步：POST /api/sync?merchant_id=<id>，让目录立即重拉商品快照。 */
export async function syncToMarket({ marketUrl, dataDir, merchant }) {
  const state = readMarketState(dataDir)
  if (!state?.listed || !state.merchant_id) {
    return { ok: false, code: 'NOT_LISTED', message: '本地没有上架记录，无法同步' }
  }
  const data = await directoryRequest(marketUrl, `${SYNC_PATH}?merchant_id=${encodeURIComponent(state.merchant_id)}`, {
    method: 'POST',
    headers: identityHeadersOf(merchant),
  })
  if (state) {
    state.last_synced_at = new Date().toISOString()
    state.last_error = null
    writeMarketState(dataDir, state)
  }
  return { ...data, state }
}

/** 本地目录状态快照（不访问网络）。 */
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
    logger?.warn?.('[agentbus-connector] market.auto_list=true 但缺少 storefront_url（market.storefront_url 或 dsh.agent.public_base_url），跳过自动上架')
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
      merchant: runtime.merchant,
    })
    logger?.info?.(`[agentbus-connector] 已自动上架目录 ${cfg.url}（merchant_id=${result.merchant_id}）`)
    return result
  } catch (err) {
    logger?.warn?.(`[agentbus-connector] 自动上架失败：${err.message}`)
    return { ok: false, code: err.code ?? 'AUTO_LIST_FAILED', message: err.message }
  }
}
