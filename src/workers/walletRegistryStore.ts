import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import {
  DEFAULT_SHARED_WALLET_ID,
  SharedWalletError,
  normalizeSharedWalletId,
  normalizeSharedWalletKind,
  normalizeSharedWalletName,
} from '@iris/wallet';
import type { WalletKind, WalletSummary } from '../lib/walletTypes';

const DB_NAME = 'iris-wallet-meta-v1';
const DB_VERSION = 1;
const STORE_NAME = 'meta';
const REGISTRY_KEY = 'wallets-v1';
const MAX_SETTLED_EXTERNAL_QUOTES = 5_000;

type MetaRecord = { key: string; value: unknown };

export type CashuWalletRecord = {
  id: string;
  name: string;
  kind: WalletKind;
  backend?: 'cashu';
  seed: Uint8Array;
  mnemonic: string | null;
  createdAt: number;
  updatedAt: number;
};

export type NwcWalletRecord = {
  id: string;
  name: string;
  kind: 'custom';
  backend: 'nwc';
  nwcUri: string;
  nwcRelayHost: string;
  nwcMethods: string[];
  nwcLud16?: string;
  createdAt: number;
  updatedAt: number;
};

export type StoredWalletRecord = CashuWalletRecord | NwcWalletRecord;

export function isNwcWalletRecord(record: StoredWalletRecord): record is NwcWalletRecord {
  return record.backend === 'nwc';
}

export type WalletPaymentIntent = {
  key: string;
  walletId: string;
  invoiceHash: string;
  expectedBits: number;
  mintUrl: string;
  quoteId: string;
  operationId?: string;
  createdAt: number;
};

export type ExternalQuoteSettlementStatus = 'issued' | 'expired' | 'not_found';

export type ExternalQuoteSettlement = {
  status: ExternalQuoteSettlementStatus;
  updatedAt: number;
};

export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error('Invalid hex seed.');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function parseWalletSecretInput(raw: string): { seed: Uint8Array; mnemonic: string | null } {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    throw new Error('Enter a 12/24-word recovery phrase or 128-character hex seed.');
  }
  const lowered = trimmed.toLowerCase();
  if (/^[0-9a-f]{128}$/.test(lowered)) {
    return { seed: hexToBytes(lowered), mnemonic: null };
  }
  if (validateMnemonic(lowered, wordlist)) {
    return { seed: new Uint8Array(mnemonicToSeedSync(lowered)), mnemonic: lowered };
  }
  throw new Error('Invalid recovery phrase or 64-byte hex seed.');
}

function generateWalletSecret(): { seed: Uint8Array; mnemonic: string } {
  const mnemonic = generateMnemonic(wordlist, 128);
  const seed = new Uint8Array(mnemonicToSeedSync(mnemonic));
  return { seed, mnemonic };
}

let persistenceRequested = false;
export function requestDurableWalletStorage(): void {
  if (persistenceRequested) return;
  persistenceRequested = true;
  try {
    void globalThis.navigator?.storage?.persist?.().catch(() => undefined);
  } catch {
    // Storage persistence is best-effort.
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Unable to open wallet metadata.'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Wallet metadata failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Wallet metadata was aborted.'));
  });
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

function isStoredWalletRecord(value: unknown): value is StoredWalletRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== 'string'
    || typeof record.name !== 'string'
    || typeof record.createdAt !== 'number'
    || typeof record.updatedAt !== 'number'
  ) {
    return false;
  }
  if (record.backend === 'nwc') {
    return (
      typeof record.nwcUri === 'string'
      && record.nwcUri.startsWith('nostr+walletconnect:')
      && typeof record.nwcRelayHost === 'string'
      && Array.isArray(record.nwcMethods)
    );
  }
  return (
    (record.kind === 'main' || record.kind === 'routing' || record.kind === 'custom')
    && record.seed instanceof Uint8Array
    && record.seed.byteLength === 64
  );
}

