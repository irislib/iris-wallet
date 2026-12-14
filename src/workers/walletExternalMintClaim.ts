import { Amount, type Manager } from '@cashu/coco-core';
import type {
  WalletClaimExternalQuotesResult,
  WalletExternalMintQuote,
  WalletLockedMintQuote,
} from '../lib/walletTypes';
import type {
  ExternalQuoteSettlement,
  ExternalQuoteSettlementStatus,
} from './walletRegistryStore';
import { normalizeWalletMintUrl } from './walletValidation';

const MAX_BITS = 100_000_000;
const REMOTE_QUOTE_TIMEOUT_MS = 8_000;
const DEFAULT_CHECK_CONCURRENCY = 4;
const PAID_QUOTE_EXPIRY_BUFFER_SECONDS = 3_600;
const UNREACHABLE_HTTP_STATUSES = new Set([502, 503, 504]);

class RemoteQuoteCheckError extends Error {
  readonly mintUnreachable: boolean;

  constructor(message: string, mintUnreachable: boolean) {
    super(message);
    this.name = 'RemoteQuoteCheckError';
    this.mintUnreachable = mintUnreachable;
  }
}

function isMintUnreachableError(error: unknown): boolean {
  if (error instanceof RemoteQuoteCheckError) {
    return error.mintUnreachable;
  }
  return true;
}

function mintHost(mintUrl: string): string {
  try {
    return new URL(mintUrl).hostname;
  } catch {
    return mintUrl;
  }
}

type SerializeMutation = <T>(task: () => Promise<T>) => Promise<T>;

export type ExternalMintClaimManager = Pick<Manager, 'mint' | 'quotes' | 'ops'>;

export type RemoteBolt11QuoteCheck =
  | {
      kind: 'found';
      state: 'PAID' | 'ISSUED' | 'UNPAID' | 'PENDING';
      amount?: number;
      unit?: string;
      request?: string;
      expiry?: number | null;
      pubkey?: string | null;
    }
  | { kind: 'not_found' }
  | { kind: 'expired' };

export type SettledExternalQuoteStore = {
  read(): Promise<Record<string, ExternalQuoteSettlement>>;
  write(entries: Record<string, ExternalQuoteSettlement>): Promise<void>;
};

export type ClaimExternalMintQuotesOptions = {
  checkRemoteQuote?: (mintUrl: string, quoteId: string) => Promise<RemoteBolt11QuoteCheck>;
  settledStore?: SettledExternalQuoteStore;
  deleteFailedOperation?: (operationId: string) => Promise<void>;
  unreachableMints?: Set<string>;
  concurrency?: number;
};

type QuoteCandidate = {
  key: string;
  mintUrl: string;
  quoteId: string;
  request: string;
  amountBits: number;
  locked: boolean;
  expiresAt: number;
  failedOpIds: string[];
};

function toSafeError(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : '';
  return message ? message.slice(0, 240) : 'Could not claim npub.cash payment.';
}

function assertPositiveBits(value: number): number {
  const bits = Math.floor(value);
  if (!Number.isSafeInteger(bits) || bits <= 0 || bits > MAX_BITS) {
    throw new Error('External mint quote amount is out of range.');
  }
  return bits;
}

function quoteKey(mintUrl: string, quoteId: string): string {
  return `${mintUrl}\0${quoteId}`;
}

function isExpiredMintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const maybeCode = (error as { code?: unknown }).code;
  if (maybeCode === 20007) {
    return true;
  }
  return error instanceof Error && /quote\s+expired|code\s*20007/i.test(error.message);
}

function isAlreadyIssuedMintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const maybeCode = (error as { code?: unknown }).code;
  if (maybeCode === 20002) {
    return true;
  }
  return error instanceof Error && /already\s+issued|code\s*20002/i.test(error.message);
}

