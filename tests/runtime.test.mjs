import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createRuntime } from '../lib/runtime.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = JSON.parse(readFileSync(join(here, 'fixtures', 'merchant.dryrun.json'), 'utf8'))

// 测试不继承外部商家档案路径：本地开发常设 DSH_MERCHANT_FILE，
// 会把「无档案进引导模式」的用例带成 live。
delete process.env.DSH_MERCHANT_FILE

test('运行时：无档案进入引导模式并可建档', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-am-'))
  const savedEnv = process.env.DSH_WEBHOOK_SECRET
  delete process.env.DSH_WEBHOOK_SECRET
  try {
    const r1 = createRuntime({ baseDir, config: {} })
    assert.equal(r1.mode, 'bootstrap')
    assert.equal(r1.loadError.code, 'NOT_FOUND')

    // 先演练（不落盘）
    const dry = r1.bootstrapMerchant({ merchant: fixture, save: false })
    assert.ok(dry.ok && dry.dry === true)
    assert.equal(existsSync(join(baseDir, 'merchant.json')), false)

    // 落盘
    const saved = r1.bootstrapMerchant({ merchant: fixture, save: true })
    assert.ok(saved.ok && saved.written === true)
    assert.equal(existsSync(join(baseDir, 'merchant.json')), true)

    // 重建运行时 → 营业模式
    const r2 = createRuntime({ baseDir, config: {} })
    assert.equal(r2.mode, 'live')
    assert.ok(r2.ledger)
    assert.equal(r2.merchant.merchant.id, 'dryrun-demo')

    // 密钥稳定：两次运行同一数据目录密钥一致
    const r3 = createRuntime({ baseDir, config: {} })
    assert.equal(r3.secret, r2.secret)
  } finally {
    if (savedEnv !== undefined) process.env.DSH_WEBHOOK_SECRET = savedEnv
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('运行时：损坏的 merchant.json 进入引导模式并报告错误', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-am-'))
  try {
    const bad = join(baseDir, 'merchant.json')
    writeFileSync(bad, '{ not json', 'utf8')
    const r = createRuntime({ baseDir, config: {} })
    assert.equal(r.mode, 'bootstrap')
    assert.equal(r.loadError.code, 'PARSE_ERROR')
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('运行时：环境变量优先', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-am-'))
  try {
    process.env.DSH_WEBHOOK_SECRET = 'env-secret'
    const r = createRuntime({ baseDir, config: {} })
    assert.equal(r.secret, 'env-secret')
    assert.equal(r.secretSource, 'env:DSH_WEBHOOK_SECRET')
  } finally {
    delete process.env.DSH_WEBHOOK_SECRET
    rmSync(baseDir, { recursive: true, force: true })
  }
})
