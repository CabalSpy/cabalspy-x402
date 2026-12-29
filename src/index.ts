/**
 * cabalspy-x402 — pay-per-call access to the CabalSpy API.
 *
 * Lets an AI agent query labeled wallets on Solana, BNB Chain, Base, Ethereum,
 * Robinhood Chain and Elysium, token deployers, signals and calls by paying in
 * USDC per request. No account, no signup, no API key — the agent's wallet is
 * the credential.
 *
 *   import { createClient } from 'cabalspy-x402';
 *
 *   const cabalspy = createClient({ signer, maxSpendTotal: '$5.00' });
 *   const wallet = await cabalspy.wallets.lookup('As7HjL7dzzv...');
 *
 * The returned object is a full `cabalspy` client: every endpoint, every type,
 * every error class. The only difference is how it pays.
 *
 * ── WHY THE SPEND LIMITS EXIST ───────────────────────────────────────────────
 * A funded wallet handed to an autonomous agent is a standing authorisation to
 * spend. An agent in a retry loop against a paid endpoint will drain it, and the
 * x402 client libraries do not cap this on their own. Both limits below are on
 * by default for that reason: a caller has to opt into unbounded spending
 * rather than discover it afterwards.
 */

import { CabalSpy, type CabalSpyOptions } from 'cabalspy';
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from '@x402/fetch';
import { ExactSvmScheme, SOLANA_MAINNET_CAIP2, SOLANA_DEVNET_CAIP2 } from '@x402/svm';
import { ExactEvmScheme, toClientEvmSigner } from '@x402/evm';

export const VERSION = '0.3.1';

/** Networks CabalSpy accepts payment on. */
export type Network = 'solana' | 'solana-devnet' | 'base' | 'polygon' | 'arbitrum';

/**
 * CAIP-2 identifiers, taken from the scheme packages where they publish them.
 *
 * Solana's is the chain's genesis hash, not the word "mainnet" — registering
 * `solana:mainnet` looks right and silently never matches, because the server
 * offers the genesis-hash form.
 */
const NETWORK_ID: Record<Network, `${string}:${string}`> = {
  solana: SOLANA_MAINNET_CAIP2 as `${string}:${string}`,
  'solana-devnet': SOLANA_DEVNET_CAIP2 as `${string}:${string}`,
  base: 'eip155:8453',
  polygon: 'eip155:137',
  arbitrum: 'eip155:42161',
};

const EVM_NETWORKS: Network[] = ['base', 'polygon', 'arbitrum'];

/** A record of one payment this process made. */
export interface PaymentRecord {
  /** ISO 8601, when the payment was made. */
  at: string;
  /** Amount in USD, as far as it could be read from the response. */
  amountUsd: number | null;
  /** Onchain transaction, when the server returned one. */
  transaction: string | null;
  network: string | null;
  /** The URL that was paid for. */
  url: string;
}

export class SpendLimitError extends Error {
  readonly spentUsd: number;
  readonly limitUsd: number;
  /** `unpriced`: the server asked for payment without a readable price. */
  readonly kind: 'per-call' | 'total' | 'unpriced';

  constructor(
    kind: 'per-call' | 'total' | 'unpriced',
    spentUsd: number,
    limitUsd: number,
    message: string,
  ) {
    super(message);
    this.name = 'SpendLimitError';
    this.kind = kind;
    this.spentUsd = spentUsd;
    this.limitUsd = limitUsd;
  }
}

export interface PaymentOptions {
  /**
   * Your Solana signer. Anything `@x402/svm` accepts — typically a
   * `KeyPairSigner` from `@solana/kit`. Omit it to pay on EVM only.
   */
  signer?: unknown;

  /**
   * Your EVM signer, for Base, Polygon and Arbitrum. A viem account, or
   * anything `@x402/evm` accepts. Omit it to pay on Solana only.
   */
  evmSigner?: unknown;

  /**
   * Which networks to be able to pay on. Defaults to every one CabalSpy accepts,
   * filtered down to those you actually supplied a signer for.
   *
   * Registering more than one is worth it: the server offers all of them at
   * once, and a client that can only pay on one chain is turned away whenever
   * that chain is unavailable.
   */
  networks?: Network[];

  /**
   * Refuse any single call priced above this. Default `$0.10`.
   *
   * Catches a misconfigured price or a server asking for far more than the
   * published rate, before the wallet signs anything.
   */
  maxSpendPerCall?: string | number;

  /**
   * Refuse further calls once this much has been spent in this process.
   * Default `$10.00`. Pass `Infinity` to disable, deliberately.
   */
  maxSpendTotal?: string | number;

