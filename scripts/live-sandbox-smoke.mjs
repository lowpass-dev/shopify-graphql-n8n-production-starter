import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  requestShopifyClientCredentialsToken,
  inspectShopifyGraphQLResponse,
  verifyShopifyWebhookHmac,
} from '../src/shopify-guards.mjs';

/**
 * Minimal .env parser (zero external dependencies).
 */
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const out = {};
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

async function main() {
  const envFile = process.env.ENV_FILE || '.env.staging';
  const fileEnv = loadEnvFile(path.resolve(envFile));
  const env = { ...fileEnv, ...process.env };

  const shopDomain = env.SHOPIFY_SHOP_DOMAIN;
  const expectedVersion = env.SHOPIFY_API_VERSION || '2026-10';
  const clientId = env.SHOPIFY_CLIENT_ID;
  const clientSecret = env.SHOPIFY_CLIENT_SECRET;
  const legacyToken = env.SHOPIFY_ADMIN_TOKEN;
  const webhookSecret = env.SHOPIFY_WEBHOOK_SECRET || clientSecret;

  if (!shopDomain || shopDomain.includes('dev-sandbox-store')) {
    console.error(`Error: Please copy .env.staging.example to ${envFile} and set SHOPIFY_SHOP_DOMAIN.`);
    process.exit(1);
  }

  let accessToken = legacyToken;
  if (!accessToken) {
    if (!clientId || !clientSecret || clientSecret.includes('replace_with')) {
      console.error(
        `Error: Set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET (or legacy SHOPIFY_ADMIN_TOKEN) in ${envFile}.`
      );
      process.exit(1);
    }
    console.log(`[1/3] Exchanging 2026 Dev Dashboard client_credentials token for ${shopDomain}...`);
    const tokenRes = await requestShopifyClientCredentialsToken({
      shopDomain,
      clientId,
      clientSecret,
    });
    accessToken = tokenRes.accessToken;
    console.log(
      `      OK — received ephemeral Admin API token (scopes: ${tokenRes.scope || 'n/a'}, expires_in: ${tokenRes.expiresIn ?? 'n/a'}s)`
    );
  } else {
    console.log(`[1/3] Using static SHOPIFY_ADMIN_TOKEN for ${shopDomain}...`);
  }

  const graphqlUrl = `https://${shopDomain}/admin/api/${expectedVersion}/graphql.json`;
  const query = `
    query LiveSmokeCheck {
      shop { name myshopifyDomain plan { displayName } }
      products(first: 5) {
        edges { node { id title status } }
        pageInfo { hasNextPage endCursor }
      }
      orders(first: 5, sortKey: UPDATED_AT, reverse: true) {
        edges { node { id name displayFinancialStatus totalPriceSet { shopMoney { amount currencyCode } } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  `;

  console.log(`[2/3] Querying Shopify Admin GraphQL (${expectedVersion})...`);
  const resp = await fetch(graphqlUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': accessToken,
    },
    body: JSON.stringify({ query }),
  });

  const headersObj = Object.fromEntries(resp.headers.entries());
  const rawBody = await resp.text();
  const guarded = inspectShopifyGraphQLResponse({
    statusCode: resp.status,
    headers: headersObj,
    body: rawBody,
    expectedVersion,
  });

  if (guarded.hasFailure) {
    console.error(`      FAIL (${guarded.errorType}):`, JSON.stringify({ topErrors: guarded.topErrors, userErrors: guarded.userErrors }));
    process.exit(1);
  }

  console.log(`      Shop: ${guarded.data?.shop?.name} (${guarded.data?.shop?.myshopifyDomain}) — Plan: ${guarded.data?.shop?.plan?.displayName}`);
  console.log(`      API Version Audit: expected=${guarded.expectedVersion}, returned=${guarded.returnedVersion}, drifted=${guarded.isVersionDrifted}`);
  if (guarded.throttle) {
    console.log(
      `      GraphQL Cost Bucket: ${guarded.throttle.currentlyAvailable}/${guarded.throttle.maximumAvailable} (restoreRate=${guarded.throttle.restoreRate}/s, suggestedWaitMs=${guarded.suggestedWaitMs})`
    );
  }
  console.log(`      Sample Products fetched: ${guarded.data?.products?.edges?.length ?? 0}`);
  console.log(`      Sample Orders fetched:   ${guarded.data?.orders?.edges?.length ?? 0}`);

  console.log('[3/3] Self-checking Webhook HMAC-SHA256 verification...');
  if (webhookSecret && !webhookSecret.includes('replace_with')) {
    const sampleRaw = Buffer.from(JSON.stringify({ id: 1001, name: '#SMOKE' }), 'utf8');
    const sig = crypto.createHmac('sha256', webhookSecret).update(sampleRaw).digest('base64');
    const ok = verifyShopifyWebhookHmac(sampleRaw, sig, webhookSecret);
    console.log(`      HMAC timingSafeEqual self-check: ${ok ? 'PASS' : 'FAIL'}`);
    if (!ok) process.exit(1);
  } else {
    console.log('      Skipped (no webhook/client secret configured)');
  }

  console.log('\nLive sandbox smoke check passed cleanly.');
}

main().catch((err) => {
  console.error('Smoke test failed:', err.message);
  process.exit(1);
});
