# Deployment Models — SaaS and Private Isolated Cloud

**Owner decision, 2026-12-07 (founder in this session):** Nexeo ships in **two editions**,
kept in parallel, **priced differently**. SaaS is built and live. This document is the design
and build plan for the second edition: **Private Isolated Cloud (on-prem style)**.

> Working assumption, stated for the founder to correct: "private isolated cloud" means an
> **internet-connected, single-client, isolated instance** — one dedicated stack per client,
> in the client's own cloud account OR a dedicated isolated tenancy we run for them. It is NOT
> an air-gapped box with no internet. If a client truly needs air-gapped, that is a third,
> more expensive case (see §7) and the licence/update design below changes.

---

## 1. The two editions side by side

| | **SaaS (built, live)** | **Private Isolated Cloud (to build)** |
|---|---|---|
| Who hosts | We do, one shared platform | One isolated stack per client (their cloud or our isolated tenancy) |
| Data | Many clients, one DB, separated by `client_number` | One client only; their own database; data never mixes with anyone |
| Client's data worry | Answered by separation + encryption + contract | Answered by **physical isolation** — their data never leaves their instance |
| Our code worry | None (client never gets the code) | **Real** — code runs on a machine closer to the client; see §4 and §5 |
| Updates | We deploy centrally | We push to each instance from our registry |
| Licence enforcement | `clientLicense` DB row (safe — we hold the DB) | **Signed offline licence** (DB row is not enough — client controls the DB) |
| Billing | Per-seat monthly subscription | Annual licence + setup + support (see §6) |

---

## 2. What already exists (reused, not rebuilt)

- `Dockerfile` — builds the **server** image (`node:20-alpine`, compiled `dist`, port 4002).
- `docker-compose.yml` — stands up **postgres 16 + pgbouncer + redis + server**.
- **Seat licensing** (`services/licenseService.ts`, `routes/licenseRoutes.ts`): seats per role
  (`AD`/`ST`/`BS`), subscription expiry, billing from seats × price. Keep for SaaS; reuse the
  seat *counts* in the isolated licence, but the *enforcement* moves to a signed file (§4).
- **Tenant bootstrap** (`services/tenantBootstrap.ts`): seeds connector defaults for a new
  tenant. Reused by the isolated provisioner (§3) to make the single tenant usable at first boot.
- **Per-client AI/speech keys** (T71): each company already sets its own Google keys. In the
  isolated edition the client's keys are the *only* keys — nothing of ours is shipped.
- **App server URL is already per-instance:** the NLC/NMC start key carries `serverUrl`
  (T71 `/v1/pair/redeem`), so the apps point at the client's own instance with no code change.

## 3. What the isolated edition needs built

1. **Full-stack packaging.** Today only the server is in compose. Add:
   - a **client (React/Vite) image** served by nginx (static build + reverse-proxy to :4002);
   - a **jarvis-gateway image** (it has no Dockerfile today) for device ops (NLC/NMC);
   - one **compose profile / Helm chart** that brings up the whole stack with one command.
2. **Deployment-mode flag.** New config `DEPLOYMENT_MODE = saas | isolated` (default `saas`).
   In `isolated`: the offline-licence gate is on, cross-tenant SuperAdmin screens are hidden,
   usage/billing points at the local instance only, and the single `client_number` is fixed.
3. **One-command provisioner.** `provision-isolated.sh <client> <admin-email>`: applies
   migrations, creates the one tenant, seeds defaults via `bootstrapTenant`, creates the admin,
   installs the licence file. Idempotent.
4. **Offline licence gate** — see §4.
5. **Source protection** — see §5.
6. **Update channel.** The instance checks the licence endpoint and pulls the approved image
   tag from our private registry; no source, no manual copy. (Air-gapped clients get signed
   image bundles instead.)

## 4. Licensing on an instance we do not control

The SaaS `clientLicense` row works because **we** hold the database. On an isolated instance the
**client** holds the database, so a DB row is not a control — they can edit `adminSeats` or
`expiry`. The isolated licence must therefore be:

- A **licence file**, JSON of `{ client, edition, seats, issued, expires, features }`, **signed
  with our private key**. Only the **public key** is compiled into the image.
- **Checked at boot and periodically**: the server verifies the signature against the baked-in
  public key, refuses to start (or drops to read-only) on a missing/invalid/expired licence, and
  enforces the seat caps from the *signed* file, not from the DB.
- **Online check (private isolated cloud):** a short, signed heartbeat to our licence endpoint
  confirms the licence is still valid and returns the approved image tag. A grace window (e.g.
  14 days offline) so a network blip never takes a client down.
- The seat-count maths from `licenseService.ts` is reused; only the **source of truth** changes
  from the DB row to the signed file.

## 5. Protecting our source code

**Founder decision 2026-12-07: Contract + compiled build (no source code shipped).** Not the full
registry-credential + watermark programme — that is dropped from scope (kept below as optional).

Honest limit: code that runs on a machine the client controls cannot be made uncopyable; the aim is
to make copying harder and riskier than paying. What we ship:

1. **Licence contract** — bans copying, resale and reverse engineering; audit right; penalties.
   The primary protection in practice.
2. **Compiled build, no source.** Today `server/dist` is plain readable JS. Ship a bundled +
   minified (optionally bytecode-compiled) build so the delivered image contains **no working source
   code** — only the runnable artifact. This is the core of the founder's choice.
