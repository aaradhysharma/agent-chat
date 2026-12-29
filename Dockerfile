FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

RUN mkdir -p /data && chown node:node /data

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DB_PATH=/data/agent-chat.db \
    LOOP_LIMIT=8

EXPOSE 8787
VOLUME ["/data"]

USER node

CMD ["node", "src/server.ts"]
