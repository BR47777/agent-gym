# Nine-Brain Agent Gym - Node/TypeScript runtime (the Python-parity twin).
#
# Binds 0.0.0.0 inside the container so the port is reachable from the host.
FROM node:22-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787

WORKDIR /app

# pnpm matches the committed lockfile (lockfileVersion 9.0).
RUN npm install -g pnpm@9

# Manifest + lockfile first so the install layer is cached across source changes.
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

# Application source + static assets (landing page, console, A2UI bundle).
COPY . .

EXPOSE 8787

# Liveness probe against the service's own /api/health endpoint.
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["pnpm", "start"]
