FROM oven/bun:1.3
WORKDIR /app
COPY package.json bun.lock ./
COPY packages packages
COPY apps apps
RUN bun install --frozen-lockfile --production --filter @sync/collab
ENV COLLAB_PORT=8080
EXPOSE 8080
CMD ["bun", "apps/collab/src/index.ts"]
