/**
 * 智能体市场客户端（兼容门面）。
 *
 * 实现已抽到独立连接器 `extensions/agentbus-connector/index.mjs`：
 * 零账本/业务依赖，可被任何 Runtime（DSH 插件、OpenClaw、自研 Node、CLI）复用。
 * 本文件保留原有导出签名，现有工具与测试无需改动。
 *
 * @module dsh-agent-business/lib/market
 */

export {
  DIRECTORY_PROTOCOL,
  DIRECTORY_PROTOCOL_LEGACY,
  DIRECTORY_ENDPOINTS,
  marketConfig,
  marketStateFile,
  readMarketState,
  writeMarketState,
  clearMarketState,
  directoryRequest,
  identityHeadersOf,
  agentEndpointOf,
  protocolsOf,
  gbz185PartsOf,
  registerBody,
  verificationOf,
  listOnMarket,
  verifyListing,
  unlistFromMarket,
  syncToMarket,
  marketStatus,
  maybeAutoList,
} from '../extensions/agentbus-connector/index.mjs'
