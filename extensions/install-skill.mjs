/**
 * 把造店内核安装成本地技能（WorkBuddy / dsh 同一个格式）。
 *
 * 源：extensions/builder
 * 目标：~/.dsh/skills/agent-merchant-builder
 *       ~/.workbuddy/skills/agent-merchant-builder
 *
 * 用法：
 *   node extensions/install-skill.mjs                # 两个都装
 *   node extensions/install-skill.mjs --target dsh
 *   node extensions/install-skill.mjs --target workbuddy --force
 */
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = join(here, 'builder')
const NAME = 'agent-merchant-builder'
const SKIP = new Set(['__pycache__', 'node_modules', '.DS_Store', '.git'])
const isSkipped = (p) => SKIP.has(p.split(/[\\/]/).pop()) || p.endsWith('.pyc')

const args = process.argv.slice(2)
const targetIdx = args.indexOf('--target')
const target = targetIdx >= 0 ? args[targetIdx + 1] : 'both'
const force = args.includes('--force')

const targets = {
  dsh: join(homedir(), '.dsh', 'skills'),
  workbuddy: join(homedir(), '.workbuddy', 'skills'),
}

const picked = target === 'both' ? ['dsh', 'workbuddy'] : [target]
for (const t of picked) {
  if (!targets[t]) {
    console.error(`未知目标：${t}（可选 dsh / workbuddy / both）`)
    process.exit(1)
  }
}

function countFiles(dir) {
  let n = 0
  for (const name of readdirSync(dir)) {
    if (isSkipped(name)) continue
    const full = join(dir, name)
    n += statSync(full).isDirectory() ? countFiles(full) : 1
  }
  return n
}

for (const t of picked) {
  const base = targets[t]
  if (!existsSync(base)) {
    console.log(`跳过 ${t}：${base} 不存在（该工具可能未安装）`)
    continue
  }
  const dest = join(base, NAME)
  if (existsSync(dest)) {
    const backup = `${dest}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
    renameSync(dest, backup)
    console.log(`${t}：已备份旧版本 → ${backup}`)
  }
  mkdirSync(dest, { recursive: true })
  cpSync(source, dest, { recursive: true, filter: (src) => !isSkipped(src) })
  const n = countFiles(dest)
  if (!existsSync(join(dest, 'SKILL.md'))) {
    console.error(`${t}：安装失败，缺少 SKILL.md`)
    rmSync(dest, { recursive: true, force: true })
    process.exit(1)
  }
  console.log(`${t}：已安装 ${n} 个文件 → ${dest}`)
}

console.log(`\n完成。${force ? '' : '如需覆盖正在使用的版本，可加 --force（默认覆盖前会备份）。'}`)
