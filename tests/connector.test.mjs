import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  marketConfig,
  listOnMarket,
  verifyListing,
  unlistFromMarket,
  syncToMarket,
  marketStatus,
  readMarketState,
  identityHeadersOf,
  agentEndpointOf,
  protocolsOf,
  gbz185PartsOf,
  DIRECTORY_ENDPOINTS,
} from '../extensions/agentbus-connector/index.mjs'
import * as facade from '../lib/market.js'

const here = dirname(fileURLToPath(import.meta.url))
const MARKET = 'https://market.example.com'

const merchant = {
  merchant: { id: 'demo-merchant', name: '演示店', intro: '演示用' },
  dsh: {
    identity: { code: '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT', issuer: '演示注册方' },
    agent: { public_base_url: 'https://shop.example.com' },
  },
  utp: { enabled: true },
  payments: { rails: [{ kind: 'alipay_aipay', status: 'connected' }] },
  market: { url: MARKET },
}

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-connector-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const jsonResponse = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

test('connector：独立模块导出完整，lib/market.js 门面兼容', () => {
  assert.equal(DIRECTORY_ENDPOINTS.register, '/api/register')
  assert.equal(DIRECTORY_ENDPOINTS.verify, '/api/register/verify')
  for (const k of ['marketConfig', 'listOnMarket', 'verifyListing', 'unlistFromMarket', 'syncToMarket', 'marketStatus', 'maybeAutoList']) {
    assert.equal(typeof facade[k], 'function', `门面缺少 ${k}`)
  }
  assert.equal(facade.listOnMarket, listOnMarket)
  assert.equal(identityHeadersOf(merchant)['x-agent-id'], '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT')
  assert.equal(identityHeadersOf(merchant)['x-agentbus-id'], 'demo-merchant')
  assert.equal(marketConfig({ market: {} }), null)
})

test('connector：声明的协议与国标部分按实际实现给，不虚报', () => {
  const p = protocolsOf(merchant)
  assert.ok(p.includes('dsh'))
  assert.ok(p.includes('a2a'))
  assert.ok(p.includes('utp'))
  assert.ok(p.includes('gbz185'))
  assert.ok(p.includes('ai_pay'))
  // 没有开启 MCP 端点就不声明 mcp
  assert.equal(p.includes('mcp'), false)
  // 185.6（智能体交互）未实现 AIP 交互协议，不声明
  const parts = gbz185PartsOf(merchant)
  assert.ok(parts.includes('4'))
  assert.ok(parts.includes('7'))
  assert.equal(parts.includes('6'), false)
  assert.equal(agentEndpointOf(merchant, null), 'https://shop.example.com/.well-known/agent-description.json')
})

