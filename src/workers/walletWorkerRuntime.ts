import {
  Amount,
  getTokenMetadata,
  initializeCoco,
  type HistoryEntry,
  type Manager,
  type MeltOperation,
  type MintOperation,
  type ReceiveOperation,
  type SendOperation,
} from '@cashu/coco-core';
import { IndexedDbRepositories } from '@cashu/coco-indexeddb';
import { parseBolt11Millisats } from '@iris/nostr-content/bolt11';
import {
  DEFAULT_SHARED_WALLET_ID,
  SharedWalletError,
  normalizeSharedWalletId,
} from '@iris/wallet';
import {
  WALLET_COCO_DB_PREFIX,
  type WalletPaymentQuote,
  type WalletPaymentResult,
  type WalletPreparedOperation,
  type WalletSnapshot,
  type WalletSummary,
} from '../lib/walletTypes';
import {
  bytesToHex,
  claimPaymentIntent,
  createWalletRecord,
  deletePaymentIntent,
  deleteWalletRecord,
  getWalletRecord,
  hashWalletInvoice,
  isNwcWalletRecord,
  listWalletRecords,
  readPaymentIntent,
  readSettledExternalQuotes,
  renameWalletRecord,
  requestDurableWalletStorage,
  writePaymentIntent,
  writeSettledExternalQuotes,
  type CashuWalletRecord,
  type StoredWalletRecord,
  type WalletPaymentIntent,
} from './walletRegistryStore';
import {
  clearNwcWalletCache,
  connectAndSaveNwcWallet,
  getCachedNwcSnapshot,
  handleNwcWalletCommand,
} from './nwcWalletRuntime';
import type {
  WalletWorkerRequest,
  WalletWorkerResponse,
  WalletWorkerResult,
} from './walletWorkerProtocol';
import { getMintCapabilitySummary } from '../lib/mintCapabilities';
import { findReceived, tookBack } from './walletReceivedTokens';
import {
  assertAutomaticPaymentFee,
  assertSatTokenUnit,
  formatWalletMintError,
  normalizeWalletMintUrl,
  projectWalletOperationFeeBits,
  requireTrustedWalletMint,
  sanitizeWalletErrorMessage,
} from './walletValidation';
import { reclaimSendOperation } from './walletOperationRecovery';
import { withRestoreFetchPacing } from './walletRestorePacing';
import { claimExternalMintQuotes, type SettledExternalQuoteStore } from './walletExternalMintClaim';
import { LockedMintClaimController } from './walletLockedMintClaim';

const MAX_TOKEN_LENGTH = 200_000;
const MAX_INVOICE_LENGTH = 20_000;
const MAX_BITS = 100_000_000;

type WorkerRuntime = {
  postMessage(message: WalletWorkerResponse): void;
};

type WalletInstanceState = {
  walletId: string;
  record: CashuWalletRecord;
  manager: Manager | null;
  repositories: IndexedDbRepositories | null;
  lockedClaim: LockedMintClaimController | null;
  managerPromise: Promise<Manager> | null;
  active: boolean;
  snapshotTimer: ReturnType<typeof setTimeout> | null;
  mutationTail: Promise<void>;
  broadcast: BroadcastChannel | null;
};

const instances = new Map<string, WalletInstanceState>();

function resolveWalletId(walletId?: string): string {
  if (!walletId) return DEFAULT_SHARED_WALLET_ID;
  const normalized = normalizeSharedWalletId(walletId);
  if (!normalized) {
    throw new SharedWalletError('INVALID_REQUEST', 'Invalid wallet identifier.');
  }
  return normalized;
}

function cocoDbName(walletId: string): string {
  return `${WALLET_COCO_DB_PREFIX}${walletId}`;
}

function assertBits(value: number): number {
  const bits = Math.floor(value);
  if (!Number.isSafeInteger(bits) || bits <= 0 || bits > MAX_BITS) {
    throw new Error('Amount must be between 1 and 100,000,000 sats.');
  }
  return bits;
}

function operationResult(operation: {
  id: string;
  mintUrl: string;
  state: string;
  amount: Amount;
  fee?: Amount;
  fee_reserve?: Amount;
  swap_fee?: Amount;
  effectiveFee?: Amount;
}): WalletPreparedOperation {
  const amountBits = operation.amount.toNumber();
  const feeBits = projectWalletOperationFeeBits({
    effective: operation.effectiveFee?.toNumber(),
    operation: operation.fee?.toNumber(),
    quoted: operation.fee_reserve?.toNumber(),
    swap: operation.swap_fee?.toNumber(),
  });
  return {
    operationId: operation.id,
    amountBits,
    feeBits,
    mintUrl: operation.mintUrl,
    state: operation.state,
  };
}

