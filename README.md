# shopify-graphql-n8n-production-starter

Production-grade **self-hosted n8n (Queue Mode)** + **Shopify Admin GraphQL** starter built for Shopify, e-commerce, and automation agencies tired of silent workflow failures.

> **Why this repo exists:** Most low-code Shopify automations work on Day 1 in a demo, then quietly corrupt inventory or drop orders in production when Shopify sunsets a REST endpoint, returns `200 OK` with embedded GraphQL `userErrors`, retries a webhook twice, or throttles a burst sync. This blueprint packages the exact defensive architecture required to run Shopify integrations reliably in production.

---

## Why Low-Code Shopify Integrations Fail Silently

| Production Failure Mode | What Default No-Code Setups Do | How This Starter Prevents It |
|---|---|---|
| **2026 Rotating Admin Tokens** | Legacy tutorials hardcode static `shpat_` tokens that fail on new 2026 Shopify Dev Dashboard apps. | Exchanges `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` via `client_credentials` grant once per sync run (with legacy token fallback). |
| **Shopify Silent Fall-Forward** | Retired REST/API versions silently route to the oldest active version with `200 OK` while dropped fields turn `null`. | Compares `X-Shopify-API-Version` response header against pinned `SHOPIFY_API_VERSION` (`2026-10`) and writes drift records to `sync_ops.shopify_api_version_audit`. |
| **GraphQL `200 OK` Silent Errors** | HTTP Request node sees `200 OK` and continues even when `body.errors` or `userErrors` failed the mutation. | Explicit guard inspects both top-level `errors` and nested `userErrors`, routing failed payloads to a replayable Dead-Letter Queue (DLQ). |
| **Duplicate Webhook Deliveries** | Shopify's at-least-once delivery fires the same order twice, creating duplicate ERP/Airtable rows. | Timing-safe HMAC-SHA256 verification + Postgres `UNIQUE (shop_domain, webhook_id)` lock absorbs duplicates cleanly with `200 OK`. |
| **429 Rate-Limit Cascades** | Burst cursor loops slam Shopify until jobs fail mid-batch. | Inspects `extensions.cost.throttleStatus` and sleeps proactively before the query cost bucket runs dry. |
| **Testing on Live Client Stores** | Edits made directly in production corrupt live orders or leak tokens into Slack alerts. | Dedicated `docker-compose.staging.yml` override (separate DB, encryption key, ports, dev store) + automatic token redaction in Slack alerts. |

---

## Architecture

```mermaid
flowchart LR
    Shopify["Shopify Store\n(Webhooks & Admin GraphQL)"] -->|"HTTPS /webhook/*"| Caddy["Reverse Proxy\n(Caddy / TLS)"]
    Caddy --> Webhook["n8n-webhook\n(Queue Ingress)"]
    Webhook --> Redis["Redis 7\n(Bull Queue)"]
    Redis --> Worker["n8n-worker\n(Concurrency Pool)"]
    Main["n8n-main\n(Admin UI / Scheduler)"] --> Redis

    Worker -->|"Idempotency Lock & DLQ\n(FOR UPDATE SKIP LOCKED)"| PG["PostgreSQL 16\n(n8n + sync_ops schema)"]
    Worker -->|"Raw GraphQL POST\n+ Cost Backoff"| Shopify
    Worker -->|"Sanitized Error Blocks"| Slack["Slack Alert Channel"]
```

---

## What's Inside

