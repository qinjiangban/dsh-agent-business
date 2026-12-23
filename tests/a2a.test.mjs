import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeMerchant } from '../lib/schema.js'
import { buildAgentCard, buildUtpProfile, buildUtpRuntime, buildEndpointInventory, buildBridgeHint, UTP_TOOL_MAP, UTP_ACTION_MAP, DIRECTORY_EXTENSION_URI } from '../lib/a2a.js'

const here = dirname(fileURLToPath(import.meta.url))
const merchant = normalizeMerchant(JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')))

test('Agent Card：结构完整、技能来自目录', () => {
  const card = buildAgentCard(merchant)
  assert.equal(card.name, '联调演示店')
  assert.equal(card.url, 'https://api.example.invalid')
  assert.ok(Array.isArray(card.skills))
  assert.equal(card.skills.length, 2)
  assert.equal(card.skills[0].id, 'demo-ebook')
  assert.equal(card.legal.ai_disclosure, true)
  assert.ok(Array.isArray(card.additionalInterfaces))
  assert.ok(card.additionalInterfaces.some((i) => i.transport === 'JSONRPC' && /\/a2a$/.test(i.url)))
})

test('Agent Card 扩展段：目录索引声明（dsh-agent-directory/0.3）', () => {
  const withClaims = normalizeMerchant({
    ...JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')),
    dsh: {
      identity: { code: 'GB-Z185-TEST-001', issuer: '测试注册服务方' },
      attestations: [
        { type: 'utp_signed_profile', reference: 'https://example.invalid/proof.jws' },
        { type: 'apass', reference: 'apass://agent/123' },
      ],
      delivery: { receipt_endpoint: 'https://api.example.invalid/delivery/receipt?order={order_id}' },
    },
  })
  const card = buildAgentCard(withClaims)
  assert.ok(Array.isArray(card.extensions))
  const ext = card.extensions.find((e) => e.uri === DIRECTORY_EXTENSION_URI)
  assert.ok(ext)
  assert.equal(ext.version, '0.3')
  assert.equal(ext.dsh_identity_code, 'GB-Z185-TEST-001')
  assert.equal(ext.dsh_attestations.length, 2)
  assert.equal(ext.dsh_delivery_receipt_endpoint, 'https://api.example.invalid/delivery/receipt?order={order_id}')
  // snapshot_streak 是目录侧事实，商家侧必须留空，防止自报可信度
  assert.equal(ext.dsh_snapshot_streak, null)

  // 无声明时不伪造数据
  const plain = buildAgentCard(merchant)
  const plainExt = plain.extensions.find((e) => e.uri === DIRECTORY_EXTENSION_URI)
  assert.equal(plainExt.dsh_identity_code, null)
  assert.equal(plainExt.dsh_attestations.length, 0)
  assert.equal(plainExt.dsh_delivery_receipt_endpoint, null)
})

test('UTP Profile：规范字段、六维 Mode 与传输配置', () => {
  const p = buildUtpProfile(merchant)
  assert.equal(p.$schema, 'https://ut-protocol.com/schemas/discovery/profile.json')
  assert.equal(p.utp.version, '2026-07-01')

  const dims = ['pricing_mode', 'decision_path', 'payment_structure', 'fulfillment_structure', 'relationship_mode', 'compliance_level']
  for (const d of dims) {
    assert.ok(Array.isArray(p.utp.supported_mode_range[d]), `缺少维度 ${d}`)
    assert.ok(p.utp.supported_mode_range[d].length > 0)
    assert.match(p.utp.supported_mode_range[d][0], /^L[0-3]$/)
  }

  const transports = p.utp.services.map((s) => s.transport)
  // 默认声明真实可达的 REST 面（内部 API + /utp 投影）+ A2A JSON-RPC；MCP 需显式开启 dsh.mcp.enabled 才对外声明
  assert.deepEqual(transports, ['rest', 'rest', 'a2a'])
  assert.match(p.utp.services[0].endpoint, /\/dsh-agent-business-api$/)
  assert.match(p.utp.services[1].endpoint, /\/utp$/)
  assert.match(p.utp.services[2].endpoint, /\/a2a$/)

  const withMcp = normalizeMerchant({
    ...JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')),
    dsh: { ...JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')).dsh, mcp: { enabled: true } },
  })
  const pm = buildUtpProfile(withMcp)
  assert.deepEqual(pm.utp.services.map((s) => s.transport), ['rest', 'rest', 'a2a', 'mcp'])
  assert.match(pm.utp.services[3].endpoint, /\/mcp$/)

  for (const k of ['source', 'negotiate', 'purchase', 'pay', 'fulfill', 'resolve']) {
    assert.ok(p.utp.primitives[`utp.${k}`], `缺少 ${k}`)
    assert.equal(p.utp.primitives[`utp.${k}`][0].version, '2026-07-01')
    assert.ok(Array.isArray(p.utp.primitives[`utp.${k}`][0].extensions))
  }
  assert.equal(p.utp.primitives['utp.pay'][0].authorization.scope, 'pay:initiate')
  assert.equal(p.utp.primitives['utp.pay'][0].authorization.required, true)
  assert.equal(p.utp.primitives['utp.pay'][0].actions.initiate.mandate, 'payment')
  assert.equal(p.utp.primitives['utp.purchase'][0].actions.complete.mandate, 'checkout')
  assert.equal(p.utp.roles.seller.primitives.length, 6)
  assert.equal(p.signing_keys, undefined)

  // 配置 utp.mandate_keys 后条件输出 signing_keys 与 mandates
  const withKeys = normalizeMerchant({
    ...JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')),
    utp: {
      enabled: true,
      mandate_keys: {
        kid: 'mch-key-1',
        merchant_public_key_ref: 'env://UTP_MERCHANT_PUB',
        user_public_key_ref: 'env://UTP_USER_PUB',
      },
    },
  })
  const pk = buildUtpProfile(withKeys)
  assert.ok(Array.isArray(pk.utp.signing_keys))
  assert.equal(pk.utp.signing_keys[0].kid, 'mch-key-1')
  assert.ok(pk.utp.mandates)
})

test('UTP 运行时视图：六原语全部映射到工具', () => {
  const m = buildUtpRuntime(merchant)
  for (const p of ['source', 'negotiate', 'purchase', 'pay', 'fulfill', 'resolve']) {
    assert.ok(m.primitives[p].enabled)
    assert.ok(m.primitives[p].tools.length > 0, `${p} 无工具映射`)
  }
  assert.equal(m.protocol_version, '2026-07-01')
  assert.equal(UTP_ACTION_MAP.create_checkout, 'utp.pay.initiate')
  assert.equal(UTP_ACTION_MAP.search_catalog, 'utp.source.search')
})

test('UTP 工具映射与账本工具面一致', () => {
  const all = Object.values(UTP_TOOL_MAP).flat()
  assert.ok(all.includes('verify_payment_event'))
  assert.ok(all.includes('issue_refund'))
})

test('端点清单：well-known 与回调路径', () => {
  const inv = buildEndpointInventory(merchant)
  const paths = inv.endpoints.map(e => e.path)
  assert.ok(paths.includes('/.well-known/agent-card.json'))
  assert.ok(paths.includes('/.well-known/utp'))
  assert.ok(paths.includes('/.well-known/utp-manifest.json'))
  assert.ok(paths.includes('/webhook/payments'))
  assert.ok(paths.includes('/utp'))
  assert.ok(paths.includes('/mcp'))
  assert.ok(paths.includes('/healthz'))
})

test('桥接提示：事件形状与签名头', () => {
  const hint = buildBridgeHint(merchant)
  assert.ok(hint.verify_payment_event.payload.event_id)
  assert.ok(hint.verify_payment_event.signature_header.includes('x-dsh-signature'))
})

test('Agent Card：目录扩展给出实时商品入口，买家 Agent 不用猜路径', () => {
  const m = normalizeMerchant(JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8')))
  const card = buildAgentCard(m)
  const ext = card.extensions.find((e) => e.uri.includes('directory-extension'))
  assert.ok(ext)
  assert.match(ext.dsh_catalog_url, /\/dsh-agent-business-api\/cards\/catalog\.json$/)
  assert.match(ext.dsh_storefront_url, /\/dsh-agent-business-api\/storefront$/)
})