function projectHistory(entry: HistoryEntry): WalletSnapshot['history'][number] {
  return {
    id: entry.id,
    operationId: 'operationId' in entry ? entry.operationId ?? null : null,
    kind: entry.type,
    state: entry.state,
    amountBits: entry.amount.toNumber(),
    mintUrl: entry.mintUrl,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    error: entry.error ? sanitizeWalletErrorMessage(new Error(entry.error)) : null,
  };
}

async function buildSnapshot(entry: WalletInstanceState, manager: Manager): Promise<WalletSnapshot> {
  const [byMint, mints, history] = await Promise.all([
    manager.wallet.balances.byMint(),
    manager.mint.getAllMints(),
    manager.history.getPaginatedHistory(0, 100),
  ]);
  const balances = Object.entries(byMint).map(([mintUrl, balance]) => ({
    mintUrl,
    spendableBits: balance.spendable.toNumber(),
    reservedBits: balance.reserved.toNumber(),
    totalBits: balance.total.toNumber(),
  })).sort((left, right) => right.totalBits - left.totalBits);
  return {
    walletId: entry.walletId,
    walletName: entry.record.name,
    backend: 'cashu',
    initialized: true,
    active: entry.active,
    spendableBits: balances.reduce((total, item) => total + item.spendableBits, 0),
    reservedBits: balances.reduce((total, item) => total + item.reservedBits, 0),
    totalBits: balances.reduce((total, item) => total + item.totalBits, 0),
    balances,
    mints: mints.map((mint) => {
      const capabilities = getMintCapabilitySummary(mint.mintInfo);
      return {
        url: mint.mintUrl,
        name:
          (typeof mint.mintInfo?.name === 'string' && mint.mintInfo.name.trim())
          || (mint.name && mint.name !== mint.mintUrl ? mint.name : new URL(mint.mintUrl).hostname),
        trusted: mint.trusted,
        ...(capabilities.depositsDisabled ? { depositsDisabled: true } : {}),
        ...(capabilities.withdrawalsDisabled ? { withdrawalsDisabled: true } : {}),
        ...(capabilities.motd ? { motd: capabilities.motd } : {}),
      };
    }),
    history: history.map(projectHistory),
    updatedAt: Date.now(),
  };
}

function scheduleSnapshot(entry: WalletInstanceState, runtime: WorkerRuntime): void {
  if (entry.snapshotTimer) return;
  entry.snapshotTimer = setTimeout(() => {
    entry.snapshotTimer = null;
    if (!entry.manager) return;
    void buildSnapshot(entry, entry.manager).then((snapshot) => {
      runtime.postMessage({ type: 'wallet:snapshot', snapshot });
    }).catch(() => undefined);
  }, 30);
}

async function getInstanceState(walletId: string): Promise<WalletInstanceState> {
  const id = resolveWalletId(walletId);
  const record = await getWalletRecord(id);
  if (isNwcWalletRecord(record)) {
    throw new SharedWalletError('INVALID_REQUEST', 'NWC wallets do not use a Cashu manager.');
  }
  let entry = instances.get(id);
  if (!entry) {
    entry = {
      walletId: id,
      record,
      manager: null,
      repositories: null,
      lockedClaim: null,
      managerPromise: null,
      active: false,
      snapshotTimer: null,
      mutationTail: Promise.resolve(),
      broadcast: null,
    };
    instances.set(id, entry);
  } else {
    entry.record = record;
  }
  return entry;
}

async function initializeManager(entry: WalletInstanceState, runtime: WorkerRuntime): Promise<Manager> {
  requestDurableWalletStorage();
  const repositories = new IndexedDbRepositories({ name: cocoDbName(entry.walletId) });
  await repositories.init();
  const lockedClaim = new LockedMintClaimController();
  const seedCopy = new Uint8Array(entry.record.seed);
  const manager = await initializeCoco({
    repo: repositories,
    seedGetter: async () => new Uint8Array(seedCopy),
    plugins: [lockedClaim.createPlugin()],
    subscriptions: { slowPollingIntervalMs: 60_000, fastPollingIntervalMs: 10_000 },
  });
  entry.repositories = repositories;
  entry.lockedClaim = lockedClaim;
  entry.manager = manager;

  if (typeof BroadcastChannel !== 'undefined') {
    entry.broadcast = new BroadcastChannel(`iris-wallet:${entry.walletId}`);
    entry.broadcast.addEventListener('message', () => scheduleSnapshot(entry, runtime));
  }

  for (const event of [
    'history:updated',
    'proofs:state-changed',
    'proofs:reserved',
    'proofs:released',
    'melt-op:finalized',
    'mint-op:finalized',
    'receive-op:finalized',
    'send:pending',
  ] as const) {
    manager.on(event, () => scheduleSnapshot(entry, runtime));
  }

  if (!entry.active) {
    await manager.pauseSubscriptions();
  }
  return manager;
}

