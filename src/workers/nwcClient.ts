import { finalizeEvent, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure';
import * as nip04 from 'nostr-tools/nip04';
import * as nip44 from 'nostr-tools/nip44';
import { WalletPaymentError, type WalletHistoryItem } from '../lib/walletTypes';

export type NwcEncryption = 'nip44_v2' | 'nip04';

export type NwcConnection = {
  walletPubkey: string;
  relays: string[];
  secret: Uint8Array;
  relayHost: string;
  lud16?: string;
};

export type NwcFilter = {
  kinds?: number[];
  authors?: string[];
  '#p'?: string[];
  '#e'?: string[];
  limit?: number;
};

export type NwcTransport = {
  info(connection: NwcConnection): Promise<Event | null>;
  subscribe(connection: NwcConnection, filter: NwcFilter, onEvent: (event: Event) => void): () => void;
  publish(connection: NwcConnection, event: Event): Promise<void>;
  close(): void;
};

export type NwcInfoResult = {
  methods: string[];
  encryption: NwcEncryption;
  alias?: string;
};

const MAX_URI_LENGTH = 8_192;
const MAX_RELAY_URL_LENGTH = 2_048;
const MAX_RELAYS = 4;

export function parseNwcConnection(value: string): NwcConnection {
  try {
    if (typeof value !== 'string' || value.length > MAX_URI_LENGTH) {
      throw new Error('invalid');
    }
    const url = new URL(value.trim());
    const walletPubkey = url.hostname.toLowerCase();
    const secretHex = url.searchParams.get('secret') ?? '';
    if (
      url.protocol !== 'nostr+walletconnect:'
      || !/^[0-9a-f]{64}$/.test(walletPubkey)
      || !/^[0-9a-fA-F]{64}$/.test(secretHex)
      || url.username
      || url.password
      || url.searchParams.getAll('secret').length !== 1
    ) {
      throw new Error('invalid');
    }
    const secret = Uint8Array.from(secretHex.match(/.{2}/g)!, (byte) => Number.parseInt(byte, 16));
    getPublicKey(secret);
    const relays = [...new Set(url.searchParams.getAll('relay').map((entry) => {
      const relay = new URL(entry);
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(relay.hostname);
      if (
        relay.username
        || relay.password
        || relay.hash
        || entry.length > MAX_RELAY_URL_LENGTH
        || (relay.protocol !== 'wss:' && !(loopback && relay.protocol === 'ws:'))
      ) {
        throw new Error('invalid');
      }
      return relay.toString();
    }))];
    if (relays.length === 0 || relays.length > MAX_RELAYS) {
      throw new Error('invalid');
    }
    const relayHost = new URL(relays[0]!).host;
    const rawLud16 = url.searchParams.get('lud16')?.trim();
    const lud16 = rawLud16 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawLud16) ? rawLud16 : undefined;
    return { walletPubkey, secret, relays, relayHost, ...(lud16 ? { lud16 } : {}) };
  } catch {
    // Never include the URI or secret in error messages.
    throw new Error('Enter a valid Nostr Wallet Connect URI with a wss:// relay.');
  }
}

export function nwcSourceUrl(relayHost: string): string {
  return `nwc://${relayHost}`;
}

function singleTag(event: Event, name: string): string | undefined {
  const tags = event.tags.filter((tag) => tag[0] === name);
  return tags.length === 1 ? tags[0]?.[1] : undefined;
}

function mapNwcErrorCode(code: unknown): string {
  const safeCode = typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? code : '';
  switch (safeCode) {
    case 'INSUFFICIENT_BALANCE':
      return 'Insufficient balance in connected NWC wallet.';
    case 'QUOTA_EXCEEDED':
      return 'NWC wallet spending budget exceeded.';
    case 'PAYMENT_FAILED':
      return 'Lightning payment failed (PAYMENT_FAILED).';
    case 'UNAUTHORIZED':
    case 'RESTRICTED':
      return `NWC connection is not authorized for this action (${safeCode}).`;
    case 'NOT_IMPLEMENTED':
      return 'Connected NWC wallet does not support this method.';
    default:
      return safeCode
        ? `NWC wallet rejected the request (${safeCode}).`
        : 'NWC wallet rejected the request.';
  }
}

/** Loads the relay library only for people who use wallet connect. */
export async function openNwcClient(connection: NwcConnection): Promise<NwcClient> {
  const { createNwcRelayTransport } = await import('./nwcRelayTransport');
  return new NwcClient(connection, createNwcRelayTransport());
}

