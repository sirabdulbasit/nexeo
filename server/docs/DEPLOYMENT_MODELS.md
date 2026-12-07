# Deployment Models — Public Cloud (SaaS), Private Cloud, Hybrid (on hold)

**Owner decision, 2026-12-07 (founder in this session):** Nexeo ships in **two deployment
strategies**, kept in parallel, **priced differently**:

1. **Public Cloud (SaaS)** — the shared multi-tenant platform. Built and live today.
2. **Private Cloud** — **built once, deployed as a COMPILED solution** to a dedicated single-client
   environment. **The client has access to that environment**, so the **source code must be secured
   by shipping compiled bytecode, never source** (§5). This is the edition this document builds.
3. **Hybrid — ON HOLD (founder, 2026-12-07)** — the client's database at the client; all Nexeo code
   and processing stay in our cloud. Assessed in §12; held, not built.

> "Private Cloud" (earlier called "Private Isolated Cloud") = one dedicated, **internet-connected**,
> single-client stack, on the client's own cloud OR a VPS we buy for them. Air-gapped is ruled out
> (§7 — the LLM is online). Because the client can reach the box, the compiled build is **mandatory**,
> not optional.

---

## 1. The two strategies side by side

| | **Public Cloud (SaaS) — built, live** | **Private Cloud — to build** |
|---|---|---|
| Who hosts | We do, one shared platform | One dedicated stack per client (their cloud or a VPS we buy); **we operate it** |
| Client access to the box | None | **Yes** — hence source must ship compiled (§5) |
| Data | Many clients, one DB, separated by `client_number` | One client only; their own database; data never mixes with anyone |
| Client's data worry | Answered by separation + encryption + contract | Answered by **physical isolation** — their data never leaves their instance |
| Our code worry | None (client never gets the code) | **Real** — client can reach the box; answered by the compiled build (§5) |
| Build | Continuous | **Build once** (our CI) → one compiled image → deploy to every private-cloud client |
| Updates | We deploy centrally | We push a new image tag; each instance pulls it |
| Licence enforcement | `clientLicense` DB row (safe — we hold the DB) | **Signed licence** (DB row is not enough — client controls the DB) |
| Billing | Per-seat monthly subscription | Per-seat **monthly** (higher) + one-time setup (see §6) |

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
2. **Compiled, hardened build — revised 2026-12-07** (see §5.1–§5.3).
3. **Build once, deploy many.** The compiled image is built in **our CI** (never on a client box),
   pushed to **our private registry**, and each private-cloud instance **pulls** it. The client
   receives a sealed image, never a build context or source. Updates = a new tag they pull.
4. **Value is in updates** — a copied image goes stale within weeks; only licensed instances pull
   improvements, and the signed licence (§4) stops an unlicensed copy.

### 5.0 Why bytenode alone is not enough

**Bytenode removes the source FILES; it does not hide the LOGIC.** Public tools already turn V8
bytecode (`.jsc`) back into readable high-level code: Check Point's **View8**, and **jscd** (Rust,
static parsing, no patched V8/Node needed). So bytenode is the **last** step of a layered pipeline,
not the protection on its own. Treat it as "no source files shipped", never "logic hidden".

### 5.1 Build pipeline, in order (our CI only)

1. **Bundle** (esbuild) — collapse the server into **one file**. Removes the module/folder structure,
   which would otherwise hand a reverse engineer a map of the system.
2. **Obfuscate the bundle before compiling** (`javascript-obfuscator`): identifier renaming, **string
   encoding**, control-flow flattening. A decompiler then recovers *obfuscated* code, not our clean
   code. **This step matters most:** without string encoding, string literals (prompts, SQL, route
   names) sit readable inside the `.jsc`. Apply to **our** code only, not `node_modules`; measure the
   runtime cost (control-flow flattening and string encoding add CPU/startup — tune per hot path).
3. **Compile with bytenode** — the last step, producing `.jsc`.
4. **Ship only the output.** The final image holds the `.jsc`, a **tiny loader**, the pinned Node
   runtime and production `node_modules` — **no `.js`, `.ts`, `.map`, `.git`, or tests**.

The **client (React)** cannot use bytenode (browsers run JS, not V8 bytecode). It is shipped as a
minified bundle; run the same `javascript-obfuscator` pass over **our** client code too. Accept that
the browser must receive runnable JS — keep real IP on the server, never in the client.

### 5.2 Hardening around the compiled build

