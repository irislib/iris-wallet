import {
  SharedWalletError,
  type SharedWalletBridgeEngine,
  type SharedWalletErrorCode,
} from '@iris/wallet';
import type {
  WalletBackupSecret,
  WalletClaimExternalQuotesResult,
  WalletConnectNwcInput,
  WalletCreateInput,
  WalletExternalMintQuote,
  WalletImportInput,
  WalletListResult,
  WalletLockedMintQuote,
  WalletMintInvoice,
  WalletPaymentQuote,
  WalletPaymentResult,
  WalletPreparedLockedMintClaim,
  WalletPreparedOperation,
  WalletPurpose,
  WalletRestoreMintResult,
  WalletSnapshot,
  WalletSummary,
  WalletTokenPreview,
  WalletTokenResult,
} from './walletTypes';
import type {
  WalletWorkerCommand,
  WalletWorkerRequest,
  WalletWorkerResponse,
  WalletWorkerResult,
} from '../workers/walletWorkerProtocol';

const DEFAULT_TIMEOUT_MS = 20_000;
const PAYMENT_TIMEOUT_MS = 45_000;
const CLAIM_TIMEOUT_MS = 45_000;
const RESTORE_TIMEOUT_MS = 120_000;
const TOKEN_HARD_TIMEOUT_MS = 120_000;

type PendingRequest = {
  resolve(value: WalletWorkerResult): void;
  reject(reason: Error): void;
  timeout: ReturnType<typeof setTimeout> | null;
  hardTimeout: ReturnType<typeof setTimeout> | null;
  movement: 'payment' | 'token' | null;
};

let worker: Worker | null = null;
let nextRequestId = 0;
const pending = new Map<string, PendingRequest>();
const snapshotListeners = new Set<(snapshot: WalletSnapshot) => void>();

function clearRequestTimeouts(request: PendingRequest): void {
  if (request.timeout) clearTimeout(request.timeout);
  if (request.hardTimeout) clearTimeout(request.hardTimeout);
}

function rejectPending(message: string): void {
  for (const request of pending.values()) {
    clearRequestTimeouts(request);
    request.reject(new SharedWalletError('OPERATION_FAILED', message, request.movement !== null));
  }
  pending.clear();
}

function stopWorker(target: Worker, message: string): void {
  if (worker !== target) return;
  worker = null;
  target.terminate();
  rejectPending(message);
}

function handleMessage(event: MessageEvent<WalletWorkerResponse>): void {
  const message = event.data;
  if (message.type === 'wallet:snapshot') {
    for (const listener of snapshotListeners) listener(message.snapshot);
    return;
  }
  const request = pending.get(message.requestId);
  if (!request) return;
  pending.delete(message.requestId);
  clearRequestTimeouts(request);
  if (message.type === 'wallet:error') {
    const code = (message.code as SharedWalletErrorCode | undefined) ?? 'OPERATION_FAILED';
    request.reject(new SharedWalletError(
      code,
      message.message,
      message.paymentStarted || request.movement === 'token',
    ));
  } else {
    request.resolve(message.result);
  }
}

function getWorker(): Worker {
  if (worker) return worker;
  if (typeof Worker === 'undefined') throw new Error('Wallet workers are unavailable.');
  const target = new Worker(new URL('../workers/wallet.worker.ts', import.meta.url), {
    type: 'module',
    name: 'iris-wallet-engine',
  });
  worker = target;
  target.addEventListener('message', (event) => {
    if (worker === target) handleMessage(event);
  });
  target.addEventListener('error', () => {
    stopWorker(target, 'Wallet worker stopped unexpectedly. Reopen the wallet to reconcile it.');
  });
  return target;
}

export async function requestWallet<T extends WalletWorkerResult = WalletWorkerResult>(
  command: WalletWorkerCommand,
): Promise<T> {
  const target = getWorker();
  const requestId = `${Date.now().toString(36)}-${(++nextRequestId).toString(36)}`;
  const payment = command.type === 'wallet:payInvoice' || command.type === 'wallet:executePayment';
  const externalClaim = command.type === 'wallet:claimExternalMintQuotes'
    || command.type === 'wallet:prepareLockedMintClaim'
    || command.type === 'wallet:completeLockedMintClaim';
  const movement = payment ? 'payment' : command.type === 'wallet:sendToken' ? 'token' : null;
  const timeoutMs = payment
    ? PAYMENT_TIMEOUT_MS
    : externalClaim
      ? CLAIM_TIMEOUT_MS
      : command.type === 'wallet:restoreMint'
        ? RESTORE_TIMEOUT_MS
        : DEFAULT_TIMEOUT_MS;

  return new Promise<T>((resolve, reject) => {
    const request: PendingRequest = {
      resolve: (value) => resolve(value as T),
      reject,
      timeout: null,
      hardTimeout: null,
      movement,
    };
    request.timeout = setTimeout(() => {
      request.timeout = null;
      if (movement === 'token') return;
      stopWorker(
        target,
        payment
          ? 'Payment status is uncertain. Refresh the wallet to reconcile it before retrying.'
          : 'Wallet operation timed out. The wallet worker was restarted; please retry.',
      );
    }, timeoutMs);
    if (movement === 'token') {
      request.hardTimeout = setTimeout(() => {
        request.hardTimeout = null;
        stopWorker(target, 'Token creation stalled. Refresh the wallet to reconcile it before retrying.');
      }, TOKEN_HARD_TIMEOUT_MS);
    }
    pending.set(requestId, request);
    target.postMessage({ ...command, requestId } satisfies WalletWorkerRequest);
  });
}

export function subscribeWalletSnapshots(listener: (snapshot: WalletSnapshot) => void): () => void {
  snapshotListeners.add(listener);
  return () => snapshotListeners.delete(listener);
}