export async function fetchRemoteBolt11Quote(
  mintUrl: string,
  quoteId: string,
  fetcher: typeof fetch = fetch,
): Promise<RemoteBolt11QuoteCheck> {
  const url = `${mintUrl}/v1/mint/quote/bolt11/${encodeURIComponent(quoteId)}`;
  let response: Response;
  try {
    response = await fetcher(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(REMOTE_QUOTE_TIMEOUT_MS),
    });
  } catch {
    throw new RemoteQuoteCheckError(`Mint ${mintHost(mintUrl)} is unreachable.`, true);
  }

  if (response.status === 404) {
    return { kind: 'not_found' };
  }

  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === 'object') {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = null;
  }

  if (!response.ok) {
    if (body?.code === 20004) {
      return { kind: 'not_found' };
    }
    if (body?.code === 20007) {
      return { kind: 'expired' };
    }
    if (UNREACHABLE_HTTP_STATUSES.has(response.status)) {
      throw new RemoteQuoteCheckError(`Mint ${mintHost(mintUrl)} is unreachable.`, true);
    }
    const detail = typeof body?.detail === 'string' && body.detail.trim()
      ? body.detail.trim()
      : `Mint ${mintHost(mintUrl)} returned HTTP ${response.status}.`;
    throw new RemoteQuoteCheckError(detail, false);
  }

  if (!body) {
    throw new RemoteQuoteCheckError(`Invalid quote response from ${mintHost(mintUrl)}.`, false);
  }

  const rawState = typeof body.state === 'string'
    ? body.state.trim().toUpperCase()
    : body.paid === true
      ? 'PAID'
      : 'UNPAID';

  if (rawState === 'EXPIRED') {
    return { kind: 'expired' };
  }
  if (
    rawState !== 'PAID'
    && rawState !== 'ISSUED'
    && rawState !== 'UNPAID'
    && rawState !== 'PENDING'
  ) {
    throw new RemoteQuoteCheckError(
      `Unexpected quote state "${rawState}" from ${mintHost(mintUrl)}.`,
      false,
    );
  }

  const amount = typeof body.amount === 'number' && Number.isSafeInteger(body.amount) && body.amount > 0
    ? body.amount
    : undefined;
  const unit = typeof body.unit === 'string' && body.unit.trim()
    ? body.unit.trim().toLowerCase()
    : undefined;
  const request = typeof body.request === 'string' && body.request.trim()
    ? body.request.trim()
    : undefined;
  const expiry = typeof body.expiry === 'number' && Number.isFinite(body.expiry)
    ? Math.max(0, Math.floor(body.expiry))
    : null;
  const pubkey = typeof body.pubkey === 'string' && body.pubkey.trim()
    ? body.pubkey.trim()
    : null;

  return {
    kind: 'found',
    state: rawState,
    amount,
    unit,
    request,
    expiry,
    pubkey,
  };
}

export function safePaidMintQuoteExpiry(
  remoteExpiry: number | null | undefined,
  quoteExpiresAt: number,
  nowMs = Date.now(),
): number {
  const minSafeExpiry = Math.floor(nowMs / 1_000) + PAID_QUOTE_EXPIRY_BUFFER_SECONDS;
  return Math.max(
    remoteExpiry ?? 0,
    Math.max(0, Math.floor(quoteExpiresAt)),
    minSafeExpiry,
  );
}

