/**
 * CLI：由 merchant.json 生成对外发布产物（dist/）：
 * - agent-card.json（A2A Agent Card，发布到 /.well-known/agent-card.json）
 * - utp-manifest.json / utp-profile.json（UTP 清单，发布到 /.well-known/utp）
 * - agent-description.json（GB/Z 185.4 智能体描述投影，发布到 /.well-known/agent-description.json）
 * - acs.json（AIP/ACPs 能力描述投影，发布到 /.well-known/acs.json）
 * - tools.json（GB/Z 185.7 工具清单：名称 / 功能 / 输入 schema / 权限边界）
 * - endpoints.json（部署端点清单与桥接器接入提示）
 * - report.txt（校验报告）
 *
 * 用法：node scripts/compile-runtime.mjs <merchant.json> [outDir]  默认 outDir=dist/
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateMerchant, normalizeMerchant } from '../lib/schema.js'
import { buildAgentCard, buildUtpProfile, buildUtpRuntime, buildEndpointInventory, buildBridgeHint } from '../lib/a2a.js'
import { buildToolManifest, buildAcs, GBZ185_REFERENCES } from '../lib/gbz185.js'
import { buildActProfile } from '../lib/act.js'
import { trackAgentDescription } from '../lib/description-history.js'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const pkg = require('../package.json')

const file = process.argv[2]
const outDir = process.argv[3] ?? 'dist'
if (!file) {
  console.error('用法：node scripts/compile-runtime.mjs <merchant.json> [outDir]')
  process.exit(2)
}

const raw = JSON.parse(readFileSync(file, 'utf8'))
const report = validateMerchant(raw)
const merchant = normalizeMerchant(raw)

mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, 'agent-card.json'), JSON.stringify(buildAgentCard(merchant), null, 2))
writeFileSync(join(outDir, 'utp-profile.json'), JSON.stringify(buildUtpProfile(merchant), null, 2))
writeFileSync(join(outDir, 'utp-manifest.json'), JSON.stringify(buildUtpProfile(merchant), null, 2))
writeFileSync(join(outDir, 'utp-runtime.json'), JSON.stringify(buildUtpRuntime(merchant), null, 2))
writeFileSync(
  join(outDir, 'agent-description.json'),
  JSON.stringify(trackAgentDescription(merchant, { dataDir: null }), null, 2),
)
writeFileSync(join(outDir, 'acs.json'), JSON.stringify(buildAcs(merchant, { pluginVersion: pkg.version }), null, 2))
writeFileSync(join(outDir, 'act-profile.json'), JSON.stringify(buildActProfile(merchant, { pluginVersion: pkg.version }), null, 2))
writeFileSync(join(outDir, 'tools.json'), JSON.stringify(buildToolManifest(merchant), null, 2))
writeFileSync(join(outDir, 'endpoints.json'), JSON.stringify({ ...buildEndpointInventory(merchant), bridge: buildBridgeHint(merchant) }, null, 2))
writeFileSync(join(outDir, 'report.txt'), [
  `merchant: ${merchant.merchant?.name} (${merchant.merchant?.id})`,
  `tier: ${merchant.capabilities?.tier}`,
  `tools: ${buildToolManifest(merchant).count}`,
  `national_agent_id: ${merchant.dsh?.identity?.code ?? '(未配置)'}`,
  `gbz185: ${GBZ185_REFERENCES.description}; ${GBZ185_REFERENCES.tool_invocation}`,
  `errors: ${report.errors.length}`,
  ...report.errors.map(e => `  - [${e.path}] ${e.message}`),
  `warnings: ${report.warnings.length}`,
  ...report.warnings.map(w => `  - [${w.path}] ${w.message}`),
].join('\n'))

console.log(`✓ 已生成 ${outDir}/agent-card.json、utp-profile.json、utp-runtime.json、agent-description.json、acs.json、act-profile.json、tools.json、endpoints.json、report.txt`)
if (report.errors.length > 0) {
  console.warn(`⚠ 校验有 ${report.errors.length} 个错误，产物仅供参考`)
  process.exit(1)
}
process.exit(0)
