#!/usr/bin/env node
/**
 * agentbus connector CLI：不启动 dsh 也能完成「上架 / 下架 / 同步 / 查看」。
 *
 * 用法：
 *   node extensions/agentbus-connector/cli.mjs list   --merchant merchant.json [--directory https://agentbus.top]
 *   node extensions/agentbus-connector/cli.mjs unlist --merchant merchant.json
 *   node extensions/agentbus-connector/cli.mjs sync   --merchant merchant.json
 *   node extensions/agentbus-connector/cli.mjs status --data-dir ./data
 *
 * 选项：--storefront <url>、--data-dir <dir>、--categories a,b、--json
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  listOnMarket,
  unlistFromMarket,
  syncToMarket,
  marketStatus,
  marketConfig,
} from './index.mjs'

function parseArgs(argv) {
  const cmd = argv[0]
  const flags = {}
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true
    } else {
      flags[key] = next
      i += 1
    }
  }
  return { cmd, flags }
}

const { cmd, flags } = parseArgs(process.argv.slice(2))
const print = (v) => {
  if (flags.json) console.log(JSON.stringify(v, null, 2))
  else if (typeof v === 'string') console.log(v)
  else console.log(JSON.stringify(v, null, 2))
}

async function main() {
  if (!cmd || flags.help) {
    print('用法：node extensions/agentbus-connector/cli.mjs <list|unlist|sync|status> --merchant <merchant.json> [--directory <url>] [--data-dir <dir>] [--json]')
    process.exit(cmd ? 0 : 2)
  }
  const merchantFile = flags.merchant ? resolve(String(flags.merchant)) : null
  if (!merchantFile && cmd !== 'status') {
    console.error('缺少 --merchant <merchant.json>')
    process.exit(2)
  }
  let merchant = null
  if (merchantFile) {
    try {
      merchant = JSON.parse(readFileSync(merchantFile, 'utf8'))
    } catch (err) {
      console.error(`读取商家档案失败：${err.message}`)
      process.exit(2)
    }
  }
  const dataDir = resolve(String(flags['data-dir'] ?? process.env.DSH_DATA_DIR ?? (merchantFile ? join(dirname(merchantFile), 'data') : './data')))
  const cfg = merchant ? marketConfig(merchant) : null
  const marketUrl = String(flags.directory ?? cfg?.url ?? '').replace(/\/+$/, '')

  try {
    if (cmd === 'status') {
      print(marketStatus(dataDir))
      return
    }
    if (!marketUrl) {
      console.error('缺少目录地址：请在 merchant.json 配置 market.url，或传 --directory <url>')
      process.exit(2)
    }
    if (cmd === 'list') {
      const storefrontUrl = String(flags.storefront ?? cfg?.storefront_url ?? '').replace(/\/+$/, '')
      if (!storefrontUrl) {
        console.error('缺少店头地址：请传 --storefront <url> 或在 merchant.json 配置 market.storefront_url / dsh.agent.public_base_url')
        process.exit(2)
      }
      const categories = flags.categories
        ? String(flags.categories).split(',').map((s) => s.trim()).filter(Boolean)
        : cfg?.categories ?? []
      const result = await listOnMarket({
        marketUrl,
        storefrontUrl,
        categories,
        contact: cfg?.contact,
        dataDir,
        merchant,
      })
      print({
        ok: true,
        action: 'list',
        directory: marketUrl,
        merchant_id: result.merchant_id,
        already_listed: result.already_listed ?? false,
        cards_indexed: result.cards_indexed ?? null,
        state_file: join(dataDir, 'market-state.json'),
      })
      return
    }
    if (cmd === 'unlist') {
      const result = await unlistFromMarket({ marketUrl, dataDir, merchant })
      print({ ok: result.ok !== false, action: 'unlist', directory: marketUrl, ...result })
      return
    }
    if (cmd === 'sync') {
      const result = await syncToMarket({ marketUrl, dataDir, merchant })
      print({ ok: result.ok !== false, action: 'sync', directory: marketUrl, ...result })
      return
    }
    console.error(`未知命令：${cmd}（支持 list / unlist / sync / status）`)
    process.exit(2)
  } catch (err) {
    console.error(`失败：${err.message}${err.code ? `（${err.code}）` : ''}`)
    process.exit(1)
  }
}

main()
