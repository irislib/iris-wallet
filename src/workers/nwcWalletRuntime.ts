import { parseBolt11Millisats } from '@iris/nostr-content/bolt11';
import { SharedWalletError } from '@iris/wallet';
import type {
  WalletMintInvoice,
  WalletPaymentQuote,
  WalletPaymentResult,
  WalletSnapshot,
  WalletSummary,
} from '../lib/walletTypes';
import { nwcSourceUrl, openNwcClient, parseNwcConnection } from './nwcClient';
import {
  createNwcWalletRecord,
  type NwcWalletRecord,
} from './walletRegistryStore';
import type { WalletWorkerRequest, WalletWorkerResult } from './walletWorkerProtocol';

const MAX_INVOICE_LENGTH = 20_000;
const MAX_BITS = 100_000_000;

type PreparedNwcIntent = {
  walletId: string;
  intentId: string;
  invoice: string;
  expectedBits: number;
  createdAt: number;
};

const cachedNwcSnapshots = new Map<string, WalletSnapshot>();
const preparedNwcIntents = new Map<string, PreparedNwcIntent>();
const paidNwcIntents = new Map<string, WalletPaymentResult>();
const inFlightNwcIntents = new Set<string>();

function intentMapKey(walletId: string, intentId: string): string {
  return `${walletId}:${intentId}`;
}

function assertBits(value: number): number {
  const bits = Math.floor(value);
  if (!Number.isSafeInteger(bits) || bits <= 0 || bits > MAX_BITS) {
    throw new Error('Amount must be between 1 and 100,000,000 sats.');
  }
  return bits;
}

function assertInvoiceMatchesAmount(rawInvoice: string, expectedBits: number): string {
  const invoice = rawInvoice.trim().replace(/^lightning:/i, '').trim();
  if (!invoice || invoice.length > MAX_INVOICE_LENGTH) {
    throw new Error('Invalid Lightning invoice.');
  }
  const bits = assertBits(expectedBits);
  const millisats = parseBolt11Millisats(invoice);
  if (millisats === null) {
    throw new Error('Lightning invoice must include an exact sat amount.');
  }
  if (millisats !== bits * 1000) {
    throw new Error('Invoice amount does not match the requested payment amount.');
  }
  return invoice;
}

function assertIntentId(intentId: string): void {
  if (!intentId || intentId.length > 120 || !/^[a-zA-Z0-9._:-]+$/.test(intentId)) {
    throw new Error('Invalid payment intent identifier.');
  }
}

export function getCachedNwcSnapshot(walletId: string): WalletSnapshot | null {
  return cachedNwcSnapshots.get(walletId) ?? null;
}

export function clearNwcWalletCache(walletId: string): void {
  cachedNwcSnapshots.delete(walletId);
  for (const key of [...preparedNwcIntents.keys()]) {
    if (key.startsWith(`${walletId}:`)) preparedNwcIntents.delete(key);
  }
  for (const key of [...paidNwcIntents.keys()]) {
    if (key.startsWith(`${walletId}:`)) paidNwcIntents.delete(key);
  }
}

