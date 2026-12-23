/**
 * 跨模块共享的常量。
 *
 * 单独一个零依赖文件，避免为了一个路径常量产生循环 import
 * （a2a / backend / fulfillment / storefront-protocol 都要用同一组路径）。
 *
 * @module dsh-agent-business/lib/constants
 */

/** 商家 REST API 的挂载前缀（webServer 注册的前缀）。 */
export const REST_API_PATH = '/dsh-agent-business-api'

/** 下载门禁端点（相对 API 前缀）。 */
export const DOWNLOAD_PATH = '/download'

/** 店头侧 MCP 端点（JSON-RPC 2.0，供外部买家 Agent 直接调用）。 */
export const MCP_PATH = '/mcp'

/** 店头侧 UTP REST 投影前缀（/utp/{primitive}/{action}）。 */
export const UTP_REST_PREFIX = '/utp'

/** A2A JSON-RPC 2.0 端点（message/send、tasks/get、tasks/cancel）。 */
export const A2A_PATH = '/a2a'

/** 本地上传商品图片的合法相对 URL（防路径穿越）。 */
export const LOCAL_MEDIA_URL_RE = /^\/dsh-agent-business-api\/media\/img_[a-f0-9]{16}\.(png|jpe?g|webp|gif)$/i

/** 判断商品主图 URL 是否合法（外链 http/https 或本店受控本地上传路径）。 */
export const isValidImageUrl = (url) =>
  typeof url === 'string' && (/^https?:\/\//i.test(url) || LOCAL_MEDIA_URL_RE.test(url))
