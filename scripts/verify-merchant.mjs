/**
 * CLI：远程店头合规检查（Runtime 无关）。
 *
 * 用法：node scripts/verify-merchant.mjs https://shop.example.com [--json]
 * 退出码：0 PASS/PARTIAL（可收录）；1 FAIL（拒绝收录）；2 用法错误。
 *
 * 设计原则：
 * - 这是"目录的审核工具"，不是"插件的自检工具"——只看 HTTP 端点，不关心用什么实现；
 * - 只读，不发任何写请求，不携带商家密钥；
 * - 目录侧纪律同步：不解析凭证内容、不判真伪，只检查结构是否存在。
 */
import { DIRECTORY_EXTENSION_URI } from '../lib/a2a.js'

const args = process.argv.slice(2)
const target = args.find((a) => !a.startsWith('--'))
const asJson = args.includes('--json')
if (!target) {
  console.error('用法：node scripts/verify-merchant.mjs <https://店头地址> [--json]')
  process.exit(2)
}

const TIMEOUT_MS = 10000

const CATALOG_PATHS = ['/dsh-agent-business-api/cards/catalog.json', '/cards/catalog.json']
const STOREFRONT_PATHS = ['/dsh-agent-business-api/storefront', '/storefront']
const AGENT_CARD_PATHS = ['/.well-known/agent-card.json', '/agent-card.json']
const UTP_PATHS = ['/.well-known/utp', '/.well-known/utp-manifest.json']

const results = []
const record = (level, name, ok, detail) => results.push({ level, name, ok, detail })

async function getJson(url) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' }, redirect: 'follow' })
    if (!res.ok) return { ok: false, status: res.status, body: null }
    return { ok: true, status: res.status, body: await res.json() }
  } catch (err) {
    return { ok: false, status: 0, body: null, error: err.name === 'AbortError' ? 'timeout' : err.message }
  } finally {
    clearTimeout(timer)
  }
}

async function getStatus(url) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' })
    return { ok: res.ok, status: res.status }
  } catch (err) {
    return { ok: false, status: 0, error: err.name === 'AbortError' ? 'timeout' : err.message }
  } finally {
    clearTimeout(timer)
  }
}

const root = target.replace(/\/+$/, '')

// ---------- 必需：商品目录 ----------
let catalog = null
let catalogUrl = null
for (const p of CATALOG_PATHS) {
  const r = await getJson(root + p)
  if (r.ok && r.body) {
    catalog = r.body
    catalogUrl = root + p
    break
  }
}
if (!catalog) {
  record('MUST', '商品目录', false, `两个候选路径均不可用（${CATALOG_PATHS.join(' / ')}）`)
} else {
  const cards = Array.isArray(catalog) ? catalog : Array.isArray(catalog.cards) ? catalog.cards : []
  if (cards.length === 0) {
    record('MUST', '商品目录', false, `${catalogUrl} 返回空目录`)
  } else {
    const bad = cards.filter((c) => {
      if (!c || typeof c !== 'object') return true
      if (c.schema !== 'dsh-product-card/1.0') return true
      const p = c.product
      if (!p || typeof p !== 'object') return true
      return !(c.card_id && p.item_id && p.name && p.price?.amount && p.price?.currency)
    })
    if (bad.length > 0) {
      record('MUST', '商品目录', false, `${cards.length} 张卡片中 ${bad.length} 张字段不合规（需 schema/card_id/product.item_id/name/price）`)
    } else {
      record('MUST', '商品目录', true, `${cards.length} 张卡片全部合规（${catalogUrl}）`)
    }
  }
}

// ---------- 必需：店铺页 ----------
let storefrontOk = false
for (const p of STOREFRONT_PATHS) {
  const r = await getStatus(root + p)
  if (r.ok) {
    storefrontOk = true
    record('MUST', '店铺页', true, `${root + p} → ${r.status}`)
    break
  }
}
if (!storefrontOk) record('MUST', '店铺页', false, `两个候选路径均不可用（${STOREFRONT_PATHS.join(' / ')}）`)

// ---------- 必需：Agent Card ----------
let agentCard = null
let agentCardUrl = null
for (const p of AGENT_CARD_PATHS) {
  const r = await getJson(root + p)
  if (r.ok && r.body && typeof r.body === 'object') {
    agentCard = r.body
    agentCardUrl = root + p
    break
  }
}
if (!agentCard) {
  record('MUST', 'Agent Card', false, `两个候选路径均不可用（${AGENT_CARD_PATHS.join(' / ')}）`)
} else if (!agentCard.name || !agentCard.url) {
  record('MUST', 'Agent Card', false, `${agentCardUrl} 缺少 name 或 url`)
} else {
  record('MUST', 'Agent Card', true, `${agentCard.name} → ${agentCard.url}`)
}

