FROM node:22-alpine AS base
WORKDIR /app
RUN apk add --no-cache libc6-compat

COPY package*.json ./

RUN --mount=type=cache,target=/root/.npm \
    npm ci --prefer-offline --no-audit

FROM base AS builder
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

COPY . .

RUN npm run build && \
    test -f /app/.next/standalone/server.js && \
    test -f /app/dist/scripts/backup.js && \
    test -f /app/dist/scripts/restore.js && \
    test -f /app/dist/scripts/process-auto-sort-rules.js || \
    (echo "ERROR: build artifacts not found" && ls -la /app/.next/standalone/ /app/dist/scripts/ 2>&1 && exit 1)

FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 --ingroup nodejs nextjs && \
    apk add --no-cache wget

COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/dist ./dist

RUN mkdir -p /app/data && \
    touch /app/data/.settings.json && \
    chown -R nextjs:nodejs /app/data

USER nextjs

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD wget --quiet --tries=1 --spider http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "server.js"]