- **Pin and ship our own Node runtime.** A `.jsc` only runs on the exact Node version it was built
  with, so bake that exact version into the image (we already ship `node:20-alpine`; pin the full
  patch version). Prefer a **current** Node: View8's ready-made disassemblers cover only Node 16/18's
  V8; other versions need a disassembler built from V8 sources for that exact version — extra work
  for an attacker, not a barrier.
- **Keep secrets out of the code.** API keys, DB passwords and **the licence private key** come from
  the environment / a secret store, never from constants. (Nexeo already reads keys from env and
  per-client config — T71 — so this holds; the licence **signing** key never ships at all, only the
  public key.)
- **Licence check inside the compiled code, in several places** — not in the plain-JS loader, which is
  readable and trivially edited (§4). Several independent checks so removing one is not enough.
- **Verify integrity at startup.** The app checks a **signed hash of its own `.jsc`**; a patched copy
  refuses to run.
- **Block debugging.** Exit if `--inspect`/`--inspect-brk` flags or an attached inspector are
  detected. A client with root can get around this, but it stops casual poking.
- **Move the real IP into a native module.** For the few functions that are our actual value, write
  them in **Rust (napi-rs)** or C++ as a Node addon, or compile to **WASM**. Native code is far harder
  to reverse than V8 bytecode. (Candidate list to be chosen — the reasoning step / scoring cores, not
  plumbing. Not every module; only the crown jewels.)

### 5.3 Limitations to plan for

- **`Function.prototype.toString` breaks** — bytenode swaps real source for dummy code, so anything
  that reads a function's own source fails. Some libraries do this internally. **Test the compiled
  build, not just the source** — the compiled image gets its own test pass before it ships.
- **Rebuild per Node version AND CPU architecture** (x64 vs arm64). A client on arm64 needs its own
  build; CI must produce one image per target.
- **The frontend cannot use bytenode** — server-side only (§5.1).

Honest residual: a determined expert with root on the box can still recover obfuscated logic. The
protection is the **stack** — contract + bundle + obfuscation + bytecode + native module for the
crown jewels + integrity/licence checks + we operate it + updates only from us. On a **VPS we buy** we
also hold host root (strongest); on the **client's own cloud** the client can reach the box, which is
why every layer above is mandatory there, not optional.

Dropped from scope (revisit only if a specific deal needs it): per-client watermark; short-lived
licence-tied registry credentials; code escrow.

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
| **P3a** | **Compiled pipeline** (§5.1): esbuild bundle → `javascript-obfuscator` (renaming, string encoding, control-flow flattening) → bytenode `.jsc` → slim image (`.jsc` + loader + pinned Node + prod deps only; no `.js/.ts/.map/.git/tests`). One image per CPU arch. **Test pass on the compiled image** (catches `Function.prototype.toString` breaks). CI builds once → private registry; compose variant that **pulls** (`image:`). | decided — layered pipeline |
| **P3b** | **Hardening** (§5.2): startup integrity check (signed hash of own `.jsc`), anti-debug (`--inspect`/inspector → exit), licence checks in several places inside compiled code (pairs with P2). | decided |
| **P3c** | **Crown jewels to native** (§5.2): the few functions that are our real value rewritten as a Rust (napi-rs) addon or WASM. | **founder picks which functions** |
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
- **2026-12-07 (two-strategy framing + compile method fixed)** — Founder: two strategies —
  **Public Cloud (SaaS, live)** and **Private Cloud** (build once, deploy a compiled solution to a
  dedicated environment the client can access; source secured). Locked: server compiled to **V8
  bytecode (level B, `bytenode`)**, built once in our CI, pushed to our private registry, each
  instance pulls the image. Because the client can reach the box, the compiled build is mandatory,
  not optional (§5). Terminology aligned: "Private Cloud" == the former "Private Isolated Cloud".
- **2026-12-07 (hardened pipeline)** — Founder supplied research: bytenode alone is the weakest link
  (View8, jscd decompile `.jsc`), so it is "no source files", not "logic hidden". §5 rewritten:
  bundle → obfuscate (string encoding matters most) → bytenode → ship output only; pinned Node; secrets
  never in code; licence checks inside compiled code in several places; signed self-hash at startup;
  anti-debug; crown-jewel functions to a Rust/WASM native module. Limitations recorded:
  `Function.prototype.toString` breaks (test the compiled build), rebuild per Node version + CPU arch,
  frontend cannot use bytenode. P3 split into P3a pipeline / P3b hardening / P3c native module.
- **2026-12-07 (client-held database idea)** — Founder asked: database at the client, Nexeo in our cloud.
  Assessed in §12: data still processed and partly copied in our cloud; needs per-client database routing
  across 120 models and 25 job files; internet latency on every query; inbound DB access at the client.
  Not recommended now; not decided, not built.
