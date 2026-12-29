// Checks that need no wallet and no chain. Run after `npm run build`.
//   npm test
import assert from 'node:assert/strict';
import {
  parseUsd,
  SpendTracker,
  SpendLimitError,
  createClient,
  createPaymentFetch,
  readPrice,
  readReceipt,
  VERSION,
} from './dist/index.js';

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
};

// A signer that must never be asked to sign. If a test reaches the wallet,
// the limits did not hold.
const untouchedSigner = new Proxy(
  { address: '11111111111111111111111111111111' },
  {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return () => {
        throw new Error(`signer.${String(prop)} was called`);
      };
    },
  },
);

const withFetch = async (impl, fn) => {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
};

const priced = (baseUnits) =>
  new Response(JSON.stringify({ accepts: [{ maxAmountRequired: String(baseUnits) }] }), {
    status: 402,
    headers: { 'content-type': 'application/json' },
  });

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64');

// What a v2 server sends: the terms only in the PAYMENT-REQUIRED header.
const pricedV2 = (...baseUnits) =>
  new Response('{}', {
    status: 402,
    headers: {
      'content-type': 'application/json',
      'payment-required': b64({
        x402Version: 2,
        accepts: baseUnits.map((amount) => ({ scheme: 'exact', amount: String(amount) })),
      }),
    },
  });

// ── price parsing ──────────────────────────────────────────────────────────
await check('parseUsd reads "$0.01", "0.01" and 0.01', () => {
  assert.equal(parseUsd('$0.01'), 0.01);
  assert.equal(parseUsd('0.01'), 0.01);
  assert.equal(parseUsd(0.01), 0.01);
});

await check('parseUsd strips thousands separators and whitespace', () => {
  assert.equal(parseUsd(' $1,250.50 '), 1250.5);
});

await check('parseUsd rejects text and negative amounts', () => {
  assert.throws(() => parseUsd('free'), TypeError);
  assert.throws(() => parseUsd('-1'), TypeError);
});

// ── spend limits ───────────────────────────────────────────────────────────
await check('per-call limit refuses a call priced above it', () => {
  const tracker = new SpendTracker(0.1, 10);
  assert.throws(
    () => tracker.authorise(0.5, 'https://api.example/v1/x'),
    (err) => err instanceof SpendLimitError && err.kind === 'per-call' && err.limitUsd === 0.1,
  );
});

await check('a call within both limits is authorised', () => {
  const tracker = new SpendTracker(0.1, 10);
  assert.doesNotThrow(() => tracker.authorise(0.01, 'https://api.example/v1/x'));
});

await check('total limit refuses once the budget would be exceeded', () => {
  const tracker = new SpendTracker(0.1, 0.02);
  tracker.record({ at: '', amountUsd: 0.015, transaction: null, network: null, url: 'u' });
  assert.throws(
    () => tracker.authorise(0.01, 'https://api.example/v1/x'),
    (err) => err instanceof SpendLimitError && err.kind === 'total' && err.spentUsd === 0.015,
  );
});

await check('an unreadable price is refused rather than paid blind', () => {
  const tracker = new SpendTracker(0.1, 10);
  assert.throws(
    () => tracker.authorise(null, 'https://api.example/v1/x'),
    (err) => err instanceof SpendLimitError && err.kind === 'unpriced',
  );
});

await check('an unreadable price is allowed only with both limits switched off', () => {
  const tracker = new SpendTracker(Infinity, Infinity);
  assert.doesNotThrow(() => tracker.authorise(null, 'https://api.example/v1/x'));
});

// ── reading x402 v2 ────────────────────────────────────────────────────────
await check('readPrice reads the v2 PAYMENT-REQUIRED header', async () => {
  assert.equal(await readPrice(pricedV2(10_000)), 0.01);
});

await check('readPrice takes the highest offered amount across networks', async () => {
  assert.equal(await readPrice(pricedV2(10_000, 250_000, 20_000)), 0.25);
});

await check('readPrice falls back to a v1 body', async () => {
  assert.equal(await readPrice(priced(50_000)), 0.05);
});

await check('readPrice returns null when there is no price anywhere', async () => {
  assert.equal(await readPrice(new Response('{}', { status: 402 })), null);
});

