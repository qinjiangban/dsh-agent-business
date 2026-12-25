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

/** 面向人类买家的可读店铺短路径前缀（/shop、/shop/:item、/shop/orders/:id、/shop/download、/shop/payment-return）。 */
export const SHOP_PATH = '/shop'

/** 面向人类买家的支付宝同步回跳短路径。 */
export const SHOP_PAYMENT_RETURN_PATH = '/shop/payment-return'

/** 下载门禁端点（相对 API 前缀）。 */
export const DOWNLOAD_PATH = '/download'

/** 店头侧 MCP 端点（JSON-RPC 2.0，供外部买家 Agent 直接调用）。 */
export const MCP_PATH = '/mcp'

/** 店头侧 UTP REST 投影前缀（/utp/{primitive}/{action}）。 */
export const UTP_REST_PREFIX = '/utp'

/** A2A JSON-RPC 2.0 端点（message/send、tasks/get、tasks/cancel）。 */
export const A2A_PATH = '/a2a'

/** 支付宝 Vibe Pay 同步回跳结果页（相对 API 前缀）。 */
export const ALIPAY_RETURN_PATH = '/payments/alipay/return'

/** ACT 2.1 四域信任元数据投影端点。 */
export const ACT_PROFILE_PATH = '/.well-known/act-profile.json'

/** 本地上传商品图片的合法相对 URL（防路径穿越）。 */
export const LOCAL_MEDIA_URL_RE = /^\/dsh-agent-business-api\/media\/img_[a-f0-9]{16}\.(png|jpe?g|webp|gif)$/i

/** 判断商品主图 URL 是否合法（外链 http/https 或本店受控本地上传路径）。 */
export const isValidImageUrl = (url) =>
  typeof url === 'string' && (/^https?:\/\//i.test(url) || LOCAL_MEDIA_URL_RE.test(url))
