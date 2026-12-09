import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeMerchant } from '../lib/schema.js'
import { buildAgentCard, buildUtpManifest, buildEndpointInventory, buildBridgeHint, UTP_TOOL_MAP } from '../lib/a2a.js'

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
})

test('UTP 清单：六原语全部映射到工具', () => {
  const m = buildUtpManifest(merchant)
  for (const p of ['source', 'negotiate', 'purchase', 'pay', 'fulfill', 'resolve']) {
    assert.ok(m.primitives[p].enabled)
    assert.ok(m.primitives[p].tools.length > 0, `${p} 无工具映射`)
  }
  assert.equal(m.role, 'merchant')
  assert.equal(m.protocol_version, '1.0')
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
  assert.ok(paths.includes('/.well-known/utp-manifest.json'))
  assert.ok(paths.includes('/webhook/payments'))
  assert.ok(paths.includes('/healthz'))
})

test('桥接提示：事件形状与签名头', () => {
  const hint = buildBridgeHint(merchant)
  assert.ok(hint.verify_payment_event.payload.event_id)
  assert.ok(hint.verify_payment_event.signature_header.includes('x-dsh-signature'))
})