function toSummary(record: StoredWalletRecord): WalletSummary {
  if (isNwcWalletRecord(record)) {
    return {
      id: record.id,
      name: record.name,
      kind: record.kind,
      backend: 'nwc',
      nwcRelayHost: record.nwcRelayHost,
      nwcMethods: [...record.nwcMethods],
      ...(record.nwcLud16 ? { nwcLud16: record.nwcLud16 } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    backend: 'cashu',
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function slugifyWalletId(name: string, existingIds: Set<string>): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || 'wallet';
  const suffix = bytesToHex(crypto.getRandomValues(new Uint8Array(3)));
  let candidate = `${base}-${suffix}`;
  while (existingIds.has(candidate) || candidate === DEFAULT_SHARED_WALLET_ID) {
    candidate = `${base}-${bytesToHex(crypto.getRandomValues(new Uint8Array(4)))}`;
  }
  return candidate;
}

async function readOrInitRegistryInTx(store: IDBObjectStore): Promise<{
  records: StoredWalletRecord[];
  mutated: boolean;
}> {
  const existing = await requestValue<MetaRecord | undefined>(store.get(REGISTRY_KEY));
  const records: StoredWalletRecord[] = Array.isArray(existing?.value)
    ? existing.value.filter(isStoredWalletRecord).map((entry) => (
      isNwcWalletRecord(entry)
        ? {
          ...entry,
          kind: 'custom',
          backend: 'nwc',
          nwcMethods: entry.nwcMethods.filter((m): m is string => typeof m === 'string'),
        }
        : {
          ...entry,
          backend: 'cashu',
          seed: new Uint8Array(entry.seed),
          mnemonic: typeof entry.mnemonic === 'string' ? entry.mnemonic : null,
        }
    ))
    : [];

  let mutated = false;
  if (!records.some((entry) => entry.id === DEFAULT_SHARED_WALLET_ID)) {
    const now = Date.now();
    const { seed, mnemonic } = generateWalletSecret();
    records.unshift({
      id: DEFAULT_SHARED_WALLET_ID,
      name: 'Main Wallet',
      kind: 'main',
      seed,
      mnemonic,
      createdAt: now,
      updatedAt: now,
    });
    mutated = true;
  }

  if (mutated) {
    store.put({ key: REGISTRY_KEY, value: records } satisfies MetaRecord);
    requestDurableWalletStorage();
  }

  return { records, mutated };
}

export async function listWalletRecords(): Promise<StoredWalletRecord[]> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const { records } = await readOrInitRegistryInTx(store);
    await transactionDone(transaction);
    return records;
  } finally {
    database.close();
  }
}

export async function listWalletSummaries(): Promise<WalletSummary[]> {
  const records = await listWalletRecords();
  return records.map(toSummary);
}

export async function getWalletRecord(walletId: string): Promise<StoredWalletRecord> {
  const normalized = normalizeSharedWalletId(walletId) ?? DEFAULT_SHARED_WALLET_ID;
  const records = await listWalletRecords();
  const found = records.find((entry) => entry.id === normalized);
  if (!found) {
    throw new SharedWalletError('WALLET_NOT_FOUND', `Wallet "${normalized}" was not found.`);
  }
  return found;
}

export async function createWalletRecord(input: {
  name?: string;
  kind?: WalletKind;
  secret?: string;
} = {}): Promise<StoredWalletRecord> {
  const kind = normalizeSharedWalletKind(input.kind);
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const { records } = await readOrInitRegistryInTx(store);
    const defaultName = kind === 'routing'
      ? 'Routing Pocket'
      : `Wallet ${records.length + 1}`;
    const name = normalizeSharedWalletName(input.name) ?? defaultName;
    const existingIds = new Set(records.map((entry) => entry.id));
    const id = slugifyWalletId(name, existingIds);
    const { seed, mnemonic } = input.secret
      ? parseWalletSecretInput(input.secret)
      : generateWalletSecret();
    const now = Date.now();
    const created: StoredWalletRecord = {
      id,
      name,
      kind,
      seed,
      mnemonic,
      createdAt: now,
      updatedAt: now,
    };
    const next = [...records, created];
    store.put({ key: REGISTRY_KEY, value: next } satisfies MetaRecord);
    await transactionDone(transaction);
    requestDurableWalletStorage();
    return created;
  } finally {
    database.close();
  }
}

export async function createNwcWalletRecord(input: {
  name?: string;
  uri: string;
  relayHost: string;
  methods: string[];
  lud16?: string;
}): Promise<NwcWalletRecord> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const { records } = await readOrInitRegistryInTx(store);
    const name = normalizeSharedWalletName(input.name) ?? 'NWC Wallet';
    const existingIds = new Set(records.map((entry) => entry.id));
    const id = slugifyWalletId(name, existingIds);
    const now = Date.now();
    const created: NwcWalletRecord = {
      id,
      name,
      kind: 'custom',
      backend: 'nwc',
      nwcUri: input.uri.trim(),
      nwcRelayHost: input.relayHost,
      nwcMethods: [...input.methods],
      ...(input.lud16 ? { nwcLud16: input.lud16 } : {}),
      createdAt: now,
      updatedAt: now,
    };
    store.put({ key: REGISTRY_KEY, value: [...records, created] } satisfies MetaRecord);
    await transactionDone(transaction);
    requestDurableWalletStorage();
    return created;
  } finally {
    database.close();
  }
}

