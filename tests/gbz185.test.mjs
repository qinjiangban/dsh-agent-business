import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { normalizeMerchant, validateMerchant, ALL_TOOLS } from '../lib/schema.js'
import { buildAgentCard, DIRECTORY_EXTENSION_URI } from '../lib/a2a.js'
import { buildAgentDescription, descriptionDigest, buildToolManifest, buildAcs, isAicCode, identityView } from '../lib/gbz185.js'
import { trackAgentDescription, descriptionStateFile } from '../lib/description-history.js'
import { TOOL_CATALOG, BOOTSTRAP_TOOL_CATALOG, ALWAYS_REGISTERED_TOOLS } from '../lib/tool-catalog.js'
import { authorize, agentIdentityOf } from '../lib/auth.js'
import { Ledger } from '../lib/ledger.js'
import { registerBackendApi } from '../lib/backend.js'
import { createRuntime } from '../lib/runtime.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = () => JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
const merchant = normalizeMerchant(fixture())

function withIdentity(extra = {}) {
  const raw = fixture()
  raw.dsh = { ...(raw.dsh ?? {}), identity: { code: '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT', issuer: '示例注册服务方', ...extra } }
  return normalizeMerchant(raw)
}

test('身份字段：verification 枚举校验与归一化默认值', () => {
  const ok = validateMerchant({ ...fixture(), dsh: { ...fixture().dsh, identity: { code: '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT', verification: 'pending' } } })
  assert.equal(ok.ok, true)

  const bad = validateMerchant({ ...fixture(), dsh: { ...fixture().dsh, identity: { code: '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT', verification: 'trusted' } } })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((e) => e.path === 'dsh.identity.verification'))

  const m = withIdentity()
  assert.equal(m.dsh.identity.verification, 'unverified')
  assert.equal(m.dsh.identity.credential_ref, null)
})

test('身份字段：credential_ref 只接受 env://，verified 无凭据时告警', () => {
  const badRef = validateMerchant({
    ...fixture(),
    dsh: { ...fixture().dsh, identity: { code: '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT', credential_ref: 'plain-credential' } },
  })
  assert.equal(badRef.ok, false)
  assert.ok(badRef.errors.some((e) => e.path === 'dsh.identity.credential_ref'))

  const warn = validateMerchant({
    ...fixture(),
    dsh: { ...fixture().dsh, identity: { code: '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT', verification: 'verified' } },
  })
  assert.equal(warn.ok, true)
  assert.ok(warn.warnings.some((w) => w.path === 'dsh.identity.verification'))
})

test('AIC 结构判定：10 段 + 1.2.156.3088 前缀（不验校验码）', () => {
  assert.equal(isAicCode('1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT'), true)
  assert.equal(isAicCode('1.2.156.3088.1.1.34C2.478BDF.3GF546'), false)
  assert.equal(isAicCode('1.2.156.9999.1.1.34C2.478BDF.3GF546.0PQT'), false)
  assert.equal(isAicCode('GB-Z185-TEST-001'), false)
})

test('身份视图：不暴露 credential_ref 原文', () => {
  const m = withIdentity({ credential_ref: 'env://DSH_AGENT_CREDENTIAL' })
  const view = identityView(m)
  assert.equal(view.national_agent_id, '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT')
  assert.equal(view.credential_configured, true)
  assert.equal(JSON.stringify(view).includes('DSH_AGENT_CREDENTIAL'), false)
  assert.equal(view.aic_format, 'aic_oid')
})

test('Agent Card 目录扩展带核验状态；无身份码时不伪造状态', () => {
  const card = buildAgentCard(withIdentity({ verification: 'pending' }))
  const ext = card.extensions.find((e) => e.uri === DIRECTORY_EXTENSION_URI)
  assert.equal(ext.dsh_identity_verification, 'pending')

  const plain = buildAgentCard(merchant)
  const plainExt = plain.extensions.find((e) => e.uri === DIRECTORY_EXTENSION_URI)
  assert.equal(plainExt.dsh_identity_code, null)
  assert.equal(plainExt.dsh_identity_verification, null)
})

test('智能体描述：功能 / 权限 / 服务范围 / 端点齐全且摘要稳定', () => {
  const desc = buildAgentDescription(merchant, { now: '2026-01-01T00:00:00.000Z' })
  assert.equal(desc.schema, 'https://github.com/qinjiangban/dsh-agent-business/specs/agent-description/1.0')
  assert.equal(desc.functions.length, 6)
  assert.ok(desc.permissions.scopes.some((s) => s.scope === 'pay:initiate' && s.required === true))
  assert.equal(desc.service_scope.currency, 'CNY')
  assert.equal(desc.service_scope.catalog_count, 2)
  assert.equal(desc.endpoints.agent_card, 'https://api.example.invalid/.well-known/agent-card.json')
  assert.equal(desc.endpoints.acs, 'https://api.example.invalid/.well-known/acs.json')
  assert.equal(desc.endpoints.agent_description, 'https://api.example.invalid/.well-known/agent-description.json')

  // 仅 updated_at 不同 → 摘要不变
  const later = buildAgentDescription(merchant, { now: '2026-02-02T00:00:00.000Z' })
  assert.equal(descriptionDigest(desc), descriptionDigest(later))
  assert.equal(desc.revision_id, descriptionDigest(desc))
})

