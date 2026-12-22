# 15 · 开店：说三句话，剩下的插件替你配好

> 这份文档面向商家，不假设你懂开发。全篇只有一个要求：说清楚你卖什么、多少钱、有没有货。
> 商品 ID、交付方式、退款政策模板、支付轨道、限额、UTP 声明、市场索引——全部自动生成。

## 1. 三步开店

### 第一步：装插件

```sh
dsh plugin --profile desktop \
add github:qinjiangban/dsh-agent-business
```

### 第二步：跟你的 Agent 说一句话

> 帮我开店。店名「云栖咖啡」，卖三样：
> 耶加雪菲 200g 卖 98 块，库存 20；
> 手冲入门课 599，库存 8；
> 冲煮参数 PDF 29 块，数字商品。

Agent 会调 `merchant_create`，返回一份**预览**：完整档案 + 一串「我替你决定了什么」。

### 第三步：确认，然后重启

看一遍预览没问题，让 Agent 加 `save=true` 写入。重启 dsh，插件进入营业模式——店就开了。

## 2. 你只需要提供这四样

| 你说什么 | 例子 | 必填 |
|---|---|---|
| 店名 | 云栖咖啡 | ✅ |
| 商品名 | 耶加雪菲 200g | ✅ |
| 价格（元） | 98、`"98.50"` 都行 | ✅ |
| 库存 | 20；不填表示不限量 | 可选 |
| 商品类型 | 实物（默认）/ 数字商品 / 服务 / 订阅 | 可选 |
| 文件地址 | 数字商品的文件 URL（放你的 OSS/CDN） | 数字商品建议填 |
| 客服渠道 | 微信 kf-01 | 可选，建议填 |
| 一句话介绍 | 广州小批量烘焙，48 小时内发货 | 可选，建议填 |

> **数字商品的文件地址**：插件只做门禁（限时、限次、退款可撤销），文件本身放你自己的对象存储。
> 不填的话，买家付款后只能看到「请联系商家取货」——钱收了拿不到东西。

## 3. 插件替你决定的事（以及你可以改的地方）

| 自动决定 | 默认值 | 想改怎么办 |
|---|---|---|
| 商品 ID | 英文名转 `coffee-bean`；中文名用 `sku-1` | 一般不用改，它是 URL 里的标识 |
| 交付方式 | 实物→物流发货、数字商品→下载、服务→人工交付、订阅→权益开通 | 类型说对就自动对 |
| 能力档位 | `checkout_redirect`：能建单、收款、交付、退款申请 | 要支持多轮议价，让 Agent 升到 `full_transaction` |
| 退款/交付政策 | 两份保守模板 | **一定要改成你的真实条款**（`policies[].summary`） |
| 支付轨道 | `dry_run` 联调轨道：能跑通全流程，但**收不到真钱** | 见第 4 节 |
| 限额 | 500 元/单、折扣 10%、退款超 50 元需人工 | 在 `limits` 里调 |
| UTP 六维 | 一口价、直接决策、即时付款 | 你真有议价/账期能力再调，别虚报 |
| 目录上架（可选） | 若提供目录地址则自动上架；不配目录照常营业 | 删掉 `market` 块或设 `auto_list=false` |

## 4. 要真实收款：补三个环境变量

默认的 `dry_run` 轨道不产生真实资金。接支付宝 AI 付只需三样东西（都不进 `merchant.json`，只放环境变量）：

```sh
export ALIPAY_APP_ID=2021xxxxxxxxxxxx
export ALIPAY_PRIVATE_KEY="$(cat 你的应用私钥.pem)"
export ALIPAY_PUBLIC_KEY="$(cat 支付宝公钥.pem)"
```

然后重新开店，带上：

```json
"alipay": {
  "app_id": "2021xxxxxxxxxxxx",
  "private_key_ref": "env://ALIPAY_PRIVATE_KEY",
  "alipay_public_key_ref": "env://ALIPAY_PUBLIC_KEY",
  "notify_url": "https://你的域名/webhook/payments"
}
```

> 官方没有沙箱，必须真实签约环境联调。回调解调通过后把 `callback_verified` 改成 `true`。
> 微信 / 银联 / 京东轨道目前只有声明，需要你自建支付桥接器。

## 5. 可选：上架到发现目录

插件不依赖目录，不配 `market` 也能正常开店、收单、交付。需要额外曝光时再配：

```json
"market": {
  "url": "https://<兼容 dsh-agent-directory 的目录地址>",
  "auto_list": true,
  "storefront_url": "https://shop.example.com"
}
```

`auto_list=true` 且店头公网可达时，启动即自动上架；也可以在对话里说「上架市场」/「下架市场」/「同步市场」/「查市场状态」。下架只移除目录索引，不影响店头、账本与买家订单。

离线也可以用独立连接器（不启动 dsh）：`npm run connector -- list --merchant merchant.json --directory <目录地址>`。

> **自动上架适用的是「注册即上架」型目录**（插件连接器实现的就是这一代：`register` 返回 `merchant_id` + `manage_token`）。
> 有些目录要求额外的**控制权验证**（域名 DNS TXT + 站点验证文件）并把下架改为**账号登录后在平台侧暂停展示**——这两种步骤必须商家本人在目录平台完成，插件不代持密钥、不代替验证。对这类目录，直接用该目录的入驻页面提交即可，插件侧照常营业。

## 6. 上新品：不用改文件、不用重启

> 再上一个：冷萃瓶装，39 块，库存 12。

Agent 调 `merchant_add_item`，写入并热刷新，立刻能在目录和购物卡里看到。

## 7. 你完全不用碰的东西

这些原来要配，现在都有默认值：

- `merchant.id`、`item_id`、`currency`、`timezone`
- `capabilities.tools`（按档位自动生成白名单）
- `utp.primitives`、`utp.transaction_mode`、`utp.mandate_chain`
- `dsh.runtime`、`dsh.well_known`、`dsh.delivery`、`dsh.webhooks`
- `platforms`、`compliance`、`audit`
- 账本签名密钥（首次启动自动生成到数据目录，不外发）
- 买家下单鉴权（购物卡自带短期令牌，**不需要你配任何 API key**）

## 8. 唯一必须你自己做的一件事

**把两份默认政策改成你的真实条款。**

买家 AI 会按政策回答「能不能退」「多久发货」。模板写得再保守，也是模板——真出事时以你写的为准。

## 9. 常见问题

**Q：一定要公网部署吗？**
A：不。本机跑也能开店，购物卡页面和账本都在本地；只是市场索引需要公网可达。

**Q：我的商品名是中文，`sku-1` 这种 ID 会不会有问题？**
A：不影响。ID 只是 URL 里的标识，卡面上显示的是你的商品名。

**Q：档位选错了会怎样？**
A：选低了只是有些工具不注册（比如不能建单），不会出错；选高了敏感动作仍会被账本拦。档位是上限，不是开关。

**Q：改完 `merchant.json` 要重启吗？**
A：手动改文件后，让 Agent 调一次「重读档案」（或 `POST /refresh`）即可热生效。用 `merchant_add_item` 则自动热刷新。
