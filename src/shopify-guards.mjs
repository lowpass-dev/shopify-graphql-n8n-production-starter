import crypto from 'node:crypto';

/**
 * Normalize HTTP headers to lowercase keys.
 * @param {Record<string, string>} headers
 * @returns {Record<string, string>}
 */
export function normalizeHeaders(headers = {}) {
  return Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v ?? '')])
  );
}

/**
 * Constant-time Shopify Webhook HMAC-SHA256 verification against raw bytes.
 * Note: For 2026 Dev Dashboard apps, pass SHOPIFY_WEBHOOK_SECRET || SHOPIFY_CLIENT_SECRET.
 * @param {Buffer|string} rawBody
 * @param {string} hmacHeader - X-Shopify-Hmac-Sha256 header value
 * @param {string} secret - Shopify webhook signing secret or app client secret
 * @returns {boolean}
 */
export function verifyShopifyWebhookHmac(rawBody, hmacHeader, secret) {
  if (!secret || !hmacHeader) return false;
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const computed = crypto.createHmac('sha256', secret).update(buf).digest('base64');
  const expectedBuf = Buffer.from(computed, 'utf8');
  const actualBuf = Buffer.from(String(hmacHeader), 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Redacts Shopify tokens, client secrets, and Bearer credentials before logging or Slack alerting.
 * @param {string} message
 * @returns {string}
 */
export function sanitizeErrorMessage(message) {
  return String(message || '')
    .replace(/shpat_[A-Za-z0-9_\-]+/g, 'shpat_[REDACTED]')
    .replace(/shpca_[A-Za-z0-9_\-]+/g, 'shpca_[REDACTED]')
    .replace(/shpss_[A-Za-z0-9_\-]+/g, 'shpss_[REDACTED]')
    .replace(/whsec_[A-Za-z0-9_\-]+/g, 'whsec_[REDACTED]')
    .replace(/(client_secret\s*[:=]\s*)([^\s&"',}]+)/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [REDACTED]')
    .slice(0, 600);
}

/**
 * Exchanges Shopify 2026 Dev Dashboard Client ID + Client Secret for a short-lived
 * Admin API access token via OAuth client_credentials grant (valid ~24h).
 */
export async function requestShopifyClientCredentialsToken({
  shopDomain,
  clientId,
  clientSecret,
  fetchImpl = globalThis.fetch,
}) {
  if (!shopDomain || !clientId || !clientSecret) {
    throw new Error('Missing shopDomain, clientId, or clientSecret for Shopify client_credentials grant');
  }

  const cleanDomain = shopDomain.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const url = `https://${cleanDomain}/admin/oauth/access_token`;
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
  });

  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: form.toString(),
  });

  const rawText = await resp.text();
  if (!resp.ok) {
    throw new Error(
      `Shopify client_credentials exchange failed (HTTP ${resp.status}): ${sanitizeErrorMessage(rawText)}`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Shopify client_credentials returned non-JSON body: ${sanitizeErrorMessage(rawText)}`);
  }

  if (!parsed?.access_token) {
    throw new Error('Shopify client_credentials response missing access_token');
  }

  return {
    accessToken: parsed.access_token,
    scope: parsed.scope || '',
    expiresIn: typeof parsed.expires_in === 'number' ? parsed.expires_in : null,
  };
}

/**
 * Inspects a Shopify Admin GraphQL response to catch:
 * 1) Silent fall-forward API version drift (X-Shopify-API-Version mismatch)
 * 2) HTTP 200 OK payloads containing top-level `errors` or nested `userErrors`
 * 3) Proactive throttle backoff based on GraphQL query cost bucket
 */
export function inspectShopifyGraphQLResponse({
  statusCode = 200,
  headers = {},
  body = {},
  expectedVersion = '2026-10',
  minAvailableCost = 200,
  targetAvailableCost = 250,
}) {
  const normHeaders = normalizeHeaders(headers);
  const parsedBody = typeof body === 'string' ? JSON.parse(body || '{}') : (body || {});

  const returnedVersion = normHeaders['x-shopify-api-version'] || 'unknown';
  const isVersionDrifted =
    returnedVersion !== 'unknown' && returnedVersion !== expectedVersion;

  const topErrors = Array.isArray(parsedBody.errors) ? parsedBody.errors : [];
  const userErrors = [];
  for (const fieldValue of Object.values(parsedBody.data || {})) {
    if (fieldValue && Array.isArray(fieldValue.userErrors) && fieldValue.userErrors.length > 0) {
      userErrors.push(...fieldValue.userErrors);
    }
  }

  const hasFailure = statusCode >= 400 || topErrors.length > 0 || userErrors.length > 0;
  let errorType = null;
  if (statusCode === 429) {
    errorType = 'RATE_LIMIT_EXHAUSTED';
  } else if (statusCode >= 400) {
    errorType = 'DOWNSTREAM_SYNC_ERROR';
  } else if (topErrors.length > 0) {
    errorType = 'GRAPHQL_200_ERRORS';
  } else if (userErrors.length > 0) {
    errorType = 'GRAPHQL_200_USER_ERRORS';
  } else if (isVersionDrifted) {
    errorType = 'API_VERSION_DRIFT';
  }

  const throttle = parsedBody.extensions?.cost?.throttleStatus || null;
  let suggestedWaitMs = 0;
  if (throttle && typeof throttle.currentlyAvailable === 'number' && throttle.restoreRate > 0) {
    if (throttle.currentlyAvailable < minAvailableCost) {
      const needed = Math.max(0, targetAvailableCost - throttle.currentlyAvailable);
      suggestedWaitMs = Math.ceil((needed / throttle.restoreRate) * 1000);
    }
  }

  return {
    statusCode,
    expectedVersion,
    returnedVersion,
    isVersionDrifted,
    hasFailure,
    errorType,
    topErrors,
    userErrors,
    suggestedWaitMs,
    throttle,
    data: parsedBody.data || null,
  };
}

/**
 * Paginates a Shopify Admin GraphQL connection cleanly using cursor pagination
 * with an explicit page cap and proactive throttle sleep hook.
 */
export async function paginateShopifyGraphQL({
  fetchPage,
  extractConnection,
  expectedVersion = '2026-10',
  maxPages = 25,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const items = [];
  const versionDriftEvents = [];
  let cursor = null;
  let pagesFetched = 0;

  while (pagesFetched < maxPages) {
    const rawResp = await fetchPage(cursor);
    const inspected = inspectShopifyGraphQLResponse({
      ...rawResp,
      expectedVersion,
    });
    pagesFetched += 1;

    if (inspected.isVersionDrifted) {
      versionDriftEvents.push({
        page: pagesFetched,
        expectedVersion: inspected.expectedVersion,
        returnedVersion: inspected.returnedVersion,
      });
    }

    if (inspected.hasFailure) {
      const err = new Error(`Shopify GraphQL sync failed (${inspected.errorType}) on page ${pagesFetched}`);
      err.details = inspected;
      throw err;
    }

    const conn = extractConnection(inspected.data);
    const edges = conn?.edges || [];
    for (const edge of edges) {
      items.push(edge.node);
    }

    const hasNextPage = Boolean(conn?.pageInfo?.hasNextPage);
    cursor = conn?.pageInfo?.endCursor || null;

    if (!hasNextPage || !cursor) {
      break;
    }

    if (inspected.suggestedWaitMs > 0) {
      await sleep(inspected.suggestedWaitMs);
    }
  }

  return {
    items,
    pagesFetched,
    lastCursor: cursor,
    versionDriftEvents,
  };
}
