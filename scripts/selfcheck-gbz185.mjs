/**
 * GB/Z 185—2026 对齐自检（**自检工具，不是官方评测，不构成认证**）。
 *
 * 用途：商家/开发者在本机快速核对插件对 GB/Z 185 的投影项是否齐全：
 * - 185.2 身份码：结构检查（不验校验码）
 * - 185.3 身份管理：核验状态字段、凭据引用、审计记录带身份
 * - 185.4 智能体描述：描述投影可生成、修订号随内容变化
 * - 185.7 工具调用：工具清单字段完整
 * - AIP/ACPs：ACS 投影可生成
 * - 可选 --url：检查已部署店头的 well-known 端点可达
 *
 * 官方评测请走中国电子技术标准化研究院的"求索"评测基准体系，
 * 本脚本不冒充、不替代。
 *
 * 用法：
 *   node scripts/selfcheck-gbz185.mjs [merchant.json] [--url https://shop.example.com]
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { validateMerchant, normalizeMerchant, IDENTITY_VERIFICATION_LEVELS } from '../lib/schema.js'
import { buildAgentDescription, descriptionDigest, buildToolManifest, buildAcs, isAicCode, AGENT_DESCRIPTION_PATH, ACS_PATH } from '../lib/gbz185.js'
import { trackAgentDescription } from '../lib/description-history.js'
import { Ledger } from '../lib/ledger.js'
import { TOOL_CATALOG } from '../lib/tool-catalog.js'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const urlFlagIdx = args.indexOf('--url')
const baseUrl = urlFlagIdx >= 0 ? String(args[urlFlagIdx + 1] ?? '').replace(/\/+$/, '') : ''
const fileArg = args.find((a, i) => !a.startsWith('--') && i !== urlFlagIdx + 1)
const merchantFile = resolve(fileArg ?? join(here, '..', 'examples', 'merchant.example.json'))

const results = []
const add = (id, name, status, detail) => results.push({ id, name, status, detail })

if (!existsSync(merchantFile)) {
  console.error(`找不到商家档案：${merchantFile}`)
  process.exit(2)
}
const raw = JSON.parse(readFileSync(merchantFile, 'utf8'))
const report = validateMerchant(raw)
const merchant = normalizeMerchant(raw)

// ---------- 185.2 身份码 ----------
const identity = merchant.dsh?.identity ?? {}
const code = typeof identity.code === 'string' && identity.code !== '' ? identity.code : null
if (!code) {
  add('185.2', '智能体身份码', 'skip', '未配置 dsh.identity.code（可选，不阻断营业；通过身份注册服务方取得后填入）')
} else if (!/^[0-9A-Za-z]+(\.[0-9A-Za-z]+)+$/.test(code)) {
  add('185.2', '智能体身份码', 'fail', `身份码不符合分层标识结构（形如 1.2.156.…）：${code}`)
} else if (isAicCode(code)) {
  add('185.2', '智能体身份码', 'pass', `符合 AIC 结构（1.2.156.3088.…，10 段）；校验码未验证（需注册服务商盐值，插件不假装能验）`)
} else {
  add('185.2', '智能体身份码', 'warn', `是分层标识但非 AIC 前缀（1.2.156.3088）；若尚未通过 AIP 注册服务分配则属正常：${code}`)
}

// ---------- 185.3 身份管理 ----------
if (identity.verification !== undefined && identity.verification !== null) {
  const ok = IDENTITY_VERIFICATION_LEVELS.includes(identity.verification)
  add('185.3', '核验状态字段', ok ? 'pass' : 'fail', ok ? `verification=${identity.verification}` : `非法取值：${identity.verification}`)
} else {
  add('185.3', '核验状态字段', code ? 'warn' : 'skip', code ? '已填身份码但未写 verification，归一化后按 unverified 处理' : '未配置身份码，跳过')
}
if (identity.verification === 'verified' && !identity.issuer && !identity.credential_ref) {
  add('185.3', '核验声明可追溯', 'warn', '声明 verified 但没有 issuer / credential_ref，只能算商家自述')
} else {
  add('185.3', '核验声明可追溯', identity.verification ? 'pass' : 'skip', identity.verification ? `issuer=${identity.issuer ?? '(未填)'}，credential=${identity.credential_ref ? '已配置引用' : '(未配置)'}` : '未声明核验状态')
}
if (identity.credential_ref) {
  const refOk = typeof identity.credential_ref === 'string' && identity.credential_ref.startsWith('env://')
  const envName = refOk ? identity.credential_ref.slice('env://'.length) : ''
  add('185.3', '凭证引用', refOk ? (process.env[envName] ? 'pass' : 'warn') : 'fail', refOk ? `env://${envName} ${process.env[envName] ? '已设置' : '当前环境未设置（部署时注入即可）'}` : '必须是 env:// 引用')
} else {
  add('185.3', '凭证引用', 'skip', '未配置 dsh.identity.credential_ref（可选）')
}

// ---------- 185.4 智能体描述 + 修订记录 ----------
{
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-gbz185-'))
  try {
    const first = trackAgentDescription(merchant, { dataDir: tmp, now: '2026-01-01T00:00:00.000Z' })
    const again = trackAgentDescription(merchant, { dataDir: tmp, now: '2026-01-02T00:00:00.000Z' })
    const required = ['schema', 'agent', 'identity', 'provider', 'functions', 'permissions', 'service_scope', 'endpoints', 'revision_id']
    const missing = required.filter((k) => first[k] === undefined)
    add('185.4', '描述投影字段', missing.length === 0 ? 'pass' : 'fail', missing.length === 0 ? `含 ${required.length} 个必需区块（功能 / 权限 / 服务范围 / 端点）` : `缺少：${missing.join(', ')}`)
    add('185.4', '描述修订号稳定', first.revision === 1 && again.revision === 1 ? 'pass' : 'fail', `首次 revision=${first.revision}，内容未变再取 revision=${again.revision}`)

    const mutated = structuredClone(merchant)
    mutated.merchant.name = `${mutated.merchant.name}（改名）`
    const changed = trackAgentDescription(mutated, { dataDir: tmp, now: '2026-01-03T00:00:00.000Z' })
    const keys = changed.changelog?.at(-1)?.changes ?? []
    add(
      '185.4',
      '描述变更记录',
      changed.revision === 2 && keys.length > 0 ? 'pass' : 'fail',
      `改名后 revision=${changed.revision}，变更区块：${keys.join(', ') || '(无)'}`,
    )
    add('185.4', '描述摘要可复算', descriptionDigest(buildAgentDescription(merchant)) === first.revision_id ? 'pass' : 'warn', `revision_id=${String(first.revision_id).slice(0, 24)}…`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ---------- 185.7 工具清单 ----------
{
  const manifest = buildToolManifest(merchant)
  const bad = manifest.tools.filter((t) => !t.description || !t.parameters || t.parameters.type !== 'object')
  add('185.7', '工具清单完整', bad.length === 0 ? 'pass' : 'fail', `${manifest.count} 个工具（档位 ${manifest.tier}）；缺描述/参数的工具：${bad.length}`)
  const withAction = manifest.tools.filter((t) => t.utp_action).length
  add('185.7', '工具与原语映射', withAction > 0 ? 'pass' : 'warn', `${withAction} 个工具标注了 UTP Action；发现/信任/市场类工具不映射`)
  const known = new Set(TOOL_CATALOG.map((t) => t.name))
  const unknown = manifest.tools.filter((t) => !known.has(t.name))
  add('185.7', '目录一致性', unknown.length === 0 ? 'pass' : 'fail', unknown.length === 0 ? '清单工具全部来自 tool-catalog' : `未登记：${unknown.map((t) => t.name).join(', ')}`)
}

// ---------- AIP/ACPs ACS 投影 ----------
{
  const acs = buildAcs(merchant)
  const required = ['aic', 'active', 'lastModifiedTime', 'protocolVersion', 'name', 'description', 'provider', 'endPoints', 'capabilities', 'skills']
  const missing = required.filter((k) => acs[k] === undefined)
  add('AIP', 'ACS 投影字段', missing.length === 0 ? 'pass' : 'fail', missing.length === 0 ? `protocolVersion=${acs.protocolVersion}，skills=${acs.skills.length}，endPoints=${acs.endPoints.length}` : `缺少：${missing.join(', ')}`)
  add('AIP', 'ACS 身份码', acs.aic ? 'pass' : 'warn', acs.aic ? `aic=${acs.aic}` : 'aic 为 null：通过 AIP 注册服务（ATR）取得身份码后再填，插件不伪造')
}

// ---------- 185.3 / 审计带身份 ----------
{
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-gbz185-audit-'))
  try {
    const L = Ledger.open({ merchant, dir: tmp, secret: 'selfcheck-secret' })
    const item = merchant.catalog.find((i) => i.status !== 'inactive')
    const res = L.createOrder({
      client_order_id: 'selfcheck-order-1',
      item_id: item.item_id,
      quantity: 1,
      buyer: { national_agent_id: '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT', agentbus_id: 'buyer-agent-selfcheck' },
    })
    if (!res.ok) {
      add('185.3', '审计记录带身份', 'warn', `无法建测试订单（${res.code}），跳过审计检查`)
    } else {
      const auditDir = join(tmp, 'audit')
      const files = existsSync(auditDir) ? readdirSync(auditDir).filter((f) => f.endsWith('.jsonl')) : []
      const lines = files.flatMap((f) => readFileSync(join(auditDir, f), 'utf8').split('\n').filter(Boolean)).map((l) => JSON.parse(l))
      const rec = lines.find((l) => l.action === 'order.created')
      const ok = Boolean(rec && rec.merchant_id === merchant.merchant.id && rec.counterparty?.national_agent_id === '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT' && rec.counterparty?.agentbus_id === 'buyer-agent-selfcheck')
      add('185.3', '审计记录带身份', ok ? 'pass' : 'fail', ok ? 'order.created 含 merchant_id、counterparty.national_agent_id、counterparty.agentbus_id' : '审计记录缺少本店或对方身份字段')
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ---------- 可选：已部署店头端点可达 ----------
if (baseUrl) {
  const paths = ['/healthz', '/.well-known/agent-card.json', '/.well-known/utp', AGENT_DESCRIPTION_PATH, ACS_PATH]
  for (const p of paths) {
    try {
      const res = await fetch(`${baseUrl}${p}`, { signal: AbortSignal.timeout(8000) })
      const text = await res.text()
      let okJson = true
      if (p !== '/healthz') {
        try {
          JSON.parse(text)
        } catch {
          okJson = false
        }
      }
      add('well-known', p, res.status === 200 && okJson ? 'pass' : 'fail', `HTTP ${res.status}${okJson ? '' : '（非 JSON）'}`)
    } catch (err) {
      add('well-known', p, 'fail', `请求失败：${err?.message ?? err}`)
    }
  }
} else {
  add('well-known', '端点可达', 'skip', '未传 --url，跳过线上检查（部署后建议加 --url 再跑一次）')
}

// ---------- 输出 ----------
const label = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' }
console.log('GB/Z 185 对齐自检（非官方评测，不构成认证）')
console.log(`商家档案：${merchantFile}`)
console.log(`商家：${merchant.merchant?.name}（${merchant.merchant?.id}）`)
console.log(`档案校验：${report.ok ? '通过' : '未通过'}（errors=${report.errors.length}，warnings=${report.warnings.length}）`)
console.log('')
for (const r of results) {
  console.log(`[${label[r.status]}] ${r.id} ${r.name} — ${r.detail}`)
}
const counts = results.reduce((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {})
console.log('')
console.log(`合计：PASS ${counts.pass ?? 0} · WARN ${counts.warn ?? 0} · FAIL ${counts.fail ?? 0} · SKIP ${counts.skip ?? 0}`)
console.log('说明：本自检只核对插件自身的投影项；官方标准符合性评测请申请"求索"评测基准体系。')
process.exit((counts.fail ?? 0) > 0 ? 1 : 0)
