# Production image for the API (Azure App Service for Containers / Container Apps).
# Build from the repository root: docker build -f apps/api/Dockerfile .
FROM node:22-alpine AS build
WORKDIR /repo
RUN corepack enable
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile --filter @shashat/api...
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @shashat/shared build && pnpm --filter @shashat/api build \
  && pnpm --filter @shashat/api deploy --prod --legacy /out

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out ./
COPY --from=build /repo/apps/api/dist ./dist
COPY --from=build /repo/apps/api/migrations ./migrations
COPY --from=build /repo/apps/api/assets ./assets
USER node
EXPOSE 3000
# Migrations run as a separate release step: node dist/database/migrate.cli.js
CMD ["node", "dist/main.js"]
