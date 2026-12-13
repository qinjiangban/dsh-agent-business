/**
 * 环境隔离：dev / prod 判定与默认路径。
 * 关键约束：商家默认生产环境；开发环境必须显式开启，且两条路径互不相通。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { resolveEnv, resolvePaths, ENV_MODES, DEV_MERCHANT_FILE, DEV_DATA_DIR, PROD_MERCHANT_FILE, PROD_DATA_DIR } from '../lib/env.js'

const base = 'C:/shop'

test('环境：默认生产，使用 merchant.json / .merchant-data', () => {
  const env = resolveEnv({ config: {}, env: {} })
  assert.equal(env.mode, 'prod')
  assert.equal(env.isDev, false)
  assert.equal(env.source, 'default')
  const p = resolvePaths({}, base, env, {})
  assert.equal(p.merchantFile, join(base, PROD_MERCHANT_FILE))
  assert.equal(p.dataDir, join(base, PROD_DATA_DIR))
})

test('环境：config.env=dev 使用独立 dev 路径', () => {
  const env = resolveEnv({ config: { env: 'dev' }, env: {} })
  assert.equal(env.mode, 'dev')
  assert.equal(env.isDev, true)
  assert.equal(env.source, 'config')
  const p = resolvePaths({ env: 'dev' }, base, env, {})
  assert.equal(p.merchantFile, join(base, DEV_MERCHANT_FILE))
  assert.equal(p.dataDir, join(base, DEV_DATA_DIR))
})

test('环境：DSH_AGENT_BUSINESS_ENV 开启 dev，config 优先于环境变量', () => {
  const fromVar = resolveEnv({ config: {}, env: { DSH_AGENT_BUSINESS_ENV: 'dev' } })
  assert.equal(fromVar.mode, 'dev')
  assert.equal(fromVar.source, 'env')
  const configWins = resolveEnv({ config: { env: 'prod' }, env: { DSH_AGENT_BUSINESS_ENV: 'dev' } })
  assert.equal(configWins.mode, 'prod')
  assert.equal(configWins.source, 'config')
})

test('环境：非法值回落生产并告警，避免误把线上跑成开发环境', () => {
  const env = resolveEnv({ config: { env: 'development' }, env: {} })
  assert.equal(env.mode, 'prod')
  assert.equal(env.warnings.length, 1)
  assert.match(env.warnings[0], /development/)
})

test('环境：显式 merchantFile/dataDir 与平台环境变量优先于 dev/prod 默认值', () => {
  const env = resolveEnv({ config: { env: 'dev' }, env: {} })
  const explicit = resolvePaths({ merchantFile: 'C:/custom/m.json', dataDir: 'C:/custom/data' }, base, env, {})
  assert.equal(explicit.merchantFile, 'C:/custom/m.json')
  assert.equal(explicit.dataDir, 'C:/custom/data')
  const fromPlatform = resolvePaths({}, base, env, { DSH_MERCHANT_FILE: 'C:/env/m.json', DSH_MERCHANT_DATA_DIR: 'C:/env/data' })
  assert.equal(fromPlatform.merchantFile, 'C:/env/m.json')
  assert.equal(fromPlatform.dataDir, 'C:/env/data')
})

test('环境：合法模式与导出常量稳定', () => {
  assert.deepEqual(ENV_MODES, ['dev', 'prod'])
  assert.equal(DEV_MERCHANT_FILE, 'merchant.dev.json')
  assert.equal(PROD_DATA_DIR, '.merchant-data')
})