async function getManager(
  walletId: string | undefined,
  runtime: WorkerRuntime,
): Promise<{ entry: WalletInstanceState; manager: Manager }> {
  const entry = await getInstanceState(walletId ?? DEFAULT_SHARED_WALLET_ID);
  if (entry.manager) return { entry, manager: entry.manager };
  if (!entry.managerPromise) {
    entry.managerPromise = initializeManager(entry, runtime).catch((error) => {
      entry.managerPromise = null;
      throw error;
    });
  }
  const manager = await entry.managerPromise;
  return { entry, manager };
}

async function disposeInstance(walletId: string): Promise<void> {
  const entry = instances.get(walletId);
  if (!entry) return;
  if (entry.snapshotTimer) {
    clearTimeout(entry.snapshotTimer);
    entry.snapshotTimer = null;
  }
  entry.broadcast?.close();
  entry.broadcast = null;
  if (entry.manager) {
    try {
      await entry.manager.dispose();
    } catch {
      // Ignore dispose errors during deletion.
    }
  }
  if (entry.repositories && 'db' in entry.repositories) {
    const db = (entry.repositories as unknown as { db?: { close?: () => void } }).db;
    db?.close?.();
  }
  instances.delete(walletId);
}

async function serializeMutation<T>(entry: WalletInstanceState, task: () => Promise<T>): Promise<T> {
  let release = (): void => undefined;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  const previous = entry.mutationTail;
  entry.mutationTail = previous.catch(() => undefined).then(() => turn);
  await previous.catch(() => undefined);
  try {
    const locks = globalThis.navigator?.locks;
    return locks
      ? await locks.request(`iris-wallet:${entry.walletId}`, { mode: 'exclusive' }, task)
      : await task();
  } finally {
    release();
  }
}

function settledQuoteStoreFor(walletId: string): SettledExternalQuoteStore {
  return {
    read: () => readSettledExternalQuotes(walletId),
    write: (entries) => writeSettledExternalQuotes(walletId, entries),
  };
}

function paymentStatus(operation: MeltOperation): WalletPaymentResult {
  if (operation.state !== 'finalized' && operation.state !== 'pending') {
    throw new Error(`Payment is ${operation.state}.`);
  }
  return {
    ...operationResult(operation),
    status: operation.state === 'finalized' ? 'paid' : 'pending',
  };
}

function paymentQuote(operation: MeltOperation): WalletPaymentQuote {
  if (operation.state !== 'prepared') {
    throw new Error(`Payment is ${operation.state}.`);
  }
  const result = operationResult(operation);
  return {
    ...result,
    status: 'prepared',
    totalBits: result.amountBits + result.feeBits,
  };
}

/** Undefined while this wallet can't look into its own past. */
async function receivedToken(entry: { repositories: IndexedDbRepositories | null }, manager: Manager, mintUrl: string, token: string) {
  const repository = entry.repositories?.receiveOperationRepository;
  return repository && findReceived({
    all: (url) => repository.getByMintUrl(url),
    refresh: (id) => manager.ops.receive.refresh(id),
  }, mintUrl, token);
}

async function getPaymentOperation(
  manager: Manager,
  intent: WalletPaymentIntent,
): Promise<MeltOperation> {
  let operation = intent.operationId
    ? await manager.ops.melt.get(intent.operationId)
    : await manager.ops.melt.getByQuote({ mintUrl: intent.mintUrl, quoteId: intent.quoteId });
  if (!operation) {
    try {
      operation = await manager.ops.melt.prepare({
        quote: { mintUrl: intent.mintUrl, quoteId: intent.quoteId, method: 'bolt11' },
      });
    } catch (error) {
      const mintInfo = await manager.mint.getMintInfo(intent.mintUrl).catch(() => null);
      throw new Error(formatWalletMintError(error, mintInfo));
    }
  }
  if (operation.id !== intent.operationId) {
    await writePaymentIntent({ ...intent, operationId: operation.id });
  }
  return operation;
}

async function resumeWalletPayment(
  manager: Manager,
  intent: WalletPaymentIntent,
): Promise<WalletPaymentResult> {
  let operation = await getPaymentOperation(manager, intent);
  if (operation.state === 'prepared') operation = await manager.ops.melt.execute(operation.id);
  if (operation.state === 'executing' || operation.state === 'pending') {
    operation = await manager.ops.melt.refresh(operation.id);
  }
  return paymentStatus(operation);
}

