/**
 * 市场联调演示：用插件真实的 lib/market.js 对上市场（默认本地 3000）与
 * 店头（默认 mock 店头 3999），走一遍 上架→状态→同步→下架→重新上架。
 *
 * 用法（插件仓库根目录）：
 *   node scripts/demo-market.mjs
 *   或指定地址：
 *   $env:DSH_MARKET_URL="https://your-market.example.com"; $env:DSH_STOREFRONT_URL="https://shop.example.com"; node scripts/demo-market.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  listOnMarket,
  unlistFromMarket,
  syncToMarket,
  marketStatus,
  readMarketState,
} from '../lib/market.js'

const marketUrl = (process.env.DSH_MARKET_URL ?? 'http://localhost:3000').replace(/\/+$/, '')
const storefrontUrl = (process.env.DSH_STOREFRONT_URL ?? 'http://localhost:3999').replace(/\/+$/, '')
const dataDir = mkdtempSync(join(tmpdir(), 'dsh-am-demo-'))
const cleanup = () => rmSync(dataDir, { recursive: true, force: true })

const step = (name) => console.log(`\n── ${name}`)
const show = (x) => console.log(JSON.stringify(x, null, 2))

try {
  step(`1. 上架店头 ${storefrontUrl} → 市场 ${marketUrl}`)
  const listed = await listOnMarket({
    marketUrl,
    storefrontUrl,
    categories: ['鞋服', '演示'],
    dataDir,
  })
  show({ ok: listed.ok, already_listed: listed.already_listed, merchant_id: listed.merchant_id, cards_indexed: listed.cards_indexed })
  console.log('manage_token 已写入本地状态文件（不打印）')

  step('2. 本地状态')
  show(marketStatus(dataDir))

  step('3. 主动同步（改商品后立即刷新市场快照）')
  const synced = await syncToMarket({ marketUrl, dataDir })
  show({ ok: synced.ok, merchant_id: synced.merchant_id, note: synced.message ?? synced.note })

  step('4. 买家检索验证（GET /api/search?q=跑鞋）')
  const res = await fetch(`${marketUrl}/api/search?q=${encodeURIComponent('跑鞋')}`)
  const search = await res.json()
  show({
    ok: search.ok,
    count: search.count,
    hits: search.hits?.map((h) => ({ merchant: h.merchant.name, cards: h.cards.map((c) => c.product.name) })),
  })

  step('5. 下架（凭本地 manage_token）')
  const unlisted = await unlistFromMarket({ marketUrl, dataDir })
  show({ ok: unlisted.ok, removed: unlisted.removed, merchant_id: unlisted.merchant_id })
  console.log('下架后本地状态已清除：', JSON.stringify(marketStatus(dataDir)))

  step('6. 重新上架恢复演示数据')
  const relisted = await listOnMarket({ marketUrl, storefrontUrl, categories: ['鞋服', '演示'], dataDir })
  show({ ok: relisted.ok, merchant_id: relisted.merchant_id, cards_indexed: relisted.cards_indexed })

  console.log('\n✅ 联调闭环通过：上架 → 状态 → 同步 → 买家检索 → 下架 → 重新上架')
  console.log(`（本脚本状态目录：${dataDir}，演示结束后已删除；市场索引中仍保留 ${storefrontUrl} 的演示店）`)
  console.log('state 文件内容（管理凭证，仅演示）：')
  show(readMarketState(dataDir))
} catch (err) {
  console.error('❌ 联调失败：', err.message)
  console.error('   请确认市场（DSH_MARKET_URL）与店头（DSH_STOREFRONT_URL）均可访问。')
  process.exitCode = 1
} finally {
  cleanup()
}