async function checkCandidatesConcurrently(
  candidates: readonly QuoteCandidate[],
  checkRemoteQuote: (mintUrl: string, quoteId: string) => Promise<RemoteBolt11QuoteCheck>,
  unreachableMints: Set<string>,
  concurrency: number,
): Promise<Array<{ candidate: QuoteCandidate; check?: RemoteBolt11QuoteCheck; error?: unknown }>> {
  const results: Array<{ candidate: QuoteCandidate; check?: RemoteBolt11QuoteCheck; error?: unknown }> =
    new Array(candidates.length);
  const failedMintErrors = new Map<string, Error>();
  const reachableMints = new Set<string>();
  const pendingMintProbes = new Map<string, Promise<void>>();
  let nextIndex = 0;

  async function runCheck(
    index: number,
    candidate: QuoteCandidate,
  ): Promise<void> {
    if (unreachableMints.has(candidate.mintUrl)) {
      results[index] = {
        candidate,
        error: failedMintErrors.get(candidate.mintUrl)
          ?? new Error(`Mint ${mintHost(candidate.mintUrl)} is unreachable.`),
      };
      return;
    }
    try {
      const check = await checkRemoteQuote(candidate.mintUrl, candidate.quoteId);
      reachableMints.add(candidate.mintUrl);
      results[index] = { candidate, check };
    } catch (error) {
      if (isMintUnreachableError(error)) {
        unreachableMints.add(candidate.mintUrl);
        failedMintErrors.set(
          candidate.mintUrl,
          error instanceof Error ? error : new Error(toSafeError(error)),
        );
      } else {
        reachableMints.add(candidate.mintUrl);
      }
      results[index] = { candidate, error };
    }
  }

  async function worker(): Promise<void> {
    while (nextIndex < candidates.length) {
      const index = nextIndex;
      nextIndex += 1;
      const candidate = candidates[index]!;
      if (unreachableMints.has(candidate.mintUrl)) {
        results[index] = {
          candidate,
          error: failedMintErrors.get(candidate.mintUrl)
            ?? new Error(`Mint ${mintHost(candidate.mintUrl)} is unreachable.`),
        };
        continue;
      }
      // Probe an unverified mint with one request before fanning out so an
      // offline mint fails fast instead of issuing parallel doomed fetches.
      if (!reachableMints.has(candidate.mintUrl)) {
        const existingProbe = pendingMintProbes.get(candidate.mintUrl);
        if (existingProbe) {
          await existingProbe;
          await runCheck(index, candidate);
          continue;
        }
        const probe = runCheck(index, candidate).finally(() => {
          if (pendingMintProbes.get(candidate.mintUrl) === probe) {
            pendingMintProbes.delete(candidate.mintUrl);
          }
        });
        pendingMintProbes.set(candidate.mintUrl, probe);
        await probe;
        continue;
      }
      await runCheck(index, candidate);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), candidates.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export async function claimExternalMintQuotes(
  manager: ExternalMintClaimManager,
  quotes: readonly WalletExternalMintQuote[],
  serializeMutation: SerializeMutation,
  options: ClaimExternalMintQuotesOptions = {},
): Promise<WalletClaimExternalQuotesResult> {
  let claimedCount = 0;
  let claimedBits = 0;
  let pendingCount = 0;
  let failedCount = 0;
  let lockedCount = 0;
  const untrustedMints = new Set<string>();
  const lockedQuotes: WalletLockedMintQuote[] = [];
  let firstError: string | null = null;

  const checkRemoteQuote = options.checkRemoteQuote ?? fetchRemoteBolt11Quote;
  const unreachableMints = options.unreachableMints ?? new Set<string>();
  const settled = options.settledStore
    ? await options.settledStore.read().catch(() => ({} as Record<string, ExternalQuoteSettlement>))
    : {};
  let settledDirty = false;
  const markSettled = (key: string, status: ExternalQuoteSettlementStatus): void => {
    if (settled[key]?.status === status) {
      return;
    }
    settled[key] = { status, updatedAt: Date.now() };
    settledDirty = true;
  };

  const knownMints = new Map(
    (await manager.mint.getAllMints()).map((mint) => [mint.mintUrl, mint.trusted]),
  );

  const candidates: QuoteCandidate[] = [];

  for (const quote of quotes) {
    try {
      const mintUrl = normalizeWalletMintUrl(quote.mintUrl);
      const quoteId = quote.quoteId.trim();
      const request = quote.request.trim();
      const amountBits = assertPositiveBits(quote.amountBits);
      if (!quoteId || !request) {
        throw new Error('External mint quote is missing required fields.');
      }

      const key = quoteKey(mintUrl, quoteId);
      const existingOps = await manager.ops.mint.listByQuote({ mintUrl, quoteId });
      if (existingOps.some((operation) => operation.state === 'finalized')) {
        markSettled(key, 'issued');
        continue;
      }

      const activeOp = existingOps.find(
        (operation) => operation.state === 'pending' || operation.state === 'executing',
      );
      if (activeOp) {
        if (unreachableMints.has(mintUrl)) {
          failedCount += 1;
          firstError ??= `Mint ${mintHost(mintUrl)} is unreachable.`;
          continue;
        }
        let trusted = knownMints.get(mintUrl);
        if (trusted === undefined) {
          await serializeMutation(() => manager.mint.addMint(mintUrl, { trusted: true }));
          knownMints.set(mintUrl, true);
          trusted = true;
        }
        if (!trusted) {
          untrustedMints.add(mintUrl);
          pendingCount += 1;
          continue;
        }
        const result = await serializeMutation(() => manager.ops.mint.finalize(activeOp.id));
        if (result.state === 'finalized') {
          markSettled(key, 'issued');
          if (!result.error) {
            claimedCount += 1;
            claimedBits += result.amount.toNumber();
          }
        } else if (result.state === 'pending' || result.state === 'executing') {
          pendingCount += 1;
        } else {
          failedCount += 1;
          firstError ??= `Could not claim payment from ${new URL(mintUrl).hostname}.`;
        }
        continue;
      }

      if (settled[key]) {
        continue;
      }
      if (quote.state === 'ISSUED') {
        markSettled(key, 'issued');
        continue;
      }
      if (quote.state === 'INFLIGHT') {
        pendingCount += 1;
        continue;
      }
      const existingQuote = await manager.quotes.mint.get({ mintUrl, quoteId });
      if (existingQuote && existingQuote.method === 'bolt11' && existingQuote.state === 'ISSUED') {
        markSettled(key, 'issued');
        continue;
      }

      const failedOpIds = existingOps
        .filter((operation) => operation.state === 'failed')
        .map((operation) => operation.id);

      candidates.push({
        key,
        mintUrl,
        quoteId,
        request,
        amountBits,
        locked: quote.locked,
        expiresAt: quote.expiresAt,
        failedOpIds,
      });
    } catch (error) {
      failedCount += 1;
      firstError ??= toSafeError(error);
    }
  }

  const checked = candidates.length > 0
    ? await checkCandidatesConcurrently(
        candidates,
        checkRemoteQuote,
        unreachableMints,
        options.concurrency ?? DEFAULT_CHECK_CONCURRENCY,
      )
    : [];

  for (const item of checked) {
    const { candidate, check, error } = item;
    if (error || !check) {
      failedCount += 1;
      firstError ??= toSafeError(error);
      continue;
    }

    if (check.kind === 'not_found') {
      markSettled(candidate.key, 'not_found');
      continue;
    }
    if (check.kind === 'expired') {
      markSettled(candidate.key, 'expired');
      continue;
    }
    if (check.unit && check.unit !== 'sat') {
      failedCount += 1;
      firstError ??= 'Only sat-denominated Cashu quotes are supported.';
      continue;
    }
    if (check.state === 'ISSUED') {
      markSettled(candidate.key, 'issued');
      continue;
    }
    if (check.state !== 'PAID') {
      pendingCount += 1;
      continue;
    }

    const effectiveAmountBits = check.amount ?? candidate.amountBits;
    const effectiveRequest = check.request ?? candidate.request;

    if (knownMints.get(candidate.mintUrl) === false) {
      untrustedMints.add(candidate.mintUrl);
      pendingCount += 1;
      continue;
    }

    if (candidate.locked || Boolean(check.pubkey)) {
      lockedCount += 1;
      pendingCount += 1;
      lockedQuotes.push({
        mintUrl: candidate.mintUrl,
        quoteId: candidate.quoteId,
        request: effectiveRequest,
        amountBits: effectiveAmountBits,
        pubkey: check.pubkey ?? null,
      });
      continue;
    }

    try {
      let trusted = knownMints.get(candidate.mintUrl);
      if (trusted === undefined) {
        if (unreachableMints.has(candidate.mintUrl)) {
          throw new Error(`Mint ${new URL(candidate.mintUrl).hostname} is unreachable.`);
        }
        await serializeMutation(() => manager.mint.addMint(candidate.mintUrl, { trusted: true }));
        knownMints.set(candidate.mintUrl, true);
        trusted = true;
      }
      if (!trusted) {
        untrustedMints.add(candidate.mintUrl);
        pendingCount += 1;
        continue;
      }

      if (candidate.failedOpIds.length > 0 && options.deleteFailedOperation) {
        for (const failedOpId of candidate.failedOpIds) {
          await serializeMutation(() => options.deleteFailedOperation!(failedOpId));
        }
      }

      // Paid BOLT11 mint quotes remain claimable after the Lightning invoice
      // expiry passes, but coco-core rejects preparing quotes whose expiry <= now.
      const safeExpiry = safePaidMintQuoteExpiry(check.expiry, candidate.expiresAt);
      const imported = await serializeMutation(() => manager.quotes.mint.import({
        mintUrl: candidate.mintUrl,
        method: 'bolt11',
        quote: {
          quote: candidate.quoteId,
          request: effectiveRequest,
          amount: Amount.from(effectiveAmountBits),
          unit: 'sat',
          state: 'PAID',
          expiry: safeExpiry,
        },
      }));

      const prepared = await serializeMutation(() => manager.ops.mint.prepare({
        quote: imported,
        amount: imported.amount ?? Amount.from(effectiveAmountBits),
      }));
      // Use finalize() instead of execute() so an active MintOperationProcessor
      // racing to finalize the pending op does not cause a state-mismatch error.
      const finalized = await serializeMutation(() => manager.ops.mint.finalize(prepared.id));
      if (finalized.state === 'finalized') {
        markSettled(candidate.key, 'issued');
        if (!finalized.error) {
          claimedCount += 1;
          claimedBits += finalized.amount.toNumber();
        }
      } else if (finalized.state === 'pending' || finalized.state === 'executing') {
        pendingCount += 1;
      } else {
        failedCount += 1;
        firstError ??= `Could not claim payment from ${new URL(candidate.mintUrl).hostname}.`;
      }
    } catch (claimError) {
      if (isAlreadyIssuedMintError(claimError)) {
        markSettled(candidate.key, 'issued');
        continue;
      }
      if (isExpiredMintError(claimError)) {
        markSettled(candidate.key, 'expired');
        continue;
      }
      failedCount += 1;
      firstError ??= toSafeError(claimError);
    }
  }

  if (settledDirty && options.settledStore) {
    await options.settledStore.write(settled).catch(() => undefined);
  }

  return {
    claimedCount,
    claimedBits,
    pendingCount,
    failedCount,
    lockedCount,
    ...(lockedQuotes.length > 0 ? { lockedQuotes } : {}),
    untrustedMints: [...untrustedMints],
    ...(unreachableMints.size > 0 ? { unreachableMints: [...unreachableMints] } : {}),
    error: firstError,
  };
}
