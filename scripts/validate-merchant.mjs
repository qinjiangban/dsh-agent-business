/**
 * CLI：校验 merchant.json。
 * 用法：node scripts/validate-merchant.mjs <merchant.json>
 * 退出码：0 通过（允许有 warnings）；1 存在 errors；2 用法错误。
 */
import { readFileSync } from 'node:fs'
import { validateMerchant } from '../lib/schema.js'

const file = process.argv[2]
if (!file) {
  console.error('用法：node scripts/validate-merchant.mjs <merchant.json>')
  process.exit(2)
}

let raw
try {
  raw = JSON.parse(readFileSync(file, 'utf8'))
} catch (err) {
  console.error(`✗ 无法解析 ${file}：${err.message}`)
  process.exit(1)
}

const report = validateMerchant(raw)
if (report.errors.length > 0) {
  console.error(`✗ ${file} 校验未通过（${report.errors.length} 个错误）`)
  for (const e of report.errors) console.error(`  - [${e.path}] ${e.message}`)
} else {
  console.log(`✓ ${file} 校验通过`)
}
if (report.warnings.length > 0) {
  console.log(`⚠ ${report.warnings.length} 条提醒`)
  for (const w of report.warnings) console.log(`  - [${w.path}] ${w.message}`)
}
process.exit(report.errors.length > 0 ? 1 : 0)
