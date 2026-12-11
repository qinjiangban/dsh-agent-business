/**
 * 智能体市场客户端测试：
 * - marketConfig：market 块解析、环境变量与 public_base_url 兜底；
 * - listOnMarket / unlistFromMarket / syncToMarket：请求形状 + 本地状态文件生命周期；
 * - maybeAutoList：auto_list 开关、缺 storefront_url 跳过、已上架跳过；
 * - schema：market 块校验（非法 URL / 非布尔 auto_list）。
 * 全部通过 mock 全局 fetch 完成，不发真实网络请求。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  marketConfig,
  listOnMarket,
  unlistFromMarket,
  syncToMarket,
  marketStatus,
  maybeAutoList,
  readMarketState,
} from '../lib/market.js'
import { validateMerchant } from '../lib/schema.js'

const MARKET = 'https://market.example.com'

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-am-market-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** 替换全局 fetch；返回记录到的请求。 */
function mockFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const entry = { url: String(url), init }
    calls.push(entry)
    return handler(entry)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
})

test('marketConfig：market 块解析与兜底', () => {
  const cfg = marketConfig({
    market: { url: 'https://market.example.com/', auto_list: true },
    dsh: { agent: { public_base_url: 'https://shop.example.com/' } },
  })
  assert.equal(cfg.url, 'https://market.example.com')
  assert.equal(cfg.storefront_url, 'https://shop.example.com')
  assert.equal(cfg.auto_list, true)

  // 显式 storefront_url 优先于 public_base_url
  const cfg2 = marketConfig({
    market: { url: 'https://m.example.com', storefront_url: 'https://explicit.example.com' },
    dsh: { agent: { public_base_url: 'https://fallback.example.com' } },
  })
  assert.equal(cfg2.storefront_url, 'https://explicit.example.com')

  // 环境变量兜底
  const cfg3 = marketConfig({ market: { url: 'https://m.example.com' } }, { DSH_STOREFRONT_URL: 'https://env.example.com/' })
  assert.equal(cfg3.storefront_url, 'https://env.example.com')

  // 未配置市场
  assert.equal(marketConfig({ market: {} }), null)
  assert.equal(marketConfig({}), null)
})

test('listOnMarket：请求形状正确且状态文件落盘', async () => {
  const { dir, cleanup } = tmp()
  const fetchMock = mockFetch(({ url, init }) => {
    assert.equal(url, `${MARKET}/api/register`)
    assert.equal(init.method, 'POST')
    const body = JSON.parse(init.body)
    assert.equal(body.storefront_url, 'https://shop.example.com')
    assert.deepEqual(body.categories, ['鞋服'])
    return jsonResponse(200, {
      ok: true,
      merchant_id: 'md_test123',
      manage_token: 'tok-abc',
      already_listed: false,
      cards_indexed: 3,
      last_synced_at: '2026-12-11T00:00:00.000Z',
    })
  })
  try {
    const result = await listOnMarket({
      marketUrl: MARKET,
      storefrontUrl: 'https://shop.example.com',
      categories: ['鞋服'],
      dataDir: dir,
    })
    assert.equal(result.ok, true)
    assert.equal(result.merchant_id, 'md_test123')
    const state = readMarketState(dir)
    assert.equal(state.listed, true)
    assert.equal(state.manage_token, 'tok-abc')
    assert.equal(state.market_url, MARKET)
    assert.equal(fetchMock.calls.length, 1)
  } finally {
    fetchMock.restore()
    cleanup()
  }
})

test('listOnMarket：市场返回错误时透传且不写状态', async () => {
  const { dir, cleanup } = tmp()
  const fetchMock = mockFetch(() =>
    jsonResponse(422, { ok: false, code: 'PULL_FAILED', message: '拉取店头失败' }),
  )
  try {
    await assert.rejects(
      listOnMarket({ marketUrl: MARKET, storefrontUrl: 'https://shop.example.com', dataDir: dir }),
      (err) => err.message === '拉取店头失败' && err.code === 'PULL_FAILED',
    )
    assert.equal(readMarketState(dir), null)
  } finally {
    fetchMock.restore()
    cleanup()
  }
})

test('unlistFromMarket：凭证校验、成功后清除状态', async () => {
  const { dir, cleanup } = tmp()
  const fetchMock = mockFetch(({ url, init }) => {
    if (url === `${MARKET}/api/register`) {
      return jsonResponse(200, { ok: true, merchant_id: 'md_x', manage_token: 'tok-x' })
    }
    assert.equal(url, `${MARKET}/api/unregister`)
    const body = JSON.parse(init.body)
    assert.deepEqual(body, { merchant_id: 'md_x', manage_token: 'tok-x' })
    return jsonResponse(200, { ok: true, removed: true, merchant_id: 'md_x' })
  })
  try {
    await listOnMarket({ marketUrl: MARKET, storefrontUrl: 'https://s.example.com', dataDir: dir })
    const result = await unlistFromMarket({ marketUrl: MARKET, dataDir: dir })
    assert.equal(result.ok, true)
    assert.equal(readMarketState(dir), null)
    assert.equal(marketStatus(dir).listed, false)
  } finally {
    fetchMock.restore()
    cleanup()
  }
})