test('描述修订记录：内容不变不升版，内容变了升版并记变更区块', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desc-'))
  try {
    const first = trackAgentDescription(merchant, { dataDir: dir, now: 1_700_000_000_000 })
    assert.equal(first.revision, 1)
    assert.equal(first.changelog.length, 1)
    assert.deepEqual(first.changelog[0].changes, ['initial'])

    const same = trackAgentDescription(merchant, { dataDir: dir, now: 1_700_100_000_000 })
    assert.equal(same.revision, 1)
    assert.equal(same.updated_at, first.updated_at)

    const changed = structuredClone(merchant)
    changed.merchant.name = '改名后的店'
    const second = trackAgentDescription(changed, { dataDir: dir, now: 1_700_200_000_000 })
    assert.equal(second.revision, 2)
    assert.ok(second.changelog.at(-1).changes.includes('agent'))
    assert.ok(readFileSync(descriptionStateFile(dir), 'utf8').includes('"revision": 2'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('工具清单（185.7）：只列当前档位注册的工具，字段完整', () => {
  const manifest = buildToolManifest(merchant)
  assert.equal(manifest.tier, 'full_transaction')
  const names = manifest.tools.map((t) => t.name)
  for (const n of ['search_catalog', 'create_order', 'get_agent_description', 'merchant_add_item']) {
    assert.ok(names.includes(n), `缺少 ${n}`)
  }
  assert.ok(names.includes('merchant_market_list'), '始终注册的市场工具应在清单内')
  for (const t of manifest.tools) {
    assert.ok(t.description)
    assert.equal(t.parameters.type, 'object')
    assert.equal(typeof t.read_only, 'boolean')
    assert.equal(typeof t.idempotent, 'boolean')
    assert.equal(typeof t.approval_required, 'boolean')
  }
  assert.equal(manifest.tools.find((t) => t.name === 'issue_refund').approval_required, true)
  assert.equal(manifest.tools.find((t) => t.name === 'create_order').utp_action, 'utp.purchase.create')
  assert.equal(manifest.bootstrap_tools.length, 2)

  // 低档位只列该档位可用的工具
  const guided = structuredClone(merchant)
  guided.capabilities.tier = 'guided_sales'
  guided.capabilities.tools = ['search_catalog', 'get_product']
  const gm = buildToolManifest(guided)
  assert.equal(gm.tools.some((t) => t.name === 'create_order'), false)
  assert.equal(gm.tools.some((t) => t.name === 'search_catalog'), true)
})

test('工具目录与 lib/tools.js 源码一致（防漏登记）', () => {
  const src = readFileSync(join(here, '..', 'lib', 'tools.js'), 'utf8')
  const found = new Set()
  for (const m of src.matchAll(/\badd\('([a-z_]+)'/g)) found.add(m[1])
  for (const m of src.matchAll(/\bdef\(runtime, '([a-z_]+)'/g)) found.add(m[1])
  const catalog = new Set([...TOOL_CATALOG.map((t) => t.name), ...BOOTSTRAP_TOOL_CATALOG.map((t) => t.name)])
  for (const n of found) assert.ok(catalog.has(n), `tools.js 里的 ${n} 未登记到 tool-catalog`)
  for (const n of catalog) assert.ok(found.has(n), `tool-catalog 里的 ${n} 在 tools.js 中不存在`)
  for (const n of ALL_TOOLS) assert.ok(catalog.has(n), `ALL_TOOLS 里的 ${n} 不在工具目录`)
  for (const n of ALWAYS_REGISTERED_TOOLS) assert.ok(catalog.has(n), `始终注册工具 ${n} 不在工具目录`)
})

test('ACS 投影（AIP/ACPs）：字段与边界', () => {
  const acs = buildAcs(merchant)
  assert.equal(acs.aic, null, '没有身份码时不伪造 aic')
  assert.equal(acs.protocolVersion, '02.02')
  assert.equal(acs.name, '联调演示店')
  assert.equal(acs.endPoints.length, 1)
  assert.equal(acs.skills.length, 2)
  assert.equal(acs.capabilities.streaming, false)

  const withId = buildAcs(withIdentity())
  assert.equal(withId.aic, '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT')
})

test('双向身份鉴别：require_agent_identity 拒绝无身份码 / 非法身份码，放行合法身份码', () => {
  const cfg = { apiKey: 'k', adminToken: null, requireReadAuth: false, requireAgentIdentity: true, requireAgentCredential: false }
  const req = (headers) => ({ path: '/cards/demo-ebook/order', method: 'POST', headers, remote: '203.0.113.9' })

  const noId = authorize(req({}), cfg)
  assert.equal(noId.ok, false)
  assert.equal(noId.status, 401)
  assert.equal(noId.body.code, 'AGENT_ID_REQUIRED')

  const badId = authorize(req({ 'x-agent-id': 'not an identity' }), cfg)
  assert.equal(badId.ok, false)
  assert.equal(badId.body.code, 'AGENT_ID_INVALID')

  const okId = authorize(req({ 'x-agent-id': '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT' }), cfg)
  assert.equal(okId.ok, true)
  assert.equal(okId.scope, 'write')

  // 默认关闭时不影响人类买家购物卡下单
  const off = authorize(req({}), { ...cfg, requireAgentIdentity: false })
  assert.equal(off.ok, true)

  const credCfg = { ...cfg, requireAgentCredential: true }
  const noCred = authorize(req({ 'x-agent-id': '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT' }), credCfg)
  assert.equal(noCred.ok, false)
  assert.equal(noCred.body.code, 'AGENT_CREDENTIAL_REQUIRED')
  const withCred = authorize(req({ 'x-agent-id': '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT', 'x-agent-credential': 'vc-ref-123' }), credCfg)
  assert.equal(withCred.ok, true)

  const parsed = agentIdentityOf({ 'x-agent-id': ' 1.2.3.4 ', 'x-agentbus-id': 'ab-1', 'x-agent-credential': 'x' })
  assert.equal(parsed.agent_id, '1.2.3.4')
  assert.equal(parsed.agentbus_id, 'ab-1')
  assert.equal(parsed.credential_present, true)
})

test('审计带身份：本店身份 + 对方身份码 / agentbus_id（不含 PII）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-audit-id-'))
  try {
    const m = withIdentity()
    const L = Ledger.open({ merchant: m, dir, secret: 's' })
    const r = L.createOrder({
      client_order_id: 'audit-id-1',
      item_id: 'demo-ebook',
      quantity: 1,
      buyer: { name: '张三', contact: '13800000000', national_agent_id: '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT', agentbus_id: 'ab-buyer-1' },
    })
    assert.equal(r.ok, true)
    const auditDir = join(dir, 'audit')
    const lines = readdirSync(auditDir)
      .filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => readFileSync(join(auditDir, f), 'utf8').split('\n').filter(Boolean))
      .map((l) => JSON.parse(l))
    const rec = lines.find((l) => l.action === 'order.created')
    assert.ok(rec)
    assert.equal(rec.merchant_id, m.merchant.id)
    assert.equal(rec.merchant_agent_id, '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT')
    assert.equal(rec.counterparty.national_agent_id, '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT')
    assert.equal(rec.counterparty.agentbus_id, 'ab-buyer-1')
    // 审计绝不写姓名/联系方式原文
    const text = JSON.stringify(rec)
    assert.equal(text.includes('张三'), false)
    assert.equal(text.includes('13800000000'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('well-known：agent-description.json 与 acs.json 路由', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-wk-gbz-'))
  try {
    const merchantFile = join(dir, 'merchant.json')
    writeFileSync(merchantFile, readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))
    const rt = createRuntime({ baseDir: dir, config: { merchantFile, dataDir: join(dir, 'data') } })
    const captured = {}
    const fakeServer = { register(spec) { captured[spec.path] = spec; return () => {} } }
    const ctx = {
      get: (n) => (n === 'webServer' ? fakeServer : undefined),
      effect: (fn) => { fn(); return () => {} },
      logger: { warn() {} },
    }
    registerBackendApi(ctx, rt)

    const call = async (url) => {
      let status = 0
      let data = null
      const res = new EventEmitter()
      res.destroyed = false
      res.writableEnded = false
      res.writeHead = (s) => { status = s }
      res.end = (buf) => { res.writableEnded = true; data = JSON.parse(buf.toString('utf8')) }
      const req = new EventEmitter()
      req.method = 'GET'
      req.url = url
      await captured['/.well-known'].handler(req, res)
      return { status, data }
    }

    const desc = await call('/.well-known/agent-description.json')
    assert.equal(desc.status, 200)
    assert.equal(desc.data.revision, 1)
    assert.equal(desc.data.agent.name, '联调演示店')
    assert.ok(Array.isArray(desc.data.functions))

    const desc2 = await call('/.well-known/agent-description.json')
    assert.equal(desc2.data.revision, 1, '内容未变不应升修订号')

    const acs = await call('/.well-known/acs.json')
    assert.equal(acs.status, 200)
    assert.equal(acs.data.protocolVersion, '02.02')
    assert.equal(acs.data.name, '联调演示店')
    assert.ok(Array.isArray(acs.data.skills))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
