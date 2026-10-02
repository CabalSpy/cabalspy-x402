// Checks that need no wallet and no chain. Run after `npm run build`.
//   npm test
import assert from 'node:assert/strict';
import {
  parseUsd,
  SpendTracker,
  SpendLimitError,
  createPaymentFetch,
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

await check('an unreadable price does not trip the limits', () => {
  const tracker = new SpendTracker(0.1, 10);
  assert.doesNotThrow(() => tracker.authorise(null, 'https://api.example/v1/x'));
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

assert.match(VERSION, /^\d+\.\d+\.\d+$/);
console.log(`\n${passed} checks passed`);