type InvoicePaymentRequest = Extract<WalletWorkerRequest, {
  type: 'wallet:preparePayment' | 'wallet:payInvoice';
}>;

function assertPaymentIntentId(intentId: string): void {
  if (!/^[a-z0-9:_-]+$/i.test(intentId) || intentId.length > 128) {
    throw new Error('Invalid payment intent.');
  }
}

async function selectMintForAmount(
  manager: Manager,
  amountBits: number,
  preferredMintUrl?: string,
): Promise<string> {
  const balances = await manager.wallet.balances.byMint({ trustedOnly: true });
  const preferred = preferredMintUrl ? normalizeWalletMintUrl(preferredMintUrl) : null;
  const candidates = Object.entries(balances)
    .filter(([, balance]) => balance.spendable.toNumber() >= amountBits)
    .sort(([leftUrl, left], [rightUrl, right]) => {
      if (leftUrl === preferred) return -1;
      if (rightUrl === preferred) return 1;
      return right.spendable.toNumber() - left.spendable.toNumber();
    });
  const mintUrl = candidates[0]?.[0];
  if (!mintUrl) throw new Error('Cashu balance is too low for this payment.');
  return mintUrl;
}

async function resolvePaymentIntent(
  walletId: string,
  manager: Manager,
  request: InvoicePaymentRequest,
): Promise<WalletPaymentIntent> {
  const invoice = request.invoice.trim();
  const expectedBits = assertBits(request.expectedBits);
  if (!invoice || invoice.length > MAX_INVOICE_LENGTH) throw new Error('Invalid Lightning invoice.');
  assertPaymentIntentId(request.intentId);
  if (parseBolt11Millisats(invoice) !== expectedBits * 1_000) {
    throw new Error('Lightning invoice amount does not match the payment.');
  }
  const invoiceHash = await hashWalletInvoice(invoice);
  const existing = await readPaymentIntent(walletId, request.intentId);
  if (existing) {
    if (existing.invoiceHash !== invoiceHash || existing.expectedBits !== expectedBits) {
      throw new Error('Payment intent was already used for another invoice.');
    }
    return existing;
  }

  const mintUrl = await selectMintForAmount(manager, expectedBits, request.preferredMintUrl);
  let quote;
  try {
    quote = await manager.quotes.melt.create({
      mintUrl,
      method: 'bolt11',
      methodData: { invoice },
    });
  } catch (error) {
    const mintInfo = await manager.mint.getMintInfo(mintUrl).catch(() => null);
    throw new Error(formatWalletMintError(error, mintInfo));
  }
  if (quote.amount.toNumber() !== expectedBits) {
    throw new Error('Mint returned a quote for the wrong amount.');
  }
  const intent: WalletPaymentIntent = {
    key: request.intentId,
    walletId,
    invoiceHash,
    expectedBits,
    mintUrl,
    quoteId: quote.quoteId,
    createdAt: Date.now(),
  };
  const claimedIntent = await claimPaymentIntent(intent);
  if (claimedIntent.invoiceHash !== invoiceHash || claimedIntent.expectedBits !== expectedBits) {
    throw new Error('Payment intent was already used for another invoice.');
  }
  return claimedIntent;
}

async function listWalletsWithBalances(runtime: WorkerRuntime): Promise<{
  defaultWalletId: string;
  wallets: WalletSummary[];
}> {
  const records = await listWalletRecords();
  const summaries: WalletSummary[] = [];
  for (const record of records) {
    let spendableBits: number | undefined;
    let reservedBits: number | undefined;
    let totalBits: number | undefined;
    if (isNwcWalletRecord(record)) {
      const cached = getCachedNwcSnapshot(record.id);
      if (cached) {
        spendableBits = cached.spendableBits;
        reservedBits = cached.reservedBits;
        totalBits = cached.totalBits;
      }
      summaries.push({
        id: record.id,
        name: record.name,
        kind: record.kind,
        backend: 'nwc',
        nwcRelayHost: record.nwcRelayHost,
        nwcMethods: [...record.nwcMethods],
        ...(record.nwcLud16 ? { nwcLud16: record.nwcLud16 } : {}),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        ...(spendableBits !== undefined ? { spendableBits, reservedBits, totalBits } : {}),
      });
      continue;
    }

    const existing = instances.get(record.id);
    if (existing?.manager) {
      try {
        const snapshot = await buildSnapshot(existing, existing.manager);
        spendableBits = snapshot.spendableBits;
        reservedBits = snapshot.reservedBits;
        totalBits = snapshot.totalBits;
      } catch {
        // Leave balance omitted if snapshot lookup fails.
      }
    }
    summaries.push({
      id: record.id,
      name: record.name,
      kind: record.kind,
      backend: 'cashu',
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(spendableBits !== undefined ? { spendableBits, reservedBits, totalBits } : {}),
    });
  }
  void runtime;
  return {
    defaultWalletId: DEFAULT_SHARED_WALLET_ID,
    wallets: summaries,
  };
}

