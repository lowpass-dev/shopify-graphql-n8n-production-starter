import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  verifyShopifyWebhookHmac,
  requestShopifyClientCredentialsToken,
  inspectShopifyGraphQLResponse,
  sanitizeErrorMessage,
  paginateShopifyGraphQL,
} from '../src/shopify-guards.mjs';

test('verifyShopifyWebhookHmac accepts valid raw payload and rejects tampered bytes', () => {
  const secret = 'shpss_test_client_secret_123';
  const rawBody = Buffer.from(JSON.stringify({ id: 9001, name: '#1001', total_price: '129.00' }), 'utf8');
  const validHmac = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');

  assert.equal(verifyShopifyWebhookHmac(rawBody, validHmac, secret), true);

  const tamperedBody = Buffer.from(JSON.stringify({ id: 9001, name: '#1001', total_price: '0.01' }), 'utf8');
  assert.equal(verifyShopifyWebhookHmac(tamperedBody, validHmac, secret), false);
  assert.equal(verifyShopifyWebhookHmac(rawBody, 'short', secret), false);
  assert.equal(verifyShopifyWebhookHmac(rawBody, validHmac, ''), false);
});

test('requestShopifyClientCredentialsToken exchanges Dev Dashboard credentials and redacts secrets on error', async () => {
  const mockOkFetch = async (url, opts) => {
    assert.equal(url, 'https://sandbox.myshopify.com/admin/oauth/access_token');
    assert.equal(opts.method, 'POST');
    assert.ok(opts.body.includes('grant_type=client_credentials'));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ access_token: 'shpat_ephemeral_24h', scope: 'read_orders', expires_in: 86399 }),
    };
  };

  const token = await requestShopifyClientCredentialsToken({
    shopDomain: 'sandbox.myshopify.com',
    clientId: 'cid_123',
    clientSecret: 'shpss_super_secret_value',
    fetchImpl: mockOkFetch,
  });
  assert.equal(token.accessToken, 'shpat_ephemeral_24h');
  assert.equal(token.scope, 'read_orders');
  assert.equal(token.expiresIn, 86399);

  const mockFailFetch = async () => ({
    ok: false,
    status: 401,
    text: async () => 'invalid client_secret=shpss_super_secret_value',
  });

  await assert.rejects(
    () =>
      requestShopifyClientCredentialsToken({
        shopDomain: 'sandbox.myshopify.com',
        clientId: 'cid_123',
        clientSecret: 'shpss_super_secret_value',
        fetchImpl: mockFailFetch,
      }),
    (err) => {
      assert.ok(err.message.includes('HTTP 401'));
      assert.ok(!err.message.includes('shpss_super_secret_value'));
      return true;
    }
  );
});

test('inspectShopifyGraphQLResponse catches silent 200 OK top-level errors and userErrors', () => {
  const topErrResp = inspectShopifyGraphQLResponse({
    statusCode: 200,
    headers: { 'X-Shopify-API-Version': '2026-10' },
    body: { errors: [{ message: 'Access denied for orders field.' }] },
    expectedVersion: '2026-10',
  });
  assert.equal(topErrResp.hasFailure, true);
  assert.equal(topErrResp.errorType, 'GRAPHQL_200_ERRORS');
  assert.equal(topErrResp.isVersionDrifted, false);

  const userErrResp = inspectShopifyGraphQLResponse({
    statusCode: 200,
    headers: { 'X-Shopify-API-Version': '2026-10' },
    body: {
      data: {
        orderUpdate: {
          order: null,
          userErrors: [{ field: ['tags'], message: 'Invalid tag syntax' }],
        },
      },
    },
    expectedVersion: '2026-10',
  });
  assert.equal(userErrResp.hasFailure, true);
  assert.equal(userErrResp.errorType, 'GRAPHQL_200_USER_ERRORS');
  assert.equal(userErrResp.userErrors.length, 1);
});

