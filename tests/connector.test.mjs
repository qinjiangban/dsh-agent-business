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
  unlistFromMarket,
  syncToMarket,
  marketStatus,
  readMarketState,
  identityHeadersOf,
  DIRECTORY_ENDPOINTS,
} from '../extensions/agentbus-connector/index.mjs'
import * as facade from '../lib/market.js'

const here = dirname(fileURLToPath(import.meta.url))
const MARKET = 'https://market.example.com'

const merchant = {
  merchant: { id: 'demo-merchant' },
  dsh: { identity: { code: '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT' } },
  market: { url: MARKET },
}

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-connector-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const jsonResponse = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

test('connector：独立模块导出完整，lib/market.js 门面兼容', () => {
  assert.equal(DIRECTORY_ENDPOINTS.register, '/api/register')
  for (const k of ['marketConfig', 'listOnMarket', 'unlistFromMarket', 'syncToMarket', 'marketStatus', 'maybeAutoList']) {
    assert.equal(typeof facade[k], 'function', `门面缺少 ${k}`)
  }
  assert.equal(facade.listOnMarket, listOnMarket)
  assert.equal(identityHeadersOf(merchant)['x-agent-id'], '1.2.156.3088.1.1.34C2.478BDF.3GF546.0PQT')
  assert.equal(identityHeadersOf(merchant)['x-agentbus-id'], 'demo-merchant')
  assert.equal(marketConfig({ market: {} }), null)
})

test('connector：出站带身份头；上架/同步/下架闭环', async () => {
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
    assert.deepEqual(JSON.parse(calls[0].init.body), { storefront_url: 'https://shop.example.com', categories: ['服务'], contact: 'hi@example.com' })
    assert.equal(readMarketState(dir).manage_token, 'tok-c1')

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
