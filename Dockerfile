FROM oven/bun:1.4.3 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile --ignore-scripts

FROM oven/bun:1.4.3
WORKDIR /app
RUN mkdir -m 0700 /data && chown bun:bun /data
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
ENV NODE_ENV=production LISTEN_HOST=0.0.0.0 LISTEN_PORT=3000 DATABASE_PATH=/data/gateway.sqlite
USER bun
EXPOSE 3000
CMD ["bun", "src/main.ts"]