test('inspectShopifyGraphQLResponse detects Shopify silent fall-forward API version drift', () => {
  const drifted = inspectShopifyGraphQLResponse({
    statusCode: 200,
    headers: { 'x-shopify-api-version': '2026-10' },
    body: { data: { orders: { edges: [], pageInfo: { hasNextPage: false } } } },
    expectedVersion: '2025-07',
  });
  assert.equal(drifted.hasFailure, false);
  assert.equal(drifted.isVersionDrifted, true);
  assert.equal(drifted.errorType, 'API_VERSION_DRIFT');
});

test('inspectShopifyGraphQLResponse calculates proactive throttle wait before hitting 429', () => {
  const lowBucket = inspectShopifyGraphQLResponse({
    statusCode: 200,
    headers: { 'X-Shopify-API-Version': '2026-10' },
    body: {
      data: { orders: { edges: [] } },
      extensions: {
        cost: {
          throttleStatus: {
            maximumAvailable: 2000,
            currentlyAvailable: 100,
            restoreRate: 100,
          },
        },
      },
    },
    expectedVersion: '2026-10',
  });
  // Needs (250 - 100) / 100 = 1.5s = 1500ms
  assert.equal(lowBucket.suggestedWaitMs, 1500);
});

test('sanitizeErrorMessage redacts Shopify tokens, client secrets, and Bearer headers', () => {
  const dirty =
    'Request failed with shpat_1234567890abcdef shpss_secret999 client_secret=rawsecret123 and Authorization: Bearer eyJhbGci.payload.sig';
  const clean = sanitizeErrorMessage(dirty);
  assert.ok(!clean.includes('shpat_1234567890abcdef'));
  assert.ok(!clean.includes('shpss_secret999'));
  assert.ok(!clean.includes('rawsecret123'));
  assert.ok(!clean.includes('eyJhbGci.payload.sig'));
  assert.ok(clean.includes('shpat_[REDACTED]'));
  assert.ok(clean.includes('shpss_[REDACTED]'));
  assert.ok(clean.includes('Bearer [REDACTED]'));
});

test('paginateShopifyGraphQL loops cursor pages cleanly and triggers proactive backoff sleep', async () => {
  const pages = [
    {
      statusCode: 200,
      headers: { 'X-Shopify-API-Version': '2026-10' },
      body: {
        data: {
          orders: {
            edges: [
              { cursor: 'c1', node: { id: 'gid://shopify/Order/1', name: '#1001' } },
              { cursor: 'c2', node: { id: 'gid://shopify/Order/2', name: '#1002' } },
            ],
            pageInfo: { hasNextPage: true, endCursor: 'c2' },
          },
        },
        extensions: {
          cost: {
            throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 150, restoreRate: 100 },
          },
        },
      },
    },
    {
      statusCode: 200,
      headers: { 'X-Shopify-API-Version': '2026-10' },
      body: {
        data: {
          orders: {
            edges: [
              { cursor: 'c3', node: { id: 'gid://shopify/Order/3', name: '#1003' } },
            ],
            pageInfo: { hasNextPage: false, endCursor: 'c3' },
          },
        },
        extensions: {
          cost: {
            throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1800, restoreRate: 100 },
          },
        },
      },
    },
  ];

  const sleepCalls = [];
  let idx = 0;
  const result = await paginateShopifyGraphQL({
    expectedVersion: '2026-10',
    fetchPage: async (cursor) => {
      if (idx === 0) assert.equal(cursor, null);
      if (idx === 1) assert.equal(cursor, 'c2');
      return pages[idx++];
    },
    extractConnection: (data) => data.orders,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
  });

  assert.equal(result.pagesFetched, 2);
  assert.equal(result.items.length, 3);
  assert.equal(result.lastCursor, 'c3');
  assert.deepEqual(sleepCalls, [1000]);
  assert.equal(result.versionDriftEvents.length, 0);
});