async function executeCommand(
  request: WalletWorkerRequest,
  runtime: WorkerRuntime,
): Promise<{ result: WalletWorkerResult; mutatedWallet?: WalletInstanceState; pushedSnapshot?: WalletSnapshot }> {
  switch (request.type) {
    case 'wallet:listWallets':
      return { result: await listWalletsWithBalances(runtime) };
    case 'wallet:createWallet': {
      const created = await createWalletRecord(request.input ?? {});
      return {
        result: {
          id: created.id,
          name: created.name,
          kind: created.kind,
          backend: 'cashu',
          createdAt: created.createdAt,
          updatedAt: created.updatedAt,
          spendableBits: 0,
          reservedBits: 0,
          totalBits: 0,
        },
      };
    }
    case 'wallet:connectNwcWallet': {
      const { summary } = await connectAndSaveNwcWallet(request.input);
      return { result: summary };
    }
    case 'wallet:renameWallet': {
      const updated = await renameWalletRecord(request.walletId, request.name);
      if (isNwcWalletRecord(updated)) {
        const cached = getCachedNwcSnapshot(updated.id);
        if (cached) cached.walletName = updated.name;
        return {
          result: {
            id: updated.id,
            name: updated.name,
            kind: updated.kind,
            backend: 'nwc',
            nwcRelayHost: updated.nwcRelayHost,
            nwcMethods: [...updated.nwcMethods],
            ...(updated.nwcLud16 ? { nwcLud16: updated.nwcLud16 } : {}),
            createdAt: updated.createdAt,
            updatedAt: updated.updatedAt,
          },
          ...(cached ? { pushedSnapshot: cached } : {}),
        };
      }
      const entry = instances.get(updated.id);
      if (entry) entry.record = updated;
      return {
        result: {
          id: updated.id,
          name: updated.name,
          kind: updated.kind,
          backend: 'cashu',
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
        },
        mutatedWallet: entry,
      };
    }
    case 'wallet:importWallet': {
      const created = await createWalletRecord({
        name: request.input.name,
        kind: request.input.kind,
        secret: request.input.secret,
      });
      return {
        result: {
          id: created.id,
          name: created.name,
          kind: created.kind,
          backend: 'cashu',
          createdAt: created.createdAt,
          updatedAt: created.updatedAt,
          spendableBits: 0,
          reservedBits: 0,
          totalBits: 0,
        },
      };
    }
    case 'wallet:deleteWallet': {
      const walletId = resolveWalletId(request.walletId);
      if (walletId === DEFAULT_SHARED_WALLET_ID) {
        throw new SharedWalletError('INVALID_REQUEST', 'The default wallet cannot be deleted.');
      }
      const record = await getWalletRecord(walletId);
      if (isNwcWalletRecord(record)) {
        clearNwcWalletCache(walletId);
        await deleteWalletRecord(walletId);
        return { result: { ok: true } };
      }
      const { entry, manager } = await getManager(walletId, runtime);
      const snapshot = await buildSnapshot(entry, manager);
      if (snapshot.totalBits > 0) {
        throw new Error('Move or spend all funds before deleting this wallet.');
      }
      await disposeInstance(walletId);
      await deleteWalletRecord(walletId);
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(cocoDbName(walletId));
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
      return { result: { ok: true } };
    }
    case 'wallet:exportBackup': {
      const record = await getWalletRecord(request.walletId ?? DEFAULT_SHARED_WALLET_ID);
      if (isNwcWalletRecord(record)) {
        throw new SharedWalletError(
          'INVALID_REQUEST',
          'NWC wallets are backed up by your connected Lightning wallet provider, not a local recovery phrase.',
        );
      }
      return {
        result: {
          walletId: record.id,
          walletName: record.name,
          mnemonic: record.mnemonic,
          seedHex: bytesToHex(record.seed),
        },
      };
    }
    default:
      break;
  }

  const targetRecord = await getWalletRecord(resolveWalletId(request.walletId));
  if (isNwcWalletRecord(targetRecord)) {
    const nwcOutcome = await handleNwcWalletCommand(targetRecord, request);
    return {
      result: nwcOutcome.result,
      ...(nwcOutcome.snapshot ? { pushedSnapshot: nwcOutcome.snapshot } : {}),
    };
  }

  const { entry, manager } = await getManager(request.walletId, runtime);
  const serialize = <T>(task: () => Promise<T>) => serializeMutation(entry, task);

  switch (request.type) {
    case 'wallet:initialize':
    case 'wallet:getSnapshot':
      return { result: await buildSnapshot(entry, manager) };
    case 'wallet:setActive':
      entry.active = request.active;
      if (request.active) await manager.resumeSubscriptions();
      else await manager.pauseSubscriptions();
      return { result: await buildSnapshot(entry, manager) };
    case 'wallet:addMint': {
      const mintUrl = normalizeWalletMintUrl(request.mintUrl);
      await serialize(() => manager.mint.addMint(mintUrl, { trusted: true }));
      return { result: await buildSnapshot(entry, manager), mutatedWallet: entry };
    }
    case 'wallet:setMintTrusted': {
      const mintUrl = normalizeWalletMintUrl(request.mintUrl);
      await serialize(async () => {
        if (request.trusted) {
          await manager.mint.trustMint(mintUrl);
        } else {
          try {
            await manager.mint.untrustMint(mintUrl);
          } catch {
            if (!entry.repositories) throw new Error('Wallet storage is unavailable.');
            await entry.repositories.mintRepository.setMintTrusted(mintUrl, false);
          }
        }
      });
      return { result: await buildSnapshot(entry, manager), mutatedWallet: entry };
    }
    case 'wallet:removeMint': {
      const mintUrl = normalizeWalletMintUrl(request.mintUrl);
      await serialize(async () => {
        if (!entry.repositories) {
          throw new Error('Wallet storage is unavailable.');
        }
        const byMint = await manager.wallet.balances.byMint();
        const balance = byMint[mintUrl];
        const totalBits = balance ? balance.total.toNumber() : 0;
        if (totalBits > 0 && request.discardProofs !== true) {
          throw new Error(
            `This mint still holds ${totalBits} sats. Untrust it to keep your ecash, or confirm removal to discard local proofs.`,
          );
        }
        try {
          await manager.mint.untrustMint(mintUrl);
        } catch {
          await entry.repositories.mintRepository.setMintTrusted(mintUrl, false).catch(() => undefined);
        }
        if (request.discardProofs === true) {
          const [ready, inflight] = await Promise.all([
            entry.repositories.proofRepository.getReadyProofs(mintUrl),
            entry.repositories.proofRepository.getInflightProofs([mintUrl]),
          ]);
          const secrets = [...new Set([...ready, ...inflight].map((p) => p.secret))];
          if (secrets.length > 0) {
            await entry.repositories.proofRepository.deleteProofs(mintUrl, secrets);
          }
        }
        const keysets = await entry.repositories.keysetRepository.getKeysetsByMintUrl(mintUrl);
        await Promise.all(keysets.map((ks) => entry.repositories!.keysetRepository.deleteKeyset(mintUrl, ks.id)));
        await entry.repositories.mintRepository.deleteMint(mintUrl);
      });
      return { result: await buildSnapshot(entry, manager), mutatedWallet: entry };
    }
    case 'wallet:restoreMint': {
      const mintUrl = normalizeWalletMintUrl(request.mintUrl);
      await serialize(async () => {
        const existing = (await manager.mint.getAllMints()).find((item) => item.mintUrl === mintUrl);
        if (!existing) {
          await manager.mint.addMint(mintUrl, { trusted: true });
        }
        try {
          await withRestoreFetchPacing(() => manager.wallet.restore(mintUrl));
        } catch (error) {
          if (error instanceof Error && /Failed to restore some keysets/i.test(error.message)) {
            const host = new URL(mintUrl).hostname;
            throw new Error(`Could not scan all keysets on ${host}. The mint may be rate-limiting or temporarily unavailable — wait a few seconds and try again.`);
          }
          throw error;
        }
      });
      return {
        result: {
          walletId: entry.walletId,
          mintUrl,
          snapshot: await buildSnapshot(entry, manager),
        },
        mutatedWallet: entry,
      };
    }
    case 'wallet:createMintInvoice': {
      const mintUrl = normalizeWalletMintUrl(request.mintUrl);
      const amountBits = assertBits(request.amountBits);
      await requireTrustedWalletMint(manager.mint, mintUrl);
      try {
        const quote = await manager.quotes.mint.create({ mintUrl, amount: Amount.from(amountBits), method: 'bolt11' });
        const operation = await serialize(() => manager.ops.mint.prepare({ quote, amount: Amount.from(amountBits) }));
        return {
          result: {
            ...operationResult(operation),
            invoice: quote.request,
            expiresAt: quote.expiry,
          },
          mutatedWallet: entry,
        };
      } catch (error) {
        const mintInfo = await manager.mint.getMintInfo(mintUrl).catch(() => null);
        throw new Error(formatWalletMintError(error, mintInfo));
      }
    }
    case 'wallet:refreshMint': {
      const operation = await manager.ops.mint.refresh(request.operationId);
      return { result: operationResult(operation), mutatedWallet: entry };
    }
    case 'wallet:claimExternalMintQuotes':
      return {
        result: await claimExternalMintQuotes(manager, request.quotes, serialize, {
          settledStore: settledQuoteStoreFor(entry.walletId),
          deleteFailedOperation: entry.repositories
            ? (operationId) => entry.repositories!.mintOperationRepository.delete(operationId)
            : undefined,
          unreachableMints: request.skipMints?.length
            ? new Set(request.skipMints.map(normalizeWalletMintUrl))
            : undefined,
        }),
        mutatedWallet: entry,
      };
    case 'wallet:prepareLockedMintClaim':
      if (!entry.lockedClaim) throw new Error('Wallet locked-claim handler is unavailable.');
      return {
        result: await entry.lockedClaim.prepare(manager, request.quote, serialize),
      };
    case 'wallet:completeLockedMintClaim':
      if (!entry.lockedClaim || !entry.repositories) {
        throw new Error('Wallet locked-claim handler is unavailable.');
      }
      return {
        result: await entry.lockedClaim.complete(
          manager,
          entry.repositories.mintOperationRepository,
          {
            claimId: request.claimId,
            signature: request.signature,
            legacySignature: request.legacySignature,
          },
          serialize,
          settledQuoteStoreFor(entry.walletId),
        ),
        mutatedWallet: entry,
      };
    case 'wallet:sendToken': {
      const amountBits = assertBits(request.amountBits);
      const mintUrl = request.mintUrl
        ? normalizeWalletMintUrl(request.mintUrl)
        : await selectMintForAmount(manager, amountBits);
      const prepared = await serialize(() => manager.ops.send.prepare({ mintUrl, amount: Amount.from(amountBits) }));
      const executed = await serialize(() => manager.ops.send.execute(prepared.id, { memo: request.memo }));
      return {
        result: {
          ...operationResult(executed.operation),
          token: manager.wallet.encodeToken(executed.token),
        },
        mutatedWallet: entry,
      };
    }
    case 'wallet:inspectToken': {
      const token = request.token.trim();
      if (!token.startsWith('cashu') || token.length > MAX_TOKEN_LENGTH) {
        throw new Error('Invalid Cashu token.');
      }
      const metadata = getTokenMetadata(token);
      assertSatTokenUnit(metadata.unit);
      const mintUrl = normalizeWalletMintUrl(metadata.mint);
      const mint = (await manager.mint.getAllMints()).find((item) => item.mintUrl === mintUrl);
      const totalAmount = 'amount' in metadata && metadata.amount !== undefined
        ? Amount.from(metadata.amount).toNumber()
        : undefined;
      const received = await serialize(() => receivedToken(entry, manager, mintUrl, token));
      const got = received && operationResult(received);
      const back = !got && tookBack(await entry.repositories?.sendOperationRepository.getByMintUrl(mintUrl) ?? [], token);
      return {
        result: {
          mintUrl,
          unit: metadata.unit,
          memo: metadata.memo ?? null,
          ...(totalAmount !== undefined ? { amountBits: totalAmount } : {}),
          known: Boolean(mint),
          trusted: mint?.trusted === true,
          // Tells an app whose answer got lost that the money is here and not with somebody else.
          ...(back ? { received: { state: 'finalized' } } : got !== undefined ? { received: got && { state: got.state, amountBits: got.amountBits - got.feeBits } } : {}),
        },
        ...(got ? { mutatedWallet: entry } : {}),
      };
    }
    case 'wallet:receiveToken': {
      const token = request.token.trim();
      if (!token.startsWith('cashu') || token.length > MAX_TOKEN_LENGTH) {
        throw new Error('Invalid Cashu token.');
      }
      const metadata = getTokenMetadata(token);
      assertSatTokenUnit(metadata.unit);
      const mintUrl = normalizeWalletMintUrl(metadata.mint);
      const mint = (await manager.mint.getAllMints()).find((item) => item.mintUrl === mintUrl);
      if (!mint) {
        await manager.mint.addMint(mintUrl, { trusted: request.trustMint === true });
      } else if (!mint.trusted && request.trustMint === true) {
        await manager.mint.trustMint(mintUrl);
      }
      if (!(await manager.mint.isTrustedMint(mintUrl))) {
        throw new Error('Confirm that you trust this token mint before receiving.');
      }
      const before = (await entry.repositories?.receiveOperationRepository.getByMintUrl(mintUrl))?.filter((item) => item.state === 'finalized').map((item) => item.id);
      const received = await serialize(() => receivedToken(entry, manager, mintUrl, token));
      if (received?.state === 'executing') throw new Error('The mint is still working on this token. Try again in a moment.');
      if (received && before?.includes(received.id)) throw new Error('This wallet has already received this token.');
      // An earlier try whose answer got lost has just come through.
      if (received) return { result: operationResult(received), mutatedWallet: entry };
      const prepared = await serialize(() => manager.ops.receive.prepare({ token }));
      const finalized = await serialize(() => manager.ops.receive.execute(prepared.id)).catch(async (error) => {
        // The library fetches the money of a lost answer at once, and reports the lost answer all the same.
        const now = await manager.ops.receive.get(prepared.id).catch(() => null);
        if (now?.state !== 'finalized') throw error;
        return now;
      });
      return { result: operationResult(finalized), mutatedWallet: entry };
    }
    case 'wallet:preparePayment':
      return {
        result: await serialize(async () => {
          const intent = await resolvePaymentIntent(entry.walletId, manager, request);
          let operation = await getPaymentOperation(manager, intent);
          if (operation.state === 'prepared') return paymentQuote(operation);
          if (operation.state === 'executing' || operation.state === 'pending') {
            operation = await manager.ops.melt.refresh(operation.id);
          }
          return paymentStatus(operation);
        }),
        mutatedWallet: entry,
      };
    case 'wallet:executePayment': {
      assertPaymentIntentId(request.intentId);
      const intent = await readPaymentIntent(entry.walletId, request.intentId);
      if (!intent) throw new Error('Payment intent was not found.');
      return {
        result: await serialize(() => resumeWalletPayment(manager, intent)),
        mutatedWallet: entry,
      };
    }
    case 'wallet:payInvoice':
      return {
        result: await serialize(async () => {
          const intent = await resolvePaymentIntent(entry.walletId, manager, request);
          const operation = await getPaymentOperation(manager, intent);
          if (operation.state === 'prepared') {
            const quote = paymentQuote(operation);
            try {
              assertAutomaticPaymentFee(quote.feeBits, request.maxFeeBits, MAX_BITS);
            } catch (error) {
              await manager.ops.melt.cancel(operation.id);
              await deletePaymentIntent(entry.walletId, request.intentId);
              throw error;
            }
          }
          return resumeWalletPayment(manager, intent);
        }),
        mutatedWallet: entry,
      };
    case 'wallet:refreshPayment': {
      const operation = await manager.ops.melt.refresh(request.operationId);
      return { result: paymentStatus(operation), mutatedWallet: entry };
    }
    case 'wallet:cancelOperation':
      await serialize(async () => {
        if (request.kind === 'send') {
          await reclaimSendOperation(manager.ops.send, request.operationId);
        } else if (request.kind === 'receive') {
          await manager.ops.receive.cancel(request.operationId);
        } else {
          const operation = await manager.ops.melt.get(request.operationId);
          if (operation?.state === 'prepared') {
            await manager.ops.melt.cancel(request.operationId);
          } else {
            await manager.ops.melt.reclaim(request.operationId);
          }
        }
      });
      return { result: { ok: true }, mutatedWallet: entry };
  }
}

