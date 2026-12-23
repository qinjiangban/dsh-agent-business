/**
 * dsh-agent-business —— DSH智能体商务插件（组合包主机端入口）。
 *
 * 用户安装本组合包后，其 Agent 自动获得：
 * - 商家账本：商品/报价/订单/收银台/支付核验/数字交付/退款/工单；
 * - 三档能力分级（guided_sales / checkout_redirect / full_transaction）；
 * - UTP 六原语对齐与 A2A 对外面（Agent Card / UTP 清单）；
 * - 信任层（get_agent_identity / merchant_audit）与审批闸门。
 *
 * 配置来源（优先级从高到低）：cordis 行的 config 块 → 环境变量 → 默认值。
 * 完整营业手册见 docs/OPERATING.md，工具契约见 docs/references/08-tool-contracts.md。
 */
import { createRuntime } from './lib/runtime.js'
import { startMaintenanceTimer } from './lib/ledger.js'
import { buildToolDefs } from './lib/tools.js'
import { registerBackendApi } from './lib/backend.js'
import { maybeAutoList } from './lib/market.js'

export const name = 'dsh-agent-business'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  // dsh 运行时没有 baseDir 服务（cordis 对未注入的属性访问会抛错），
  // 与 harness 内其他宿主插件一致：直接使用进程工作目录。
  // merchant.json 的默认查找路径 = 启动 dsh 时的目录；建议显式设置 DSH_MERCHANT_FILE。
  const baseDir = process.cwd()

  // 审批服务可选注入：无审批服务时，受控动作（大额退款/出账）fail-closed
  let approval
  try {
    approval = ctx.get('approval')
  } catch {
    approval = undefined
  }

  const runtime = createRuntime({ baseDir, config, approval })

  for (const tool of buildToolDefs(runtime)) {
    ctx.tools.register(tool)
  }

  // 商家后台管理面板的 HTTP API。webServer 可能晚于本插件就绪，
  // 用 ctx.inject 等它激活后再挂路由，避免软取落空后永远不注册。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (apiCtx) => {
      registerBackendApi(apiCtx, runtime, { logger: ctx.logger })
    })
  } else {
    registerBackendApi(ctx, runtime, { logger: ctx.logger })
  }

  // 后台定时清理超时未支付订单并释放库存（unref 不阻塞退出）
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => startMaintenanceTimer(runtime, { logger: ctx.logger }), 'dsh-agent-business: maintenance timer')
  } else {
    startMaintenanceTimer(runtime, { logger: ctx.logger })
  }

  // 可选：market.auto_list=true 时启动即上架市场（fire-and-forget，失败仅告警不阻塞营业）。
  maybeAutoList(runtime, ctx.logger)

  // 引导模式：明确告诉用户下一步做什么，而不是让他自己去猜要配 120 个字段
  if (runtime.mode === 'bootstrap') {
    ctx.logger?.info?.(
      '[dsh-agent-business] 还没有商家档案。对 Agent 说「帮我开店」，或直接调用 merchant_create：' +
        '只需店名 + 商品清单（名字、价格、库存），其余字段自动生成。',
    )
  } else if (runtime.ledger) {
    // 启动时按保留期清理一次终态订单。dsh 通常每天至少重启一次，
    // 不必为此常驻定时器；买家联系方式不该无限期躺在磁盘上。
    try {
      const purged = runtime.ledger.purgeOlderThan()
      if (purged.removed > 0) {
        ctx.logger?.info?.(
          `[dsh-agent-business] 已按保留期（${purged.retention_days} 天）清理 ${purged.removed} 笔终态订单，关联记录 ${purged.related} 条`,
        )
      }
    } catch (err) {
      ctx.logger?.warn?.(`[dsh-agent-business] 保留期清理失败：${err?.message ?? err}`)
    }
  }
}