3. **Value is in updates** — a copied build goes stale within weeks; only licensed instances receive
   improvements.

Optional, not in the agreed scope (revisit only if a specific deal needs it):
- Images pulled per-instance from our private registry with short-lived, licence-tied credentials.
- Per-client build watermark for leak tracing.
- Code escrow (neutral third party releases source only if we cease trading).

## 6. Pricing (founder decisions 2026-12-07; numbers still to set)

- **Both editions billed MONTHLY** (founder 7 Dec). The isolated edition is **not** an annual
  licence — it is a monthly subscription, like SaaS, at a higher per-seat rate.
- Monthly billing + an **online monthly licence heartbeat** fit together: the signed licence has a
  short (≈monthly) expiry and is renewed each cycle by the heartbeat; it stops the instance if the
  subscription lapses. This only works because the instances are internet-connected (§2 ops model).
- **SaaS:** per-seat monthly subscription (existing seat prices). Low entry, we carry infra.
- **Private Isolated Cloud:** per-seat **monthly** subscription, higher than SaaS, plus a
  **one-time setup/provisioning fee** (stand-up of the dedicated stack). Higher because the client
  gets isolation and we carry per-instance ops + support.
- Infra cost per isolated instance feeds the **$20/user/month hard ceiling** (see
  `nexeo-cost-target`): the isolated price must clear its own infra, so the ceiling is computed
  **per instance**, not shared. A dedicated VPS we buy for a client is a per-instance infra line.

## 7. Air-gapped — RULED OUT (founder, 2026-12-07)

**Founder: "server couldn't be offline because of the LLM."** Nexeo's intelligence runs through a
hosted LLM over the internet, so an offline server has no AI and is not a product we offer. Every
isolated instance is **internet-connected**. This removes the last design fork: the licence is
checked **online** (monthly heartbeat, §4/§6), updates **download** from us (§3/§8), and no local
model is needed. Air-gapped is not built unless this ruling is reversed.

## 8. Build plan (phased)

| Phase | Deliverable | Depends on founder decision |
|---|---|---|
| **P1** | ✅ **BUILT 2026-12-07.** `DEPLOYMENT_MODE` flag (`env.deploymentMode`/`isIsolated`, defaults to saas), `deploy/isolated/` stack (server + client/nginx + postgres + redis), `provisionIsolated.ts` + `provision-isolated.sh` (one tenant + admin, idempotent). Gateway image is a follow-up (noted in compose). No licence gate yet. | none — buildable now |
| **P2** | Offline **signed-licence gate** (§4): sign/verify, boot check, seat enforcement from the file, online heartbeat + grace window. | §4 shape, §6 seat/price model |
| **P3** | **Source protection** (§5): compiled/bundled build so the image carries no readable source. Watermark/registry dropped from scope. | decided — contract + compiled build |
| **P4** | **Update channel** + a runbook: provision, renew, update, deprovision an instance. We operate by default; client IT access only on request. | decided — our ops (client IT optional) |

## 9. Decisions (founder, 2026-12-07) and what is still open

**Decided:**
1. **Operations:** **our ops team runs it** by default; the client's IT gets access **only if the
   customer insists**. Support pricing assumes our ops.
2. **Where:** **the client's own cloud OR a separate VPS we buy for the client**, chosen per deal.
   A bought VPS is a per-instance infra cost line (§6).
3. **Source protection:** **contract + compiled build (no source shipped).** Watermark/registry
   out of scope (§5).
4. **Pricing:** **monthly** for both editions; isolated is a higher monthly per-seat + a one-time
   setup fee (§6).

5. **Air-gapped: RULED OUT.** The server can never be offline because the LLM is on the internet
   (§7). Every instance is internet-connected; online licence + downloaded updates.

**Still open:**
- **Pricing numbers:** the isolated monthly per-seat rate and the setup fee. Structure set in §6.
  Does not block the build.

## 10. Change log

- **2026-12-07 (created)** — Founder: keep both editions, price differently, build the private
  isolated cloud edition next. Design grounded in the existing Dockerfile/compose, seat
  licensing, tenant bootstrap, and T71 per-client keys. Nothing built yet.
- **2026-12-07 (decisions)** — Founder answered §9: our ops by default (client IT optional);
  client cloud or a VPS we buy; contract + compiled build (no source, watermark/registry dropped);
  monthly billing both editions. Open: air-gapped yes/no, and the price numbers. P1 buildable now.
- **2026-12-07 (air-gapped ruled out)** — Founder: "server couldn't be offline because of the LLM."
  Every instance is internet-connected (§7). Only the price numbers remain open; they do not block
  the build.
- **2026-12-07 (P1 built)** — `DEPLOYMENT_MODE` flag in `server/src/config/env.ts` (defaults to
  saas, isolated only on the exact string; test `tests/deploymentMode.test.ts`). `deploy/isolated/`
  holds the full-stack compose (server + client/nginx + postgres + redis), `client.Dockerfile`,
  `nginx.conf`, `provision-isolated.sh`, and `src/scripts/provisionIsolated.ts` (creates the one
  tenant + first admin, idempotent). Gateway container is a follow-up. tsc clean. Not deployed to
  the shared SaaS platform — these artifacts are inert there (flag defaults to saas). Next: P2
  signed-licence gate.
