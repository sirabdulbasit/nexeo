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

Honest limit: **code that runs on a machine the client controls cannot be made uncopyable.** The
goal is to make copying harder and far riskier than paying. Layers, strongest first:

1. **Licence contract** — bans copying, resale and reverse engineering; audit right; penalties.
   This is the primary protection in practice.
2. **Ship compiled, not readable.** Today `server/dist` is plain JS. Ship a bundled + minified
   (and optionally bytecode-compiled) build so the delivered image is not the working source.
3. **Images from our private registry**, pulled per-instance with short-lived credentials tied to
   the licence — not a tarball the client keeps.
4. **Per-client build watermark** so a leaked copy is traceable.
5. **Value is in updates** — a copied build goes stale within weeks; only licensed instances pull
   improvements.
6. **Code escrow** (neutral third party releases source only if we cease trading) — reassures the
   client without handing code over.

## 6. Pricing (structure only — founder sets the numbers)

- **SaaS:** per-seat **monthly** subscription (existing seat prices). Low entry, we carry infra.
- **Private Isolated Cloud:** **annual licence** (seat-capped by the signed file) **+ one-time
  setup/provisioning fee + annual support & updates**. Priced materially above SaaS per seat
  because the client gets isolation and we carry per-instance operations and support.
- **Air-gapped on-prem** (if offered, §7): highest tier — larger setup fee, stronger contract,
  manual signed-bundle updates.
- Infra cost per isolated instance feeds the **$20/user/month hard ceiling** (see
  `nexeo-cost-target`): the isolated price must clear its own infra, so the ceiling is computed
  per instance, not shared.

## 7. Air-gapped (not in scope unless the founder asks)

If a client's instance has **no internet**: the licence cannot phone home (use a longer-dated
signed file, re-issued on renewal), updates ship as **signed image bundles** installed by hand,
and the AI path needs a **local model or the client's own outbound Google access** — Nexeo's AI
runs through Google today, so a truly offline instance needs a self-hosted model. This is a
separate, costed engagement.

## 8. Build plan (phased)

| Phase | Deliverable | Depends on founder decision |
|---|---|---|
| **P1** | `DEPLOYMENT_MODE` flag + full-stack compose (client + gateway images) + `provision-isolated.sh` for one client. No licence gate yet. | none — buildable now |
| **P2** | Offline **signed-licence gate** (§4): sign/verify, boot check, seat enforcement from the file, online heartbeat + grace window. | §4 shape, §6 seat/price model |
| **P3** | **Source protection** (§5): compiled/bundled build, private-registry pull, watermark. | how far to go (contract-only vs compiled vs registry) |
| **P4** | **Update channel** + a runbook: provision, renew, update, deprovision an instance. | who operates it (us vs client IT) |

## 9. Open decisions (needed from the founder)

1. **Who runs the isolated instance** — our ops team, or the client's IT? (Changes P4 and support pricing.)
2. **Client's own cloud, or an isolated tenancy we run?** (Changes networking, registry access, who holds root.)
3. **Internet-connected (assumed) or any air-gapped clients?** (Air-gapped = §7, separate build.)
4. **Source-protection depth:** contract-only, or contract + compiled build, or the full registry + watermark?
5. **Pricing numbers:** isolated annual licence, setup fee, support %. Structure is in §6.

## 10. Change log

- **2026-12-07** — created. Founder: keep both editions, price differently, build the private
  isolated cloud edition next. Design grounded in the existing Dockerfile/compose, seat
  licensing, tenant bootstrap, and T71 per-client keys. Nothing built yet; P1 is buildable now,
  P2–P4 wait on §9.