export async function renameWalletRecord(walletId: string, name: string): Promise<StoredWalletRecord> {
  const normalizedId = normalizeSharedWalletId(walletId);
  const normalizedName = normalizeSharedWalletName(name);
  if (!normalizedId || !normalizedName) {
    throw new SharedWalletError('INVALID_REQUEST', 'Valid wallet ID and name are required.');
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const { records } = await readOrInitRegistryInTx(store);
    const target = records.find((entry) => entry.id === normalizedId);
    if (!target) {
      throw new SharedWalletError('WALLET_NOT_FOUND', `Wallet "${normalizedId}" was not found.`);
    }
    target.name = normalizedName;
    target.updatedAt = Date.now();
    store.put({ key: REGISTRY_KEY, value: records } satisfies MetaRecord);
    await transactionDone(transaction);
    return target;
  } finally {
    database.close();
  }
}

export async function deleteWalletRecord(walletId: string): Promise<void> {
  const normalizedId = normalizeSharedWalletId(walletId);
  if (!normalizedId || normalizedId === DEFAULT_SHARED_WALLET_ID) {
    throw new SharedWalletError('INVALID_REQUEST', 'The default wallet cannot be deleted.');
  }
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const { records } = await readOrInitRegistryInTx(store);
    const next = records.filter((entry) => entry.id !== normalizedId);
    if (next.length === records.length) {
      throw new SharedWalletError('WALLET_NOT_FOUND', `Wallet "${normalizedId}" was not found.`);
    }
    store.put({ key: REGISTRY_KEY, value: next } satisfies MetaRecord);
    store.delete(`settled:${normalizedId}`);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

function intentStorageKey(walletId: string, intentId: string): string {
  return `payment:${walletId}:${intentId}`;
}

export async function readPaymentIntent(
  walletId: string,
  intentId: string,
): Promise<WalletPaymentIntent | null> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const record = await requestValue<MetaRecord | undefined>(
      transaction.objectStore(STORE_NAME).get(intentStorageKey(walletId, intentId)),
    );
    await transactionDone(transaction);
    return record?.value && typeof record.value === 'object'
      ? record.value as WalletPaymentIntent
      : null;
  } finally {
    database.close();
  }
}

export async function writePaymentIntent(intent: WalletPaymentIntent): Promise<void> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put({
      key: intentStorageKey(intent.walletId, intent.key),
      value: intent,
    } satisfies MetaRecord);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function claimPaymentIntent(intent: WalletPaymentIntent): Promise<WalletPaymentIntent> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const key = intentStorageKey(intent.walletId, intent.key);
    const existing = await requestValue<MetaRecord | undefined>(store.get(key));
    if (!existing) {
      store.add({ key, value: intent } satisfies MetaRecord);
    }
    await transactionDone(transaction);
    return existing?.value && typeof existing.value === 'object'
      ? existing.value as WalletPaymentIntent
      : intent;
  } finally {
    database.close();
  }
}

export async function deletePaymentIntent(walletId: string, intentId: string): Promise<void> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).delete(intentStorageKey(walletId, intentId));
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function hashWalletInvoice(invoice: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(invoice));
  return bytesToHex(new Uint8Array(digest));
}

function isValidSettlement(value: unknown): value is ExternalQuoteSettlement {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<ExternalQuoteSettlement>;
  return (
    (entry.status === 'issued' || entry.status === 'expired' || entry.status === 'not_found')
    && typeof entry.updatedAt === 'number'
    && Number.isFinite(entry.updatedAt)
  );
}

export async function readSettledExternalQuotes(
  walletId: string,
): Promise<Record<string, ExternalQuoteSettlement>> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const record = await requestValue<MetaRecord | undefined>(
      transaction.objectStore(STORE_NAME).get(`settled:${walletId}`),
    );
    await transactionDone(transaction);
    if (!record?.value || typeof record.value !== 'object') return {};
    const result: Record<string, ExternalQuoteSettlement> = {};
    for (const [key, value] of Object.entries(record.value as Record<string, unknown>)) {
      if (isValidSettlement(value)) result[key] = value;
    }
    return result;
  } finally {
    database.close();
  }
}

export async function writeSettledExternalQuotes(
  walletId: string,
  entries: Record<string, ExternalQuoteSettlement>,
): Promise<void> {
  const trimmedEntries = Object.entries(entries)
    .filter(([, value]) => isValidSettlement(value))
    .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
    .slice(0, MAX_SETTLED_EXTERNAL_QUOTES);
  const compacted = Object.fromEntries(trimmedEntries);
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put({
      key: `settled:${walletId}`,
      value: compacted,
    } satisfies MetaRecord);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}
