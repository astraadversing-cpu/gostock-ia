# Build from the repository root:  docker build -f apps/engine/Dockerfile .
FROM node:22-slim AS build
WORKDIR /repo
RUN corepack enable
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/core/package.json packages/core/
COPY apps/engine/package.json apps/engine/
RUN pnpm install --frozen-lockfile --filter @gostock/engine...
COPY packages/core packages/core
COPY apps/engine apps/engine
RUN pnpm --filter @gostock/engine build && pnpm --filter @gostock/engine deploy --prod --legacy /out \
  && cp -r apps/engine/dist /out/dist

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /out /app
USER node
CMD ["node", "dist/index.js"]