export class NwcClient {
  private encryption: NwcEncryption | null = null;
  private methods = new Set<string>();
  private readonly secretCopy: Uint8Array;

  constructor(
    private readonly connection: NwcConnection,
    private readonly transport: NwcTransport,
    private readonly timeoutMs = 30_000,
  ) {
    this.secretCopy = new Uint8Array(connection.secret);
  }

  async connect(): Promise<NwcInfoResult> {
    const info = await this.transport.info(this.connection);
    if (
      !info
      || info.kind !== 13_194
      || info.pubkey !== this.connection.walletPubkey
      || info.content.length > 4_096
      || !verifyEvent(info)
    ) {
      throw new Error('Could not verify this NWC wallet. Check the connection URI and relay.');
    }
    const methods = info.content.split(/\s+/).filter(Boolean);
    this.methods = new Set(methods);
    if (!this.methods.has('pay_invoice')) {
      throw new Error('This NWC connection does not permit pay_invoice.');
    }
    const supported = (singleTag(info, 'encryption') ?? 'nip04').split(/\s+/);
    this.encryption = supported.includes('nip44_v2')
      ? 'nip44_v2'
      : supported.includes('nip04')
        ? 'nip04'
        : null;
    if (!this.encryption) {
      throw new Error('This NWC wallet uses an unsupported encryption scheme.');
    }
    return {
      methods,
      encryption: this.encryption,
    };
  }

  supports(method: string): boolean {
    return this.methods.has(method);
  }