function paymentMayHaveStarted(request: WalletWorkerRequest, error: unknown): boolean {
  if (request.type !== 'wallet:payInvoice' && request.type !== 'wallet:executePayment') return false;
  if (error instanceof Error && /balance|invoice amount|invalid payment|wrong amount|fee.*limit|intent.*not found/i.test(error.message)) {
    return false;
  }
  return true;
}

export function createWalletWorkerRequestHandler(runtime: WorkerRuntime) {
  return async (request: WalletWorkerRequest): Promise<void> => {
    try {
      const { result, mutatedWallet, pushedSnapshot } = await executeCommand(request, runtime);
      runtime.postMessage({ type: 'wallet:result', requestId: request.requestId, result });
      if (pushedSnapshot) {
        runtime.postMessage({ type: 'wallet:snapshot', snapshot: pushedSnapshot });
      }
      if (mutatedWallet) {
        scheduleSnapshot(mutatedWallet, runtime);
        mutatedWallet.broadcast?.postMessage('changed');
      }
    } catch (error) {
      runtime.postMessage({
        type: 'wallet:error',
        requestId: request.requestId,
        code: error instanceof SharedWalletError ? error.code : undefined,
        message: sanitizeWalletErrorMessage(error),
        paymentStarted: paymentMayHaveStarted(request, error),
      });
    }
  };
}

export type WalletOperation = MintOperation | MeltOperation | SendOperation | ReceiveOperation;