- **2026-12-07 (three strategies)** — Founder: three strategies — 1 Public Cloud (live), 2 Private Cloud
  (compiled image; building), 3 **Hybrid (DB at client, code in our cloud) — ON HOLD**.

## 11. Private Cloud deployment runbook (design, 2026-12-07; not built yet)

**Same compiled image everywhere.** Per customer only the machine, their `.env` (client number,
admin, DB password, encryption key, their own Google/LLM keys, URL) and their signed licence differ.
Their data stays on their machine; only the code image comes from our registry. One image per CPU
arch (x64 / arm64).

| | Client's private cloud (their AWS/Azure/GCP) | Client's own server (their data centre) | VPS we buy |
|---|---|---|---|
| Who has root | Client (+ us, granted) | Client (+ us via their VPN / jump server) | Only us (strongest) |
| Our access | SSH key, via their bastion if any | Their VPN / jump server | Direct |
| HTTPS | Their domain; their load balancer cert or Let's Encrypt | Their domain; their cert or Let's Encrypt | Their domain → our VPS; Let's Encrypt |
| Backups | Nightly DB dump to their storage (S3/Blob/GCS) | Nightly dump to a disk/share they name | Nightly dump to storage we hold for them |
| Infra cost | Client's cloud bill | Client's hardware | Ours, inside their monthly price |

**Client IT checklist:** Linux (Ubuntu 22.04/24.04), 4 vCPU / 16 GB / 100 GB SSD to start (estimate);
Docker; **outbound** internet to the LLM/Google, our registry and our licence server; **inbound 443** for
users and the apps; a domain name; access for our ops; their own Google/LLM keys.

**Steps (identical at every customer):** 1. check machine + install Docker → 2. log in to our registry
(per-customer credential), pull the image for their arch → 3. place `.env` + licence file (on their
machine only, never in our repo) → 4. `docker compose up -d` → 5. `provision-isolated.sh` (schema, tenant,
admin) → 6. HTTPS front → 7. hand-over: admin changes password; apps join with a start key, which carries
the instance URL (T71) → 8. checks: health, licence heartbeat, test login, test assistant question.

**Updates:** new tag → pull, migrate, restart. **Rollback:** previous tag. **Monitoring:** the monthly
licence heartbeat also reports alive + version; it carries no client data.

**Gaps to build (found while writing this):** HTTPS front proxy (stack serves plain HTTP 8080 today);
nightly backup job; gateway container (only for clients using NLC/NMC); Kubernetes/Helm only if a client
insists (standard = Docker Compose on one VM).

## 12. Strategy 3 — Hybrid: client-held database, Nexeo stays in our cloud (ON HOLD, founder 2026-12-07; NOT built)

Founder idea: keep the client's database on the client's side; all Nexeo functionality stays in our cloud.

**What it gives:** our source code never leaves our cloud (no compile/licence problem); one codebase and
one deploy for every client; the client's data **at rest** sits in their database.

**What it does not give:** the data still travels to our cloud and is processed there on every request —
the server reads it, sends it to the LLM from our servers, and keeps copies outside the database:
Redis cache (22 files use it), uploads on our disk, the vector store file (`src/pipeline/vectorStore.ts`),
Drive tokens (`src/services/driveService.ts`), WhatsApp sessions and logs. So the client gets "stored at
home", not "never leaves home". We can still see the data.

**What it costs to build (checked 2026-12-07):**
- Today there is ONE database for all clients: one Prisma client (`src/db/prisma.ts`), one `DATABASE_URL`,
  120 models, separated by `client_number`. This needs a database **per client, chosen on every request
  and every scheduled job** (25 files run scheduled work across all clients). That touches every query
  path, and a routing mistake would read one client's data from another's database.
- Every query crosses the internet: about 1 ms locally becomes about 20–80 ms (estimate). A Brain turn
  makes many queries, so replies slow by seconds; background jobs slow more.
- The client must open their database to our cloud (public port or VPN tunnel). Security teams usually
  refuse inbound database access; it is more exposure than a Private Cloud box.
- Their database or link down = their Nexeo down. We still need admin rights on their database to run
  each release's migrations, and the non-database copies above must move too.

**Founder ruling 2026-12-07:** kept as **strategy 3, Hybrid — ON HOLD**. Nothing is built for it.
**Assessment:** costs more to build than the remaining Private Cloud work and protects the client less. If a client asks only for "my data stored separately", the
cheaper answer is a **dedicated database per client in our cloud** (or in a region they pick) — it needs
the same per-client routing, so build that routing only when a paying client asks.