```text
.
├── docker-compose.yml                         # Production n8n Queue Mode (main + worker + webhook + Postgres + Redis)
├── docker-compose.staging.yml                 # Isolated staging override (ports 15678/15679, separate DB & secrets)
├── .env.example / .env.staging.example        # Clean environment templates (zero hardcoded secrets)
├── infra/
│   ├── init-db/01_sync_ledger.sql             # Idempotency ledger, DLQ, API version drift audit, cursor checkpoints
│   └── Caddyfile.example                      # TLS reverse proxy splitting /webhook/* from Admin UI
├── workflows/
│   ├── 01_shopify_webhook_idempotent_ingest.json   # Raw-body HMAC-SHA256 + Postgres dedup lock
│   ├── 02_shopify_graphql_cursor_sync.json         # Raw GraphQL cursor loop + silent-error & cost-throttle guard
│   ├── 03_global_error_slack_alert.json            # Global Error Trigger + token redaction + Slack Block Kit alert
│   └── 04_dlq_replay_worker.json                   # Concurrency-safe DLQ replay (FOR UPDATE SKIP LOCKED + capped backoff)
├── src/shopify-guards.mjs                     # Reusable pure-JS guard module (HMAC, drift, cost backoff, cursor loop)
├── tests/verify-guards.mjs                    # Zero-dependency Node 20+ unit tests for all defensive guards
├── scripts/
│   ├── validate-workflows.mjs                 # Static integrity & secret-leak validator for all n8n JSON blueprints
│   └── live-sandbox-smoke.mjs                 # Live Shopify 2026-10 GraphQL + client_credentials smoke test
└── docs/
    ├── API_VERSION_AUDIT.md                   # Quarterly Shopify API upgrade & fall-forward checklist
    └── AGENCY_HANDOFF_TEMPLATE.md             # Client/account-manager handoff template
```

---

## Quickstart (Staging First — Never Test in Production)

### 1. Run Local Guard & Workflow Validation (Zero Installs, Node >= 20)

```bash
npm test
```

This verifies:
- Timing-safe Shopify webhook HMAC verification (valid + tampered payload tests)
- Silent `200 OK` GraphQL `errors` / `userErrors` interception
- `X-Shopify-API-Version` silent fall-forward drift detection
- Proactive GraphQL cost-bucket backoff calculation & multi-page cursor pagination
- Secret redaction before Slack alerting
- Structural integrity, zero deprecated REST Shopify nodes, and zero hardcoded secrets across all 4 n8n JSON blueprints

### 2. Run a Live Smoke Check Against Your Shopify Dev Store

```bash
cp .env.staging.example .env.staging
# Fill in SHOPIFY_SHOP_DOMAIN, SHOPIFY_CLIENT_ID, and SHOPIFY_CLIENT_SECRET in .env.staging
# (from Shopify Dev Dashboard -> App -> Settings -> Credentials)

npm run smoke:live
```

This exchanges a real 24h Admin API token via `client_credentials`, executes a `2026-10` Admin GraphQL query, verifies zero `X-Shopify-API-Version` drift, reports your GraphQL cost bucket, and self-checks Webhook HMAC-SHA256 signing.

### 3. Boot an Isolated Staging Stack

```bash
docker compose -p lowpass-staging \
  -f docker-compose.yml \
  -f docker-compose.staging.yml \
  --env-file .env.staging up -d
```

- Staging Admin UI: `http://127.0.0.1:15678`
- Staging Webhook Ingress: `http://127.0.0.1:15679/webhook/shopify/orders-create`
- Postgres automatically initializes the `sync_ops` schema (`shopify_webhook_ledger`, `shopify_sync_dead_letter`, `shopify_api_version_audit`, `shopify_sync_checkpoints`) on first boot.

### 4. Import Blueprints into n8n

1. In n8n, create a PostgreSQL credential named **`Postgres Sync Ops`** pointing to `postgres:5432`.
2. Import all 4 JSON files from `workflows/` (they ship inactive by default).
3. Bind your Postgres credential to the Postgres nodes and verify `03 · Global Error Handler — Structured Slack Alert` is linked under **Workflow Settings → Error Workflow** on workflows `01`, `02`, and `04`.
4. Activate in Staging against a Shopify Development Store before promoting to Production (`docker compose --env-file .env up -d`).

---

## Production Operations & Agency Handoff

- **Quarterly Shopify API Sunsets:** Follow [docs/API_VERSION_AUDIT.md](docs/API_VERSION_AUDIT.md) to monitor `sync_ops.shopify_api_version_audit` and upgrade pinned versions cleanly before fall-forward occurs.
- **Account Manager Handoff:** Copy [docs/AGENCY_HANDOFF_TEMPLATE.md](docs/AGENCY_HANDOFF_TEMPLATE.md) when handing a finished workflow back to an agency team so non-technical PMs know where credentials live, what alerts mean, and how to replay failed events.

---

## About

Maintained by **Leo ([Lowpass](https://github.com/lowpass-dev))** — async, white-label backend & n8n infrastructure architect partnering quietly behind Shopify and automation agencies.  
Questions or overflow engineering inquiries: `lowpassdev@gmail.com`
