# Build from the repository root with Railway's Dockerfile path set to apps/web/Dockerfile.
FROM node:22-slim

WORKDIR /app
RUN corepack enable

COPY . .
RUN pnpm install --frozen-lockfile --filter @gostock/web...
RUN pnpm --filter @gostock/web build

ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
EXPOSE 3000

RUN chown -R node:node /app
USER node

CMD ["sh", "-c", "cd apps/web && ./node_modules/.bin/next start -p ${PORT:-3000}"]
