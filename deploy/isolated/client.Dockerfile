# Private Isolated Cloud — client (React/Vite) image.
# Builds the static bundle, then serves it with nginx and proxies /api to the
# server container. See server/docs/DEPLOYMENT_MODELS.md (P1).

# ── Build stage ────────────────────────────────────────────────
FROM node:20-alpine AS builder
WORKDIR /app
COPY client/package.json client/package-lock.json ./
RUN npm ci
COPY client/ ./
RUN npm run build        # emits ./dist (Vite default)

# ── Runtime stage ──────────────────────────────────────────────
FROM nginx:1.27-alpine
# Static bundle
COPY --from=builder /app/dist /usr/share/nginx/html
# Our server-config (SPA fallback + /api proxy)
COPY deploy/isolated/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
# nginx runs in the foreground by default in this image.