export async function connectAndSaveNwcWallet(input: {
  name?: string;
  uri: string;
}): Promise<{ record: NwcWalletRecord; summary: WalletSummary }> {
  const connection = parseNwcConnection(input.uri);
  const client = await openNwcClient(connection);
  try {
    const info = await client.connect();
    let alias: string | undefined;
    try {
      const detailed = await client.getInfo();
      alias = detailed.alias;
    } catch {
      // get_info is optional in NIP-47.
    }
    let balanceBits = 0;
    try {
      balanceBits = await client.getBalanceBits();
    } catch {
      // get_balance is optional in NIP-47.
    }

    const fallbackName = alias || (connection.lud16 ? connection.lud16.split('@')[1] : undefined) || `NWC (${connection.relayHost})`;
    const record = await createNwcWalletRecord({
      name: input.name?.trim() || fallbackName,
      uri: input.uri.trim(),
      relayHost: connection.relayHost,
      methods: info.methods,
      lud16: connection.lud16,
    });

    const source = nwcSourceUrl(record.nwcRelayHost);
    cachedNwcSnapshots.set(record.id, {
      walletId: record.id,
      walletName: record.name,
      backend: 'nwc',
      nwcRelayHost: record.nwcRelayHost,
      nwcMethods: [...record.nwcMethods],
      ...(record.nwcLud16 ? { nwcLud16: record.nwcLud16 } : {}),
      initialized: true,
      active: true,
      spendableBits: balanceBits,
      reservedBits: 0,
      totalBits: balanceBits,
      balances: [{ mintUrl: source, spendableBits: balanceBits, reservedBits: 0, totalBits: balanceBits }],
      mints: [],
      history: [],
      updatedAt: Date.now(),
    });

    const summary: WalletSummary = {
      id: record.id,
      name: record.name,
      kind: record.kind,
      backend: 'nwc',
      nwcRelayHost: record.nwcRelayHost,
      nwcMethods: [...record.nwcMethods],
      ...(record.nwcLud16 ? { nwcLud16: record.nwcLud16 } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      spendableBits: balanceBits,
      reservedBits: 0,
      totalBits: balanceBits,
    };
    return { record, summary };
  } finally {
    client.close();
  }
}

export async function fetchNwcSnapshot(
  record: NwcWalletRecord,
  active: boolean,
): Promise<WalletSnapshot> {
  const connection = parseNwcConnection(record.nwcUri);
  const client = await openNwcClient(connection);
  try {
    const info = await client.connect();
    const [balanceBits, history] = await Promise.all([
      client.getBalanceBits().catch(() => cachedNwcSnapshots.get(record.id)?.spendableBits ?? 0),
      client.listHistory(25).catch(() => cachedNwcSnapshots.get(record.id)?.history ?? []),
    ]);
    const source = nwcSourceUrl(record.nwcRelayHost);
    const snapshot: WalletSnapshot = {
      walletId: record.id,
      walletName: record.name,
      backend: 'nwc',
      nwcRelayHost: record.nwcRelayHost,
      nwcMethods: info.methods.length > 0 ? info.methods : [...record.nwcMethods],
      ...(record.nwcLud16 ? { nwcLud16: record.nwcLud16 } : {}),
      initialized: true,
      active,
      spendableBits: balanceBits,
      reservedBits: 0,
      totalBits: balanceBits,
      balances: [{ mintUrl: source, spendableBits: balanceBits, reservedBits: 0, totalBits: balanceBits }],
      mints: [],
      history,
      updatedAt: Date.now(),
    };
    cachedNwcSnapshots.set(record.id, snapshot);
    return snapshot;
  } finally {
    client.close();
  }
}

async function payNwcInvoice(
  record: NwcWalletRecord,
  invoice: string,
  expectedBits: number,
  intentId: string,
): Promise<{ payment: WalletPaymentResult; snapshot?: WalletSnapshot }> {
  const key = intentMapKey(record.id, intentId);
  const existingPaid = paidNwcIntents.get(key);
  if (existingPaid) {
    return { payment: existingPaid };
  }
  if (inFlightNwcIntents.has(key)) {
    throw new Error('This payment is already in progress.');
  }
  inFlightNwcIntents.add(key);

  const connection = parseNwcConnection(record.nwcUri);
  const client = await openNwcClient(connection).catch((error: unknown) => {
    inFlightNwcIntents.delete(key); // nothing was sent, so trying again is safe
    throw error;
  });
  try {
    await client.connect();
    const res = await client.payInvoice(invoice);
    const payment: WalletPaymentResult = {
      operationId: res.preimage || intentId,
      amountBits: expectedBits,
      feeBits: res.feeBits,
      mintUrl: nwcSourceUrl(record.nwcRelayHost),
      state: 'finalized',
      status: 'paid',
    };
    paidNwcIntents.set(key, payment);
    preparedNwcIntents.delete(key);

    // Best-effort refresh of live balance & history after payment succeeds.
    let snapshot: WalletSnapshot | undefined;
    try {
      const [balanceBits, history] = await Promise.all([
        client.getBalanceBits().catch(() => Math.max(0, (cachedNwcSnapshots.get(record.id)?.spendableBits ?? expectedBits) - expectedBits - res.feeBits)),
        client.listHistory(25).catch(() => cachedNwcSnapshots.get(record.id)?.history ?? []),
      ]);
      const source = nwcSourceUrl(record.nwcRelayHost);
      snapshot = {
        walletId: record.id,
        walletName: record.name,
        backend: 'nwc',
        nwcRelayHost: record.nwcRelayHost,
        nwcMethods: [...record.nwcMethods],
        ...(record.nwcLud16 ? { nwcLud16: record.nwcLud16 } : {}),
        initialized: true,
        active: true,
        spendableBits: balanceBits,
        reservedBits: 0,
        totalBits: balanceBits,
        balances: [{ mintUrl: source, spendableBits: balanceBits, reservedBits: 0, totalBits: balanceBits }],
        mints: [],
        history,
        updatedAt: Date.now(),
      };
      cachedNwcSnapshots.set(record.id, snapshot);
    } catch {
      // Payment already confirmed; snapshot refresh can retry next time.
    }
    return { payment, snapshot };
  } finally {
    inFlightNwcIntents.delete(key);
    client.close();
  }
}

export async function handleNwcWalletCommand(
  record: NwcWalletRecord,
  request: WalletWorkerRequest,
): Promise<{ result: WalletWorkerResult; snapshot?: WalletSnapshot }> {
  switch (request.type) {
    case 'wallet:initialize':
    case 'wallet:getSnapshot': {
      const snapshot = await fetchNwcSnapshot(record, true);
      return { result: snapshot };
    }
    case 'wallet:setActive': {
      const snapshot = await fetchNwcSnapshot(record, request.active);
      return { result: snapshot };
    }
    case 'wallet:createMintInvoice': {
      const amountBits = assertBits(request.amountBits);
      const connection = parseNwcConnection(record.nwcUri);
      const client = await openNwcClient(connection);
      try {
        await client.connect();
        const created = await client.makeInvoice(amountBits);
        const invoiceResult: WalletMintInvoice = {
          operationId: created.paymentHash,
          amountBits,
          feeBits: 0,
          mintUrl: nwcSourceUrl(record.nwcRelayHost),
          state: 'pending',
          invoice: created.invoice,
          expiresAt: created.expiresAt,
        };
        return { result: invoiceResult };
      } finally {
        client.close();
      }
    }
    case 'wallet:preparePayment': {
      assertIntentId(request.intentId);
      const invoice = assertInvoiceMatchesAmount(request.invoice, request.expectedBits);
      const key = intentMapKey(record.id, request.intentId);
      const existingPaid = paidNwcIntents.get(key);
      if (existingPaid) {
        return { result: existingPaid };
      }
      const cached = cachedNwcSnapshots.get(record.id);
      if (cached && record.nwcMethods.includes('get_balance') && cached.spendableBits < request.expectedBits) {
        throw new Error('Insufficient balance in connected NWC wallet.');
      }
      preparedNwcIntents.set(key, {
        walletId: record.id,
        intentId: request.intentId,
        invoice,
        expectedBits: request.expectedBits,
        createdAt: Date.now(),
      });
      const quote: WalletPaymentQuote = {
        operationId: request.intentId,
        amountBits: request.expectedBits,
        feeBits: 0,
        totalBits: request.expectedBits,
        mintUrl: nwcSourceUrl(record.nwcRelayHost),
        state: 'prepared',
        status: 'prepared',
      };
      return { result: quote };
    }
    case 'wallet:executePayment': {
      assertIntentId(request.intentId);
      const key = intentMapKey(record.id, request.intentId);
      const existingPaid = paidNwcIntents.get(key);
      if (existingPaid) return { result: existingPaid };
      const prepared = preparedNwcIntents.get(key);
      if (!prepared) {
        throw new Error('Payment intent was not found.');
      }
      const { payment, snapshot } = await payNwcInvoice(
        record,
        prepared.invoice,
        prepared.expectedBits,
        request.intentId,
      );
      return { result: payment, snapshot };
    }
    case 'wallet:payInvoice': {
      assertIntentId(request.intentId);
      const invoice = assertInvoiceMatchesAmount(request.invoice, request.expectedBits);
      const { payment, snapshot } = await payNwcInvoice(
        record,
        invoice,
        request.expectedBits,
        request.intentId,
      );
      return { result: payment, snapshot };
    }
    case 'wallet:refreshMint':
    case 'wallet:refreshPayment': {
      const snapshot = await fetchNwcSnapshot(record, true);
      return {
        result: {
          operationId: request.operationId,
          amountBits: 0,
          feeBits: 0,
          mintUrl: nwcSourceUrl(record.nwcRelayHost),
          state: 'finalized',
          status: 'paid',
        } satisfies WalletPaymentResult,
        snapshot,
      };
    }
    default:
      throw new SharedWalletError(
        'INVALID_REQUEST',
        'This is an NWC Lightning wallet. Switch to a Cashu wallet for Cashu ecash or mint operations.',
      );
  }
}
