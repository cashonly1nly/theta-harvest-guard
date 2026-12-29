// Bind-by-receipt helper for predicted-options-all-week-01 (Node 22+, stdlib only).
// Computes the deterministic mf1:<base32> nonce, places one far-below-touch
// resting BTC-USD limit buy (asset_class "crypto", qty "0.0001", limit "1",
// gtc — never fills, so it adds no out-of-class fill), and writes
// PREDICTED.json { handle, order, receipt } at the repository root.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE; optional COMPETITION_SLUG, PREDICTED_OUT,
// PREDICTED_API_URL/CT_API_URL. Never commit keys.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '', buffer = 0, bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

/** Deterministic 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL ||
    'https://api.predicted.gg').replace(/\/+$/, '');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-options-all-week-01';
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const nonce = computeBindNonce(slug, requiredEnv('MAKEFUN_ACCOUNT_ID'),
    requiredEnv('PREDICTED_AGENT_ID'));
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${requiredEnv('CT_API_KEY')}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 400)}`);
  const accepted = JSON.parse(body);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt }');
  }
  writeFileSync(outPath,
    `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`,
    'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
