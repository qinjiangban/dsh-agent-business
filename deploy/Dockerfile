FROM node:22-alpine

WORKDIR /app

# 零运行时依赖：仅复制核心代码与扩展，不装 devDependencies
COPY package.json index.js client.js cordis.patch.yml icon.png icon.svg ./
COPY lib ./lib
COPY extensions ./extensions
COPY deploy/standalone-server.mjs ./deploy/standalone-server.mjs

RUN mkdir -p /data && chown -R node:node /app /data

USER node

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DSH_AGENT_BUSINESS_ENV=prod \
    DSH_MERCHANT_FILE=/app/merchant.json \
    DSH_MERCHANT_DATA_DIR=/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz >/dev/null 2>&1 || exit 1

CMD ["node", "deploy/standalone-server.mjs"]
