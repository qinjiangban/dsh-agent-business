/**
 * 运行环境隔离：开发/联调环境（dev）与商家生产环境（prod）。
 *
 * 目标：开发者的演示档案、测试订单与测试脚本不得混进商家生产数据。
 * - 默认 prod：商家通过 dsh 安装后即生产环境，使用 merchant.json / .merchant-data；
 * - dev 显式开启：config.env='dev' 或环境变量 DSH_AGENT_BUSINESS_ENV=dev，
 *   默认读写 merchant.dev.json / .merchant-data-dev，两条路径互不相通；
 * - 显式给了 merchantFile/dataDir 时以显式值为准（测试与特殊部署）。
 *
 * 纯函数，无 I/O，可在测试中直接构造。
 * @module dsh-agent-business/lib/env
 */

import { join } from 'node:path'

/** 合法环境模式。 */
export const ENV_MODES = ['dev', 'prod']

/** dev 环境的默认档案名与数据目录名（与 prod 严格分开）。 */
export const DEV_MERCHANT_FILE = 'merchant.dev.json'
export const DEV_DATA_DIR = '.merchant-data-dev'
export const PROD_MERCHANT_FILE = 'merchant.json'
export const PROD_DATA_DIR = '.merchant-data'

/**
 * 解析环境模式。
 * 优先级：config.env → DSH_AGENT_BUSINESS_ENV → prod。
 * 非法值回落 prod 并给出 warnings，避免因为拼写错误误把生产跑成开发环境。
 *
 * @param {{ config?: object, env?: NodeJS.ProcessEnv }} input
 * @returns {{ mode: 'dev'|'prod', isDev: boolean, source: 'config'|'env'|'default', warnings: string[] }}
 */
export function resolveEnv({ config = {}, env = process.env } = {}) {
  const warnings = []
  const configured = config?.env
  const fromEnv = env?.DSH_AGENT_BUSINESS_ENV
  let raw = null
  let source = 'default'
  if (configured !== undefined && configured !== null && configured !== '') {
    raw = String(configured)
    source = 'config'
  } else if (fromEnv !== undefined && fromEnv !== null && fromEnv !== '') {
    raw = String(fromEnv)
    source = 'env'
  }
  if (raw === null) {
    return { mode: 'prod', isDev: false, source: 'default', warnings }
  }
  const mode = raw.trim().toLowerCase()
  if (!ENV_MODES.includes(mode)) {
    warnings.push(`未知运行环境 "${raw}"（只支持 dev / prod），已按生产环境处理`)
    return { mode: 'prod', isDev: false, source, warnings }
  }
  return { mode, isDev: mode === 'dev', source, warnings }
}

/**
 * 按环境解析档案与数据目录。
 * @param {object} config 插件配置（config.env / merchantFile / dataDir）
 * @param {string} baseDir 默认基准目录（宿主启动目录）
 * @param {{ mode: 'dev'|'prod', isDev: boolean }} envInfo resolveEnv 的结果
 * @param {NodeJS.ProcessEnv} env 进程环境（DSH_MERCHANT_FILE / DSH_MERCHANT_DATA_DIR 优先）
 */
export function resolvePaths(config = {}, baseDir, envInfo, env = process.env) {
  const isDev = envInfo?.isDev === true
  const merchantFile =
    config.merchantFile ||
    env.DSH_MERCHANT_FILE ||
    join(baseDir, isDev ? DEV_MERCHANT_FILE : PROD_MERCHANT_FILE)
  const dataDir =
    config.dataDir ||
    env.DSH_MERCHANT_DATA_DIR ||
    join(baseDir, isDev ? DEV_DATA_DIR : PROD_DATA_DIR)
  return { merchantFile, dataDir }
}
