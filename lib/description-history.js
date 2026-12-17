/**
 * 智能体描述的修订记录（GB/Z 185.4「描述注册、变更和发布」在商家侧的落点）。
 *
 * 描述正文（功能 / 权限 / 服务范围 / 端点 / 身份）变化时才升修订号，
 * 仅 updated_at 变化不升——避免每次请求都制造一个"新版本"。
 * 状态文件放在 dataDir，0600 权限；纯内存模式（dataDir=null）不落盘，修订号恒为 1。
 *
 * @module dsh-agent-business/lib/description-history
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildAgentDescription, descriptionDigest, stableStringify } from './gbz185.js'

const HISTORY_LIMIT = 20
/** 参与差异比较的顶层区块（与 descriptionDigest 的稳定内容一致）。 */
const DIFF_KEYS = ['agent', 'identity', 'provider', 'functions', 'permissions', 'service_scope', 'endpoints']

export function descriptionStateFile(dataDir) {
  return join(dataDir, 'agent-description-state.json')
}

function snapshotOf(desc) {
  const out = {}
  for (const k of DIFF_KEYS) out[k] = desc[k] ?? null
  return out
}

function changedKeys(prev, next) {
  if (!prev) return ['initial']
  const changed = []
  for (const k of DIFF_KEYS) {
    if (stableStringify(prev[k] ?? null) !== stableStringify(next[k] ?? null)) changed.push(k)
  }
  return changed
}

function readState(file) {
  try {
    if (!existsSync(file)) return null
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

/**
 * 生成带修订号的描述并维护修订历史。
 * @param {object} merchant 归一化后的 merchant
 * @param {{ dataDir?: string|null, now?: number|string|Date }} [opts]
 */
export function trackAgentDescription(merchant, { dataDir = null, now = Date.now() } = {}) {
  const iso = typeof now === 'string' ? now : new Date(now).toISOString()
  const desc = buildAgentDescription(merchant, { now: iso })
  const digest = descriptionDigest(desc)

  if (!dataDir) {
    return { ...desc, revision: 1, revision_id: digest, updated_at: iso, changelog: [] }
  }

  const file = descriptionStateFile(dataDir)
  const state = readState(file)

  if (state && state.digest === digest && state.snapshot) {
    return {
      ...desc,
      revision: state.revision ?? 1,
      revision_id: digest,
      updated_at: state.updated_at ?? iso,
      changelog: Array.isArray(state.history) ? state.history : [],
    }
  }

  const snapshot = snapshotOf(desc)
  const changes = changedKeys(state?.snapshot ?? null, snapshot)
  const revision = (state?.revision ?? 0) + 1
  const entry = { revision, at: iso, digest, changes }
  const history = [...(Array.isArray(state?.history) ? state.history : []), entry].slice(-HISTORY_LIMIT)

  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({ digest, revision, updated_at: iso, snapshot, history }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    )
  } catch {
    /* 写失败不影响对外描述（最多少一条历史） */
  }

  return { ...desc, revision, revision_id: digest, updated_at: iso, changelog: history }
}
