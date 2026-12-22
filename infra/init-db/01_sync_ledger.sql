-- ============================================================================
-- Lowpass Production Sync Ledger, Dead-Letter Queue & API Version Drift Audit
-- Automatically initialized inside PostgreSQL on first boot.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS sync_ops;

-- 1. Idempotency Ledger for Shopify Webhooks
-- Shopify guarantees at-least-once delivery; duplicate deliveries MUST be
-- absorbed cleanly without double-writing downstream ERPs or Airtable.
CREATE TABLE IF NOT EXISTS sync_ops.shopify_webhook_ledger (
    id              BIGSERIAL PRIMARY KEY,
    shop_domain     TEXT        NOT NULL,
    webhook_id      TEXT        NOT NULL, -- X-Shopify-Webhook-Id header
    topic           TEXT        NOT NULL, -- X-Shopify-Topic header
    api_version     TEXT,                 -- X-Shopify-API-Version header
    payload_sha256  TEXT        NOT NULL,
    status          TEXT        NOT NULL DEFAULT 'processing'
                                CHECK (status IN ('processing', 'succeeded', 'failed')),
    attempts        INTEGER     NOT NULL DEFAULT 1,
    last_error      TEXT,
    received_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at    TIMESTAMPTZ,
    CONSTRAINT uq_shopify_webhook_dedup UNIQUE (shop_domain, webhook_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_ledger_status_time
    ON sync_ops.shopify_webhook_ledger (status, received_at DESC);

-- 2. Dead-Letter Queue (DLQ) for Replayable Failures
-- Captures GraphQL 200 OK userErrors, exhausted 429 retries, downstream 422s,
-- or version-drift blocks so no order/inventory event is ever silently lost.
CREATE TABLE IF NOT EXISTS sync_ops.shopify_sync_dead_letter (
    id              BIGSERIAL PRIMARY KEY,
    environment     TEXT        NOT NULL DEFAULT 'production',
    shop_domain     TEXT        NOT NULL,
    workflow_name   TEXT        NOT NULL,
    source_key      TEXT        NOT NULL, -- webhook_id, order_gid, or cursor batch id
    error_type      TEXT        NOT NULL
                                CHECK (error_type IN (
                                    'HMAC_INVALID',
                                    'GRAPHQL_200_ERRORS',
                                    'GRAPHQL_200_USER_ERRORS',
                                    'API_VERSION_DRIFT',
                                    'RATE_LIMIT_EXHAUSTED',
                                    'DOWNSTREAM_SYNC_ERROR',
                                    'UNEXPECTED_ERROR'
                                )),
    error_summary   TEXT        NOT NULL,
    raw_payload     JSONB       NOT NULL,
    replay_status   TEXT        NOT NULL DEFAULT 'pending'
                                CHECK (replay_status IN ('pending', 'replaying', 'replayed', 'exhausted')),
    replay_attempts INTEGER     NOT NULL DEFAULT 0,
    max_attempts    INTEGER     NOT NULL DEFAULT 5,
    next_retry_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    replayed_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_dlq_pending_retry
    ON sync_ops.shopify_sync_dead_letter (replay_status, next_retry_at)
    WHERE replay_status = 'pending';

-- 3. Shopify API Version Drift Audit (Silent Fall-Forward Detector)
-- Shopify silently routes retired API versions to the oldest active version
-- while still returning HTTP 200 OK. Recording mismatches catches schema drift early.
CREATE TABLE IF NOT EXISTS sync_ops.shopify_api_version_audit (
    id                BIGSERIAL PRIMARY KEY,
    shop_domain       TEXT        NOT NULL,
    workflow_name     TEXT        NOT NULL,
    expected_version  TEXT        NOT NULL,
    returned_version  TEXT        NOT NULL,
    is_drifted        BOOLEAN     NOT NULL,
    checked_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_api_version_drift_recent
    ON sync_ops.shopify_api_version_audit (is_drifted, checked_at DESC);

-- 4. GraphQL Cursor Checkpoint Store
-- Allows scheduled incremental syncs to resume cleanly after restarts or throttling.
CREATE TABLE IF NOT EXISTS sync_ops.shopify_sync_checkpoints (
    sync_name       TEXT        PRIMARY KEY,
    shop_domain     TEXT        NOT NULL,
    last_cursor     TEXT,
    last_synced_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    records_synced  BIGINT      NOT NULL DEFAULT 0,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