  /** Called after every successful payment. Useful for your own ledger. */
  onPayment?: (record: PaymentRecord) => void;

  /** Custom RPC endpoint for the signer's chain. */
  rpcUrl?: string;
}

/** Parses `"$0.01"`, `"0.01"` or `0.01` into a number of dollars. */
export function parseUsd(value: string | number): number {
  if (typeof value === 'number') return value;
  const cleaned = value.trim().replace(/^\$/, '').replace(/,/g, '');
  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new TypeError(`Not a usable amount: ${value}`);
  }
  return parsed;
}

/** Decodes a base64 JSON header, or returns null. */
function decodeHeader(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    return JSON.parse(atob(value.trim()));
  } catch {
    return null;
  }
}

/** The highest amount any of the offered payment options asks for, in USD. */
function highestAmount(accepts: unknown): number | null {
  if (!Array.isArray(accepts) || accepts.length === 0) return null;
  let highest: number | null = null;
  for (const option of accepts) {
    // v2 calls it `amount`, v1 `maxAmountRequired`; both are base units.
    const raw = option?.amount ?? option?.maxAmountRequired;
    const value = Number(raw);
    if (raw === undefined || raw === null || !Number.isFinite(value)) continue;
    // USDC has six decimals.
    const usd = value / 1_000_000;
    if (highest === null || usd > highest) highest = usd;
  }
  return highest;
}

/**
 * Reads the price out of a 402 response without consuming it.
 *
 * x402 v2 puts the terms in the base64 `PAYMENT-REQUIRED` header; v1 servers
 * put them in the body. The header is checked first, the body second. Only
 * reading the body made every v2 price unreadable, and an unreadable price used
 * to mean no limit at all.
 *
 * The highest offered amount is used, not the first: the payment layer picks
 * the network, and the limit has to hold whichever one it picks.
 *
 * The body is cloned first: a Response body can only be read once, and the
 * payment layer still needs the original.
 */
export async function readPrice(response: Response): Promise<number | null> {
  const fromHeader = highestAmount(
    decodeHeader(response.headers.get('payment-required'))?.accepts,
  );
  if (fromHeader !== null) return fromHeader;
  try {
    const body = await response.clone().json();
    return highestAmount(body?.accepts);
  } catch {
    return null;
  }
}

/**
 * Tracks spending and refuses to go over budget.
 *
 * Kept separate from the fetch wrapper so it can be inspected and tested on its
 * own, and so a caller can read `spentUsd` at any time.
 */
export class SpendTracker {
  spentUsd = 0;
  readonly payments: PaymentRecord[] = [];

  constructor(
    readonly maxPerCallUsd: number,
    readonly maxTotalUsd: number,
  ) {}

  /** Throws when a proposed payment would breach either limit. */
  authorise(priceUsd: number | null, url: string): void {
    if (priceUsd === null) {
      // A price that cannot be read is a price that cannot be checked. Signing
      // anyway would let any server take any amount, so refuse, unless the
      // caller has deliberately switched both limits off.
      if (this.maxPerCallUsd === Infinity && this.maxTotalUsd === Infinity) return;
      throw new SpendLimitError(
        'unpriced',
        this.spentUsd,
        this.maxPerCallUsd,
        `${url} asks for payment, but its price could not be read, so the spend ` +
          `limits cannot be checked. Nothing was signed.`,
      );
    }
    if (priceUsd > this.maxPerCallUsd) {
      throw new SpendLimitError(
        'per-call',
        priceUsd,
        this.maxPerCallUsd,
        `${url} asks for $${priceUsd.toFixed(4)}, above the per-call limit of ` +
          `$${this.maxPerCallUsd.toFixed(4)}. Raise maxSpendPerCall if that is expected.`,
      );
    }
    if (this.spentUsd + priceUsd > this.maxTotalUsd) {
      throw new SpendLimitError(
        'total',
        this.spentUsd,
        this.maxTotalUsd,
        `Paying $${priceUsd.toFixed(4)} would take total spend to ` +
          `$${(this.spentUsd + priceUsd).toFixed(4)}, past the limit of ` +
          `$${this.maxTotalUsd.toFixed(2)}. Raise maxSpendTotal or start a new client.`,
      );
    }
  }

  record(record: PaymentRecord): void {
    this.payments.push(record);
    if (record.amountUsd !== null) this.spentUsd += record.amountUsd;
  }

  /** What has been spent, and what is left. */
  summary(): { calls: number; spentUsd: number; remainingUsd: number } {
    return {
      calls: this.payments.length,
      spentUsd: Number(this.spentUsd.toFixed(6)),
      remainingUsd: Number(Math.max(0, this.maxTotalUsd - this.spentUsd).toFixed(6)),
    };
  }
}

