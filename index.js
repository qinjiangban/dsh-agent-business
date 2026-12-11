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

  // 可选：market.auto_list=true 时启动即上架市场（fire-and-forget，失败仅告警不阻塞营业）。
  maybeAutoList(runtime, ctx.logger)
}
