# Agency Client Handoff Sheet (Template)

> Copy this sheet into your agency's Notion / ClickUp / Linear ticket upon delivering a staging-verified workflow. Written so non-technical account managers can answer client questions without pinging engineering.

---

## 1. Workflow Summary
- **Client Store:** `<store.myshopify.com>`
- **Environment:** `Staging` / `Production`
- **Pinned Shopify API Version:** `2026-10`
- **Next Scheduled API Review:** `<YYYY-MM-DD>`

## 2. What Runs & When
| Workflow | Trigger | Downstream Target | Failure Behavior |
|---|---|---|---|
| `01 · Shopify Webhook Ingest` | Real-time (`orders/create`) | Postgres Ledger → `<ERP / Airtable>` | Duplicate deliveries ignored (`200 OK`); invalid HMAC rejected (`401`); failures logged to DLQ + Slack alert |
| `02 · Shopify Raw GraphQL Sync` | Every 15 min | Checkpoint Cursor → `<ERP / Airtable>` | Catches `200 OK` GraphQL errors, logs API drift, sleeps proactively on low cost bucket |
| `03 · Global Error Handler` | On any workflow failure | Slack `#ops-alerts` | Redacts tokens and posts execution deep-link |
| `04 · DLQ Replay Worker` | Every 10 min | `sync_ops.shopify_sync_dead_letter` | Retries failed payloads up to 5 times with exponential backoff |

## 3. Where Credentials Live (Zero Hardcoded Secrets)
- All tokens (`SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, optional `SHOPIFY_ADMIN_TOKEN`, `SLACK_ALERT_WEBHOOK_URL`) are injected via environment variables or n8n's encrypted credential store.
- **Credential Rotation:** Update the secret in `.env`, recreate containers (`docker compose up -d`), and trigger one staging test event.

## 4. How to Inspect & Replay a Failed Event
1. Click the **Open Execution** link in the Slack alert to inspect the failed node.
2. Check pending/exhausted dead-letter rows:
   ```sql
   SELECT id, source_key, error_type, error_summary, replay_status, replay_attempts
   FROM sync_ops.shopify_sync_dead_letter
   ORDER BY created_at DESC
   LIMIT 20;
   ```
3. After fixing a downstream outage or bad SKU mapping, reset an exhausted row to replay on the next 10-minute cycle:
   ```sql
   UPDATE sync_ops.shopify_sync_dead_letter
   SET replay_status = 'pending', replay_attempts = 0, next_retry_at = NOW()
   WHERE id = <ROW_ID>;
   ```
