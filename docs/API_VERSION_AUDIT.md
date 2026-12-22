# Quarterly Shopify API Version Audit Checklist

Shopify releases a new stable Admin API version every quarter (`YYYY-01`, `YYYY-04`, `YYYY-07`, `YYYY-10`) and supports each version for 12 months. Once a version is retired, Shopify **silently falls forward** to the oldest active version while still returning HTTP `200 OK`.

## 1. Detect Drift Early (SQL Check)

Run weekly (or trigger a Slack alert if count > 0):

```sql
SELECT shop_domain, workflow_name, expected_version, returned_version, checked_at
FROM sync_ops.shopify_api_version_audit
WHERE is_drifted = TRUE
  AND checked_at >= NOW() - INTERVAL '7 days'
ORDER BY checked_at DESC;
```

## 2. Quarterly Upgrade Runbook (Zero-Downtime)

1. Review the Shopify Developer Changelog for the target quarterly version (e.g., `2027-01`).
2. Update `SHOPIFY_API_VERSION` in **`.env.staging`** first — never directly in production.
3. Restart the staging stack (`docker compose -p lowpass-staging ... up -d`) and run a full pagination sync + sample webhook test against the Shopify Development Store.
4. Inspect `sync_ops.shopify_sync_dead_letter` for any newly introduced `GRAPHQL_200_ERRORS` or `GRAPHQL_200_USER_ERRORS` caused by removed or renamed fields.
5. Once Staging runs clean with zero drift and zero DLQ inserts, promote `SHOPIFY_API_VERSION` to Production `.env` and roll the workers.
