/**
 * 跨模块共享的常量。
 *
 * 单独一个零依赖文件，避免为了一个路径常量产生循环 import
 * （a2a / backend / fulfillment 都要用同一个 API 前缀）。
 *
 * @module dsh-agent-business/lib/constants
 */

/** 商家 REST API 的挂载前缀（webServer 注册的前缀）。 */
export const REST_API_PATH = '/dsh-agent-business-api'

/** 下载门禁端点（相对 API 前缀）。 */
export const DOWNLOAD_PATH = '/download'