  async request(
    method: 'get_info' | 'get_balance' | 'make_invoice' | 'pay_invoice' | 'list_transactions',
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (!this.encryption) {
      await this.connect();
    }
    if (!this.methods.has(method)) {
      throw new Error(`Connected NWC wallet does not support ${method}.`);
    }
    const encryption = this.encryption!;
    const { walletPubkey } = this.connection;
    const clientPubkey = getPublicKey(this.secretCopy);
    const conversationKey = encryption === 'nip44_v2'
      ? nip44.getConversationKey(this.secretCopy, walletPubkey)
      : null;
    const plaintext = JSON.stringify({ method, params });
    const content = conversationKey
      ? nip44.encrypt(plaintext, conversationKey)
      : nip04.encrypt(this.secretCopy, walletPubkey, plaintext);
    const requestEvent = finalizeEvent({
      kind: 23_194,
      created_at: Math.floor(Date.now() / 1_000),
      content,
      tags: [
        ['p', walletPubkey],
        ['encryption', encryption],
        ['expiration', String(Math.floor((Date.now() + this.timeoutMs) / 1_000))],
      ],
    }, this.secretCopy);

    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false;
      let sent = false;
      let unsubscribe: () => void = () => undefined;

      const finish = (result: Record<string, unknown> | null, error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        if (error) reject(error);
        else resolve(result!);
      };

      const fail = (message: string) => {
        finish(null, new WalletPaymentError(message, method === 'pay_invoice' && sent));
      };

      const timer = setTimeout(() => {
        fail(
          method === 'pay_invoice'
            ? 'NWC wallet did not confirm payment. Check your wallet before retrying.'
            : 'NWC wallet did not respond in time.',
        );
      }, this.timeoutMs);

      try {
        unsubscribe = this.transport.subscribe(
          this.connection,
          {
            kinds: [23_195],
            authors: [walletPubkey],
            '#p': [clientPubkey],
            '#e': [requestEvent.id],
          },
          (event) => {
            if (
              settled
              || event.kind !== 23_195
              || event.pubkey !== walletPubkey
              || singleTag(event, 'p') !== clientPubkey
              || singleTag(event, 'e') !== requestEvent.id
              || event.content.length > 65_536
              || !verifyEvent(event)
            ) {
              return;
            }
            try {
              const decrypted = conversationKey
                ? nip44.decrypt(event.content, conversationKey)
                : nip04.decrypt(this.secretCopy, walletPubkey, event.content);
              const response = JSON.parse(decrypted) as {
                result_type?: unknown;
                result?: unknown;
                error?: { code?: unknown } | null;
              };
              if (response.result_type !== method) return;
              if (response.error) {
                fail(mapNwcErrorCode(response.error.code));
                return;
              }
              if (!response.result || typeof response.result !== 'object' || Array.isArray(response.result)) {
                return;
              }
              finish(response.result as Record<string, unknown>);
            } catch {
              // Ignore malformed/unrelated events until matching response or timeout.
            }
          },
        );
        sent = true;
        void this.transport.publish(this.connection, requestEvent).catch(() => {
          fail(
            method === 'pay_invoice'
              ? 'Payment delivery is uncertain. Check your NWC wallet before retrying.'
              : 'Could not reach the NWC wallet relay.',
          );
        });
      } catch {
        fail('Could not connect to the NWC wallet relay.');
      }
    });
  }

  async getInfo(): Promise<{ alias?: string; methods?: string[] }> {
    if (!this.encryption) await this.connect();
    if (!this.methods.has('get_info')) return {};
    const res = await this.request('get_info');
    return {
      alias: typeof res.alias === 'string' && res.alias.trim() ? res.alias.trim() : undefined,
      methods: Array.isArray(res.methods)
        ? res.methods.filter((m): m is string => typeof m === 'string')
        : undefined,
    };
  }

  async getBalanceBits(): Promise<number> {
    if (!this.encryption) await this.connect();
    if (!this.methods.has('get_balance')) return 0;
    const res = await this.request('get_balance');
    const msats = typeof res.balance === 'number' && Number.isFinite(res.balance) ? res.balance : 0;
    return Math.max(0, Math.floor(msats / 1_000));
  }

  async makeInvoice(amountBits: number, description = 'Iris Wallet deposit'): Promise<{
    invoice: string;
    paymentHash: string;
    expiresAt: number | null;
  }> {
    const res = await this.request('make_invoice', {
      amount: Math.round(amountBits) * 1_000,
      description,
    });
    const invoice = typeof res.invoice === 'string' ? res.invoice.trim() : '';
    if (!invoice) {
      throw new Error('NWC wallet did not return a Lightning invoice.');
    }
    const paymentHash = typeof res.payment_hash === 'string' && res.payment_hash.trim()
      ? res.payment_hash.trim()
      : `nwc-inv-${Date.now()}`;
    const expiresAt = typeof res.expires_at === 'number' && Number.isFinite(res.expires_at)
      ? res.expires_at
      : null;
    return { invoice, paymentHash, expiresAt };
  }

  async payInvoice(invoice: string): Promise<{ preimage: string; feeBits: number }> {
    const res = await this.request('pay_invoice', { invoice });
    const preimage = typeof res.preimage === 'string' ? res.preimage : '';
    const feesPaidMsats = typeof res.fees_paid === 'number' && Number.isFinite(res.fees_paid)
      ? res.fees_paid
      : 0;
    return {
      preimage,
      feeBits: Math.max(0, Math.ceil(feesPaidMsats / 1_000)),
    };
  }

  async listHistory(limit = 25): Promise<WalletHistoryItem[]> {
    if (!this.encryption) await this.connect();
    if (!this.methods.has('list_transactions')) return [];
    const res = await this.request('list_transactions', { limit });
    const rawList = Array.isArray(res.transactions) ? res.transactions : [];
    const source = nwcSourceUrl(this.connection.relayHost);
    const items: WalletHistoryItem[] = [];
    for (let i = 0; i < rawList.length; i += 1) {
      const tx = rawList[i] as Record<string, unknown>;
      if (!tx || typeof tx !== 'object') continue;
      const type = tx.type === 'incoming' ? 'mint' : tx.type === 'outgoing' ? 'melt' : null;
      if (!type) continue;
      const msats = typeof tx.amount === 'number' && Number.isFinite(tx.amount) ? tx.amount : 0;
      const amountBits = Math.max(0, Math.floor(msats / 1_000));
      const createdAtSec = typeof tx.created_at === 'number' && Number.isFinite(tx.created_at)
        ? tx.created_at
        : Math.floor(Date.now() / 1_000);
      const settledAtSec = typeof tx.settled_at === 'number' && Number.isFinite(tx.settled_at)
        ? tx.settled_at
        : null;
      const state = typeof tx.state === 'string' && tx.state
        ? tx.state
        : settledAtSec
          ? 'finalized'
          : 'pending';
      const id = typeof tx.payment_hash === 'string' && tx.payment_hash
        ? `nwc:${tx.payment_hash}`
        : `nwc:${createdAtSec}:${i}`;
      items.push({
        id,
        operationId: null,
        kind: type,
        state: state === 'settled' ? 'finalized' : state,
        amountBits,
        mintUrl: source,
        createdAt: createdAtSec * 1_000,
        updatedAt: (settledAtSec ?? createdAtSec) * 1_000,
        error: null,
      });
    }
    return items.sort((a, b) => b.createdAt - a.createdAt);
  }

  close(): void {
    try {
      this.transport.close();
    } catch {
      // Ignore cleanup errors.
    } finally {
      this.secretCopy.fill(0);
    }
  }
}