// ---------- 推荐：UTP Profile ----------
let utp = null
let utpUrl = null
for (const p of UTP_PATHS) {
  const r = await getJson(root + p)
  if (r.ok && r.body) {
    utp = r.body
    utpUrl = root + p
    break
  }
}
if (!utp) {
  record('SHOULD', 'UTP Profile', false, '未发布 /.well-known/utp（不阻断收录，但买家 Agent 无法按原语协商）')
} else if (typeof utp.utp?.version !== 'string') {
  record('SHOULD', 'UTP Profile', false, `${utpUrl} 缺少 utp.version，按 invalid 记录`)
} else {
  const prims = Object.keys(utp.utp.primitives ?? {}).filter((k) => k.startsWith('utp.'))
  record('SHOULD', 'UTP Profile', true, `version ${utp.utp.version}，${prims.length} 个原语`)
}

// ---------- 推荐：目录扩展 ----------
if (agentCard) {
  const list = Array.isArray(agentCard.extensions) ? agentCard.extensions : []
  const ext = list.find((e) => e && typeof e === 'object' && (
    e.uri === DIRECTORY_EXTENSION_URI ||
    e.uri === 'https://ai.coolha.com/specs/dsh-agent-directory/0.3' ||
    // 向后兼容旧店头
    e.uri === 'https://agentbus.top/specs/dsh-agent-directory/0.3'
  ))
  if (!ext) {
    record('SHOULD', '目录扩展', false, 'Agent Card 未声明 directory-extension/0.3（身份与凭证字段将为空）')
  } else {
    const types = Array.isArray(ext.dsh_attestations) ? ext.dsh_attestations.length : 0
    record('SHOULD', '目录扩展', true, `身份码 ${ext.dsh_identity_code ?? '未声明'}，凭证引用 ${types} 条，交付凭证模板 ${ext.dsh_delivery_receipt_endpoint ? '有' : '无'}`)
  }
}

// ---------- 推荐：ACT 2.1 四域信任声明 ----------
const actRes = await getJson(`${root}/.well-known/act-profile.json`)
if (!actRes.ok || !actRes.body || typeof actRes.body !== 'object') {
  record('SHOULD', 'ACT 2.1 Profile', false, '未发布 /.well-known/act-profile.json')
} else {
  const d = actRes.body.domains ?? {}
  const ok = actRes.body.protocol === 'ACT' && d.ADD && d.CID && d.PSD && d.TSD
  record('SHOULD', 'ACT 2.1 Profile', Boolean(ok), ok ? `version ${actRes.body.version ?? '—'}（ADD/CID/PSD/TSD 齐全）` : '缺少 protocol=ACT 或四域字段')
}

// ---------- 推荐：A2A JSON-RPC ----------
const a2aRes = await getJson(`${root}/a2a`)
if (!a2aRes.ok || !a2aRes.body || !a2aRes.body.ok || !Array.isArray(a2aRes.body.methods)) {
  record('SHOULD', 'A2A JSON-RPC', false, 'GET /a2a 不可用或缺少 methods 声明')
} else {
  record('SHOULD', 'A2A JSON-RPC', true, `${a2aRes.body.methods.length} 个方法（${a2aRes.body.methods.join(', ')}）`)
}

// ---------- 推荐：支付宝同步回跳页 ----------
const retRes = await getStatus(`${root}/dsh-agent-business-api/payments/alipay/return`)
record('SHOULD', '支付宝同步回跳页', retRes.ok, retRes.ok ? `/dsh-agent-business-api/payments/alipay/return → ${retRes.status}` : `HTTP ${retRes.status || retRes.error || 'error'}`)

// ---------- 判定 ----------
const mustFails = results.filter((r) => r.level === 'MUST' && !r.ok)
const shouldFails = results.filter((r) => r.level === 'SHOULD' && !r.ok)
const verdict = mustFails.length > 0 ? 'FAIL' : shouldFails.length > 0 ? 'PARTIAL' : 'PASS'

if (asJson) {
  console.log(JSON.stringify({ target: root, verdict, results }, null, 2))
} else {
  console.log(`\n店头合规检查 · ${root}\n`)
  for (const r of results) {
    const mark = r.ok ? '✓' : r.level === 'MUST' ? '✗' : '⚠'
    console.log(`${mark} [${r.level}] ${r.name}：${r.detail}`)
  }
  const label = {
    PASS: '✅ PASS — 可收录（必需端点齐全，能力声明完整）',
    PARTIAL: '🟡 PARTIAL — 可收录，但能力声明不完整（标注降级）',
    FAIL: '❌ FAIL — 拒绝收录（必需端点缺失）',
  }[verdict]
  console.log(`\n结论：${label}`)
  if (mustFails.length > 0) {
    console.log(`\n修复建议：`)
    for (const f of mustFails) console.log(`  - 补齐「${f.name}」：${f.detail}`)
  }
  console.log('')
}

process.exit(verdict === 'FAIL' ? 1 : 0)