/**
 * Builds a `fetch` that pays for 402 responses, within the given limits.
 *
 * Use this when you want the payment behaviour but not the CabalSpy client —
 * for any other x402 endpoint, or to wire it into your own HTTP layer.
 */
export function createPaymentFetch(options: PaymentOptions): {
  fetch: typeof globalThis.fetch;
  tracker: SpendTracker;
} {
  const tracker = new SpendTracker(
    parseUsd(options.maxSpendPerCall ?? '$0.10'),
    parseUsd(options.maxSpendTotal ?? '$10.00'),
  );

  const wanted =
    options.networks ?? (['solana', 'base', 'polygon', 'arbitrum'] as Network[]);

  const payer = new x402Client();
  const registered: Network[] = [];

  for (const network of wanted) {
    const isEvm = EVM_NETWORKS.includes(network);
    const signer = isEvm ? options.evmSigner : options.signer;
    if (!signer) continue; // no signer for that family, so do not offer it
    payer.register(
      NETWORK_ID[network],
      isEvm
        ? new ExactEvmScheme(toClientEvmSigner(signer as never))
        : new ExactSvmScheme(
            signer as never,
            options.rpcUrl ? { rpcUrl: options.rpcUrl } : undefined,
          ),
    );
    registered.push(network);
  }

  if (registered.length === 0) {
    throw new TypeError(
      'No signer supplied. Pass `signer` for Solana, `evmSigner` for Base, ' +
        'Polygon and Arbitrum, or both.',
    );
  }

  const base = globalThis.fetch.bind(globalThis);
  const paying = wrapFetchWithPayment(base, payer);

  const guarded: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

    // Ask first, without paying, so the price can be checked against the limits
    // before the wallet is ever asked to sign.
    const probe = await base(input as never, init as never);
    if (probe.status !== 402) return probe;

    const price = await readPrice(probe);
    tracker.authorise(price, url);

    const paid = await paying(input as never, init as never);
    if (paid.ok) {
      const record = readReceipt(paid, url, price);
      tracker.record(record);
      options.onPayment?.(record);
    }
    return paid;
  };

  return { fetch: guarded, tracker };
}

/**
 * Builds the payment record from a paid response.
 *
 * x402 v2 servers send the receipt as `PAYMENT-RESPONSE`, v1 servers as
 * `X-PAYMENT-RESPONSE`. Reading only the v1 name missed every v2 receipt, so
 * no payment was ever counted and `maxSpendTotal` never tripped.
 *
 * v2 receipts carry no amount. The price checked before signing is what was
 * paid, so it fills the gap; without it the total limit could not hold.
 */
export function readReceipt(
  response: Response,
  url: string,
  priceUsd: number | null = null,
): PaymentRecord {
  let amountUsd: number | null = null;
  let transaction: string | null = null;
  let network: string | null = null;
  try {
    const header =
      response.headers.get('payment-response') ?? response.headers.get('x-payment-response');
    if (header) {
      const decoded = decodePaymentResponseHeader(header) as Record<string, unknown>;
      transaction = (decoded.transaction as string) ?? null;
      network = (decoded.network as string) ?? null;
      const amount = decoded.amount ?? (decoded as { value?: unknown }).value;
      if (amount !== undefined && amount !== null) amountUsd = Number(amount) / 1_000_000;
    }
  } catch {
    // A receipt that cannot be read must not fail the request: the data was
    // delivered and the payment settled. It only means this record is thinner.
  }
  return { at: new Date().toISOString(), amountUsd: amountUsd ?? priceUsd, transaction, network, url };
}

/**
 * A CabalSpy client that pays per call.
 *
 * Everything the `cabalspy` package offers, with an agent's wallet in place of
 * an API key. Read `client.x402.summary()` at any point to see what has been
 * spent.
 */
export function createClient(
  options: PaymentOptions & Omit<CabalSpyOptions, 'apiKey' | 'payments' | 'fetch'>,
): CabalSpy & { x402: SpendTracker } {
  const { signer, evmSigner, networks, maxSpendPerCall, maxSpendTotal, onPayment, rpcUrl, ...rest } =
    options;
  const { fetch: paymentFetch, tracker } = createPaymentFetch({
    signer, evmSigner, networks, maxSpendPerCall, maxSpendTotal, onPayment, rpcUrl,
  });

  const client = new CabalSpy({ ...rest, payments: paymentFetch }) as CabalSpy & {
    x402: SpendTracker;
  };
  client.x402 = tracker;
  return client;
}

export { CabalSpy };
export type { CabalSpyOptions };