await check('readReceipt reads the v2 PAYMENT-RESPONSE header', () => {
  const res = new Response('{}', {
    headers: {
      'payment-response': b64({ success: true, transaction: '0xabc', network: 'eip155:8453' }),
    },
  });
  const record = readReceipt(res, 'u', 0.01);
  assert.equal(record.transaction, '0xabc');
  assert.equal(record.network, 'eip155:8453');
  assert.equal(record.amountUsd, 0.01, 'v2 receipts carry no amount; the checked price counts');
});

await check('a v2 payment counts toward the total limit', () => {
  const tracker = new SpendTracker(0.1, 0.015);
  tracker.record(readReceipt(new Response('{}'), 'u', 0.01));
  assert.throws(
    () => tracker.authorise(0.01, 'https://api.example/v1/x'),
    (err) => err instanceof SpendLimitError && err.kind === 'total',
  );
});

await check('summary reports calls, spend and what is left', () => {
  const tracker = new SpendTracker(0.1, 5);
  tracker.record({ at: '', amountUsd: 0.01, transaction: 'tx', network: 'solana', url: 'u' });
  assert.deepEqual(tracker.summary(), { calls: 1, spentUsd: 0.01, remainingUsd: 4.99 });
});

// ── the paying fetch ───────────────────────────────────────────────────────
await check('createPaymentFetch refuses to start without a signer', () => {
  assert.throws(() => createPaymentFetch({}), TypeError);
});

await check('non-402 responses pass through untouched and cost nothing', async () => {
  await withFetch(
    async () => new Response('{"ok":true}', { status: 200 }),
    async () => {
      const { fetch, tracker } = createPaymentFetch({ signer: untouchedSigner, networks: ['solana'] });
      const res = await fetch('https://api.example/v1/free');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
      assert.equal(tracker.summary().calls, 0);
    },
  );
});

await check('a 402 priced above the limit is refused before the wallet signs', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls += 1;
      return priced(500_000); // $0.50 in USDC base units
    },
    async () => {
      const { fetch, tracker } = createPaymentFetch({
        signer: untouchedSigner,
        networks: ['solana'],
        maxSpendPerCall: '$0.10',
      });
      await assert.rejects(
        () => fetch('https://api.example/v1/paid'),
        (err) => err instanceof SpendLimitError && err.kind === 'per-call' && err.spentUsd === 0.5,
      );
      assert.equal(calls, 1, 'only the price probe went out');
      assert.equal(tracker.summary().spentUsd, 0);
    },
  );
});

await check('a v2 402 priced above the limit is refused before the wallet signs', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls += 1;
      return pricedV2(500_000);
    },
    async () => {
      const { fetch } = createPaymentFetch({ signer: untouchedSigner, networks: ['solana'] });
      await assert.rejects(
        () => fetch('https://api.example/v1/paid'),
        (err) => err instanceof SpendLimitError && err.kind === 'per-call',
      );
      assert.equal(calls, 1, 'only the price probe went out');
    },
  );
});

await check('the client has deployers, calls and elysium', async () => {
  const urls = [];
  await withFetch(
    async (input) => {
      urls.push(new URL(typeof input === 'string' ? input : (input.url ?? input)));
      return new Response(JSON.stringify({ success: true, data: {}, meta: {} }), { status: 200 });
    },
    async () => {
      const client = createClient({ signer: untouchedSigner, networks: ['solana'] });
      await client.tokens.deployer({ blockchain: 'solana', mint: 'm' });
      await client.deployers.profile({ blockchain: 'solana', address: 'w' });
      await client.calls.list();
      await client.wallets.leaderboard({ blockchain: 'elysium', type: 'kol', period: '7d' });
    },
  );
  assert.deepEqual(
    urls.map((u) => u.pathname),
    ['/v1/tokens/deployer', '/v1/deployers/profile', '/v1/calls', '/v1/wallets/leaderboard'],
  );
  assert.equal(urls[3].searchParams.get('blockchain'), 'elysium');
});

assert.match(VERSION, /^\d+\.\d+\.\d+$/);
console.log(`\n${passed} checks passed`);