test('connector 0.5：注册带 agent_endpoint_url 与 protocols，返回验证挑战；验证后公开上架', async () => {
  const { dir, cleanup } = tmp()
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    if (String(url).endsWith('/api/register')) {
      return jsonResponse(201, {
        ok: true,
        merchant_id: 'md_05',
        review_status: 'pending_verification',
        verification: {
          token: 'vtok',
          dns_name: '_agentbus-verification.example.com',
          dns_value: 'agentbus-verification=vtok',
          agent_file_url: 'https://shop.example.com/.well-known/agentbus-verification.txt',
          agent_file_contents: 'vtok',
          expires_at: '2026-12-24T00:00:00.000Z',
        },
      })
    }
    if (String(url).endsWith('/api/register/verify')) return jsonResponse(200, { ok: true, merchant_id: 'md_05', review_status: 'approved' })
    if (String(url).includes('/api/sync')) return jsonResponse(200, { ok: true, merchant_id: 'md_05' })
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' })
  }
  try {
    const listed = await listOnMarket({
      marketUrl: MARKET,
      storefrontUrl: 'https://shop.example.com',
      categories: ['服务'],
      contact: 'hi@example.com',
      dataDir: dir,
      merchant,
    })
    assert.equal(listed.ok, true)
    assert.equal(listed.review_status, 'pending_verification')

    const body = JSON.parse(calls[0].init.body)
    assert.equal(body.agent_endpoint_url, 'https://shop.example.com/.well-known/agent-description.json')
    assert.ok(Array.isArray(body.protocols) && body.protocols.includes('dsh'))
    assert.equal(body.storefront_url, 'https://shop.example.com')
    assert.equal(body.categories[0], '服务')
    assert.equal(body.identity_code, '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT')
    assert.equal(calls[0].init.headers['x-agent-id'], '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT')

    let state = readMarketState(dir)
    assert.equal(state.submitted, true)
    assert.equal(state.listed, false)
    assert.equal(state.verification.token, 'vtok')
    assert.equal(marketStatus(dir).pending_verification, true)

    // 未完成验证前不能同步
    const early = await syncToMarket({ marketUrl: MARKET, dataDir: dir, merchant })
    assert.equal(early.ok, false)
    assert.equal(early.code, 'PENDING_VERIFICATION')

    // 商家完成 DNS + 站点文件后验证
    const verified = await verifyListing({ marketUrl: MARKET, merchantId: 'md_05', token: 'vtok', dataDir: dir })
    assert.equal(verified.ok, true)
    state = readMarketState(dir)
    assert.equal(state.listed, true)
    assert.equal(state.verification, null)
    assert.equal(marketStatus(dir).listed, true)

    // 0.5 目录没有自助下架凭证：如实给指引，不假装成功
    const un = await unlistFromMarket({ marketUrl: MARKET, dataDir: dir, merchant })
    assert.equal(un.ok, false)
    assert.equal(un.code, 'DIRECTORY_REQUIRES_ACCOUNT')
    assert.ok(readMarketState(dir))
  } finally {
    globalThis.fetch = original
    cleanup()
  }
})

test('connector 0.3：老目录凭 manage_token 自助上架与下架', async () => {
  const { dir, cleanup } = tmp()
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    if (String(url).endsWith('/api/register')) {
      return jsonResponse(200, { ok: true, merchant_id: 'md_c1', manage_token: 'tok-c1', last_synced_at: '2026-12-18T00:00:00.000Z' })
    }
    if (String(url).includes('/api/sync')) return jsonResponse(200, { ok: true, merchant_id: 'md_c1' })
    if (String(url).endsWith('/api/unregister')) return jsonResponse(200, { ok: true, removed: true })
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' })
  }
  try {
    const listed = await listOnMarket({
      marketUrl: MARKET,
      storefrontUrl: 'https://shop.example.com',
      categories: ['服务'],
      contact: 'hi@example.com',
      dataDir: dir,
      merchant,
    })
    assert.equal(listed.ok, true)
    assert.equal(calls[0].init.headers['x-agent-id'], '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT')
    assert.equal(calls[0].init.headers['x-agentbus-id'], 'demo-merchant')
    assert.equal(readMarketState(dir).manage_token, 'tok-c1')
    assert.equal(readMarketState(dir).listed, true)

    await syncToMarket({ marketUrl: MARKET, dataDir: dir, merchant })
    assert.ok(calls[1].url.endsWith('/api/sync?merchant_id=md_c1'))

    const un = await unlistFromMarket({ marketUrl: MARKET, dataDir: dir, merchant })
    assert.equal(un.ok, true)
    assert.equal(readMarketState(dir), null)
    assert.equal(marketStatus(dir).listed, false)

    // CLI 可独立读取本地状态
    await listOnMarket({ marketUrl: MARKET, storefrontUrl: 'https://shop.example.com', dataDir: dir, merchant })
    const cli = join(here, '..', 'extensions', 'agentbus-connector', 'cli.mjs')
    const out = execFileSync(process.execPath, [cli, 'status', '--data-dir', dir, '--json'], { encoding: 'utf8' })
    const parsed = JSON.parse(out)
    assert.equal(parsed.listed, true)
    assert.equal(parsed.merchant_id, 'md_c1')
  } finally {
    globalThis.fetch = original
    cleanup()
  }
})

test('connector：缺公网地址时拒绝提交，不发空请求', async () => {
  const { dir, cleanup } = tmp()
  try {
    await assert.rejects(
      () => listOnMarket({ marketUrl: MARKET, storefrontUrl: '', dataDir: dir, merchant: { merchant: { id: 'x' } } }),
      /公网地址/,
    )
  } finally {
    cleanup()
  }
})