/**
 * Bridge engine wired into /bridge — strictly excludes top-level-only secret export/import/delete.
 */
export function createBridgeEngine(): SharedWalletBridgeEngine {
  return {
    listWallets: () => requestWallet<WalletListResult>({ type: 'wallet:listWallets' }),
    createWallet: (input: WalletCreateInput) => (
      requestWallet<WalletSummary>({ type: 'wallet:createWallet', input })
    ),
    renameWallet: (walletId: string, name: string) => (
      requestWallet<WalletSummary>({ type: 'wallet:renameWallet', walletId, name })
    ),
    initialize: (walletId: string) => (
      requestWallet<WalletSnapshot>({ type: 'wallet:initialize', walletId })
    ),
    getSnapshot: (walletId: string) => (
      requestWallet<WalletSnapshot>({ type: 'wallet:getSnapshot', walletId })
    ),
    setActive: (walletId: string, active: boolean) => (
      requestWallet<WalletSnapshot>({ type: 'wallet:setActive', walletId, active })
    ),
    addMint: (walletId: string, mintUrl: string) => (
      requestWallet<WalletSnapshot>({ type: 'wallet:addMint', walletId, mintUrl })
    ),
    setMintTrusted: (walletId: string, mintUrl: string, trusted: boolean) => (
      requestWallet<WalletSnapshot>({ type: 'wallet:setMintTrusted', walletId, mintUrl, trusted })
    ),
    createMintInvoice: (walletId: string, mintUrl: string, amountBits: number) => (
      requestWallet<WalletMintInvoice>({ type: 'wallet:createMintInvoice', walletId, mintUrl, amountBits })
    ),
    refreshMint: (walletId: string, operationId: string) => (
      requestWallet<WalletPreparedOperation>({ type: 'wallet:refreshMint', walletId, operationId })
    ),
    claimExternalMintQuotes: (walletId: string, quotes: WalletExternalMintQuote[], skipMints?: string[]) => (
      requestWallet<WalletClaimExternalQuotesResult>({
        type: 'wallet:claimExternalMintQuotes',
        walletId,
        quotes,
        ...(skipMints?.length ? { skipMints } : {}),
      })
    ),
    prepareLockedMintClaim: (walletId: string, quote: WalletLockedMintQuote) => (
      requestWallet<WalletPreparedLockedMintClaim>({ type: 'wallet:prepareLockedMintClaim', walletId, quote })
    ),
    completeLockedMintClaim: (walletId: string, claimId: string, signature: string, legacySignature?: string) => (
      requestWallet<WalletPreparedOperation>({
        type: 'wallet:completeLockedMintClaim',
        walletId,
        claimId,
        signature,
        ...(legacySignature ? { legacySignature } : {}),
      })
    ),
    sendToken: (walletId: string, input: { mintUrl?: string; amountBits: number; memo?: string; purpose?: WalletPurpose }) => (
      requestWallet<WalletTokenResult>({
        type: 'wallet:sendToken',
        walletId,
        mintUrl: input.mintUrl,
        amountBits: input.amountBits,
        memo: input.memo,
        purpose: input.purpose,
      })
    ),
    inspectToken: (walletId: string, token: string) => (
      requestWallet<WalletTokenPreview>({ type: 'wallet:inspectToken', walletId, token })
    ),
    receiveToken: (walletId: string, token: string, trustMint = false) => (
      requestWallet<WalletPreparedOperation>({ type: 'wallet:receiveToken', walletId, token, trustMint })
    ),
    preparePayment: (walletId: string, input) => (
      requestWallet<WalletPaymentQuote | WalletPaymentResult>({
        type: 'wallet:preparePayment',
        walletId,
        ...input,
      })
    ),
    executePayment: (walletId: string, intentId: string, purpose?: WalletPurpose) => (
      requestWallet<WalletPaymentResult>({ type: 'wallet:executePayment', walletId, intentId, purpose })
    ),
    payInvoice: (walletId: string, input) => (
      requestWallet<WalletPaymentResult>({
        type: 'wallet:payInvoice',
        walletId,
        ...input,
      })
    ),
    refreshPayment: (walletId: string, operationId: string) => (
      requestWallet<WalletPaymentResult>({ type: 'wallet:refreshPayment', walletId, operationId })
    ),
    cancelOperation: (walletId: string, operationId: string, kind: 'send' | 'receive' | 'melt') => (
      requestWallet<{ ok: true }>({ type: 'wallet:cancelOperation', walletId, operationId, kind })
    ),
    subscribeSnapshots: subscribeWalletSnapshots,
  };
}

export const walletTopLevelApi = {
  ...createBridgeEngine(),
  exportBackup: (walletId?: string) => (
    requestWallet<WalletBackupSecret>({ type: 'wallet:exportBackup', walletId })
  ),
  importWallet: (input: WalletImportInput) => (
    requestWallet<WalletSummary>({ type: 'wallet:importWallet', input })
  ),
  connectNwcWallet: (input: WalletConnectNwcInput) => (
    requestWallet<WalletSummary>({ type: 'wallet:connectNwcWallet', input })
  ),
  deleteWallet: (walletId: string) => (
    requestWallet<{ ok: true }>({ type: 'wallet:deleteWallet', walletId })
  ),
  removeMint: (walletId: string, mintUrl: string, discardProofs = false) => (
    requestWallet<WalletSnapshot>({
      type: 'wallet:removeMint',
      walletId,
      mintUrl,
      ...(discardProofs ? { discardProofs: true } : {}),
    })
  ),
  restoreMint: (walletId: string, mintUrl: string) => (
    requestWallet<WalletRestoreMintResult>({ type: 'wallet:restoreMint', walletId, mintUrl })
  ),
};