test('unlistFromMarket：未上架时不发请求', async () => {
  const { dir, cleanup } = tmp()
  const fetchMock = mockFetch(() => jsonResponse(200, {}))
  try {
    const result = await unlistFromMarket({ marketUrl: MARKET, dataDir: dir })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'NOT_LISTED')
    assert.equal(fetchMock.calls.length, 0)
  } finally {
    fetchMock.restore()
    cleanup()
  }
})

test('syncToMarket：携带 merchant_id 且更新本地同步时间', async () => {
  const { dir, cleanup } = tmp()
  const fetchMock = mockFetch(({ url }) => {
    if (url === `${MARKET}/api/register`) {
      return jsonResponse(200, { ok: true, merchant_id: 'md_sync', manage_token: 'tok-s' })
    }
    assert.equal(url, `${MARKET}/api/sync?merchant_id=md_sync`)
    return jsonResponse(200, { ok: true, merchant_id: 'md_sync', cards_indexed: 5 })
  })
  try {
    await listOnMarket({ marketUrl: MARKET, storefrontUrl: 'https://s.example.com', dataDir: dir })
    const result = await syncToMarket({ marketUrl: MARKET, dataDir: dir })
    assert.equal(result.ok, true)
    assert.ok(readMarketState(dir).last_synced_at)
  } finally {
    fetchMock.restore()
    cleanup()
  }
})

test('maybeAutoList：开关与前置条件', async () => {
  // auto_list=false：不动作
  {
    const { dir, cleanup } = tmp()
    const fetchMock = mockFetch(() => jsonResponse(200, {}))
    try {
      const rt = { merchant: { market: { url: MARKET, auto_list: false }, dsh: { agent: { public_base_url: 'https://s.example.com' } } }, config: { dataDir: dir } }
      const result = await maybeAutoList(rt)
      assert.equal(result, null)
      assert.equal(fetchMock.calls.length, 0)
    } finally {
      fetchMock.restore()
      cleanup()
    }
  }

  // auto_list=true 但缺 storefront_url：跳过并告警
  {
    const { dir, cleanup } = tmp()
    const warnings = []
    const fetchMock = mockFetch(() => jsonResponse(200, {}))
    try {
      const rt = { merchant: { market: { url: MARKET, auto_list: true } }, config: { dataDir: dir } }
      const result = await maybeAutoList(rt, { warn: (m) => warnings.push(m) })
      assert.equal(result, null)
      assert.equal(warnings.length, 1)
      assert.equal(fetchMock.calls.length, 0)
    } finally {
      fetchMock.restore()
      cleanup()
    }
  }

  // 全配：自动注册一次，且重复启动不重复注册
  {
    const { dir, cleanup } = tmp()
    const fetchMock = mockFetch(() =>
      jsonResponse(200, { ok: true, merchant_id: 'md_auto', manage_token: 'tok-a', last_synced_at: '2026-12-11T00:00:00.000Z' }),
    )
    try {
      const rt = {
        merchant: { market: { url: MARKET, auto_list: true, storefront_url: 'https://s.example.com' } },
        config: { dataDir: dir },
      }
      const first = await maybeAutoList(rt)
      assert.equal(first.ok, true)
      assert.equal(readMarketState(dir).merchant_id, 'md_auto')
      const second = await maybeAutoList(rt)
      assert.equal(second, null)
      assert.equal(fetchMock.calls.length, 1)
    } finally {
      fetchMock.restore()
      cleanup()
    }
  }
})

test('validateMerchant：market 块校验', () => {
  const base = {
    merchant: { id: 'm1', name: '店', currency: 'CNY', timezone: 'Asia/Shanghai' },
    catalog: [{ item_id: 'a', name: '商品', price: { amount: '1.00', currency: 'CNY' } }],
    capabilities: { tier: 'guided_sales' },
  }
  assert.equal(validateMerchant({ ...base, market: { url: MARKET, auto_list: true } }).ok, true)
  assert.equal(validateMerchant({ ...base, market: { url: MARKET, storefront_url: 'https://s.example.com', categories: ['a'] } }).ok, true)

  // 非法 URL / 类型
  assert.equal(validateMerchant({ ...base, market: { url: 'ftp://x' } }).ok, false)
  assert.equal(validateMerchant({ ...base, market: { url: 'not-a-url' } }).ok, false)
  assert.equal(validateMerchant({ ...base, market: { auto_list: 'yes' } }).ok, false)
  assert.equal(validateMerchant({ ...base, market: { storefront_url: 'localhost:3000' } }).ok, false)
  assert.equal(validateMerchant({ ...base, market: [] }).ok, false)

  // 无 market 块仍合法（可选功能）
  assert.equal(validateMerchant(base).ok, true)
})
