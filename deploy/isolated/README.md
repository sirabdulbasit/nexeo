# Private Isolated Cloud — one instance per client

This folder stands up a **single-client, isolated** Nexeo instance — the on-prem
edition from [`server/docs/DEPLOYMENT_MODELS.md`](../../server/docs/DEPLOYMENT_MODELS.md).
One stack = one client. Their data never mixes with anyone else's.

**This is Phase 1 (P1):** full-stack packaging + one-command provisioning. The
signed-licence gate (P2), the compiled no-source build (P3) and the update channel
(P4) are not here yet — see the design doc.

## What comes up

| Container | What it is |
|---|---|
| `postgres` | the client's own database (not published outside the stack) |
| `redis` | cache / queue |
| `server` | the Nexeo API (`DEPLOYMENT_MODE=isolated`, port 4002, in-network only) |
| `client` | nginx serving the React app and proxying `/api` → server; the only published port |

The **jarvis-gateway** (device ops for Nexeo-Laptop / Nexeo-Mobile) is a follow-up:
it lives in its own repo and is added as service `gateway` when an isolated client
uses the desktop/mobile apps.

## Stand up an instance

Run everything from the **repository root**.

1. Create `deploy/isolated/.env` from the template below and fill it in. Each
   instance uses the **client's own keys** (their data, their AI spend).
2. Build and start:
   ```bash
   docker compose -p nexeo-isolated -f deploy/isolated/docker-compose.yml --env-file deploy/isolated/.env up -d --build
   ```
3. Provision the one tenant + admin (once):
   ```bash
   ./deploy/isolated/provision-isolated.sh
   ```
4. Point DNS / the reverse proxy at the host's `HTTP_PORT` and open `BASE_URL`.

To update later: `docker compose ... up -d --build` again, then
`./deploy/isolated/provision-isolated.sh` (idempotent).

## `.env` template

Copy this into `deploy/isolated/.env` and fill it in. **Never commit the filled-in
file** — it holds secrets.

```dotenv
# ── Edition ──
DEPLOYMENT_MODE=isolated

# ── The one client (used by provision-isolated.sh) ──
ISOLATED_CLIENT_NUMBER=ACME-0001        # 2-5 letters, hyphen, 4 digits
ISOLATED_CLIENT_NAME=Acme Ltd
ISOLATED_ADMIN_EMAIL=admin@acme.com
ISOLATED_ADMIN_PASSWORD=change-me-now   # 8+ chars; change on first login
ISOLATED_ADMIN_NAME=Acme Admin          # optional
ISOLATED_ADMIN_EMPCODE=ADMIN            # optional

# ── Database (compose builds DATABASE_URL from these) ──
POSTGRES_USER=nexeo
POSTGRES_PASSWORD=                       # REQUIRED — strong random password
POSTGRES_DB=nexeo

# ── Security (REQUIRED) ──
ENCRYPTION_KEY=                          # 32+ chars; generate once, keep safe

# ── Where the app is reached ──
HTTP_PORT=8080
BASE_URL=https://nexeo.acme.com
CLIENT_URL=https://nexeo.acme.com

# ── AI — the client's own keys (at least one LLM key) ──
GEMINI_API_KEY=
ANTHROPIC_API_KEY=
OPENAI_API_KEY=
GOOGLE_API_KEY=
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=https://nexeo.acme.com/api/auth/google/callback
```

The full list of optional connector/feature keys is in
[`server/src/config/env.ts`](../../server/src/config/env.ts). A feature stays off
until its key is set; the instance still boots.

## Notes

- **Every instance is internet-connected** (air-gapped ruled out — the LLM is
  online). The AI runs through the client's own Google/LLM keys.
- `DEPLOYMENT_MODE=isolated` is set in compose; the server reads it from
  `env.deploymentMode` / `env.isIsolated`.
- No database or server port is published — only the client (nginx) is reachable.
