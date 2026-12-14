import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import * as nip04 from 'nostr-tools/nip04';
import * as nip44 from 'nostr-tools/nip44';
import {
  NwcClient,
  parseNwcConnection,
  type NwcConnection,
  type NwcFilter,
  type NwcTransport,
} from '../src/workers/nwcClient';

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function createMockNwcRelay(options: {
  walletSk: Uint8Array;
  methods: string[];
  encryptionTag?: string;
  onRequest: (method: string, params: Record<string, unknown>) => { result?: Record<string, unknown>; error?: { code: string; message?: string } };
}): NwcTransport {
  const walletPubkey = getPublicKey(options.walletSk);
  const listeners = new Set<{ filter: NwcFilter; onEvent: (ev: Event) => void }>();

  const infoEvent = finalizeEvent({
    kind: 13_194,
    created_at: Math.floor(Date.now() / 1_000),
    tags: options.encryptionTag ? [['encryption', options.encryptionTag]] : [],
    content: options.methods.join(' '),
  }, options.walletSk);

  return {
    async info() {
      return infoEvent;
    },
    subscribe(_conn: NwcConnection, filter: NwcFilter, onEvent: (ev: Event) => void) {
      const sub = { filter, onEvent };
      listeners.add(sub);
      return () => listeners.delete(sub);
    },
    async publish(_conn: NwcConnection, reqEvent: Event) {
      const encTag = reqEvent.tags.find((t) => t[0] === 'encryption')?.[1] ?? 'nip04';
      const convKey = encTag === 'nip44_v2' ? nip44.getConversationKey(options.walletSk, reqEvent.pubkey) : null;
      const decrypted = convKey
        ? nip44.decrypt(reqEvent.content, convKey)
        : nip04.decrypt(options.walletSk, reqEvent.pubkey, reqEvent.content);
      const parsed = JSON.parse(decrypted) as { method: string; params: Record<string, unknown> };
      const outcome = options.onRequest(parsed.method, parsed.params ?? {});
      const payload = JSON.stringify({
        result_type: parsed.method,
        ...(outcome.result ? { result: outcome.result } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
      });
      const encrypted = convKey
        ? nip44.encrypt(payload, convKey)
        : nip04.encrypt(options.walletSk, reqEvent.pubkey, payload);
      const resEvent = finalizeEvent({
        kind: 23_195,
        created_at: Math.floor(Date.now() / 1_000),
        tags: [['p', reqEvent.pubkey], ['e', reqEvent.id]],
        content: encrypted,
      }, options.walletSk);
      expect(resEvent.pubkey).toBe(walletPubkey);
      queueMicrotask(() => {
        for (const sub of listeners) {
          sub.onEvent(resEvent);
        }
      });
    },
    close() {
      listeners.clear();
    },
  };
}

describe('parseNwcConnection', () => {
  const walletPubkey = getPublicKey(generateSecretKey());
  const clientSecret = toHex(generateSecretKey());

  it('parses valid wss and loopback ws URIs with optional lud16', () => {
    const uri = `nostr+walletconnect://${walletPubkey}?relay=wss%3A%2F%2Frelay.getalby.com%2Fv1&secret=${clientSecret}&lud16=alice%40getalby.com`;
    const parsed = parseNwcConnection(uri);
    expect(parsed.walletPubkey).toBe(walletPubkey);
    expect(parsed.relays).toEqual(['wss://relay.getalby.com/v1']);
    expect(parsed.relayHost).toBe('relay.getalby.com');
    expect(parsed.lud16).toBe('alice@getalby.com');
    expect(parsed.secret).toHaveLength(32);

    const localUri = `nostr+walletconnect://${walletPubkey}?relay=ws%3A%2F%2F127.0.0.1%3A4747&secret=${clientSecret}`;
    expect(parseNwcConnection(localUri).relays).toEqual(['ws://127.0.0.1:4747/']);
  });

  it('rejects insecure relays, malformed URIs, and never echoes the secret in error messages', () => {
    const insecure = `nostr+walletconnect://${walletPubkey}?relay=ws%3A%2F%2Fevil.example.com&secret=${clientSecret}`;
    try {
      parseNwcConnection(insecure);
      throw new Error('should have thrown');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain(clientSecret);
      expect(msg).not.toContain('evil.example.com');
    }
    expect(() => parseNwcConnection(`https://${walletPubkey}?relay=wss://r.example&secret=${clientSecret}`)).toThrow();
    expect(() => parseNwcConnection(`nostr+walletconnect://badkey?relay=wss://r.example&secret=${clientSecret}`)).toThrow();
    expect(() => parseNwcConnection(`nostr+walletconnect://${walletPubkey}?secret=${clientSecret}`)).toThrow();
  });
});

describe('NwcClient NIP-47 protocol', () => {
  it('negotiates nip44_v2 and runs get_balance, make_invoice, pay_invoice, and list_transactions', async () => {
    const walletSk = generateSecretKey();
    const clientSk = generateSecretKey();
    const walletPubkey = getPublicKey(walletSk);
    const uri = `nostr+walletconnect://${walletPubkey}?relay=wss%3A%2F%2Fnwc.example.com&secret=${toHex(clientSk)}`;
    const conn = parseNwcConnection(uri);

    const transport = createMockNwcRelay({
      walletSk,
      methods: ['get_info', 'get_balance', 'make_invoice', 'pay_invoice', 'list_transactions'],
      encryptionTag: 'nip44_v2 nip04',
      onRequest(method, params) {
        if (method === 'get_info') return { result: { alias: 'Alby Hub' } };
        if (method === 'get_balance') return { result: { balance: 420_500 } };
        if (method === 'make_invoice') {
          expect(params.amount).toBe(50_000);
          return { result: { invoice: 'lnbc500n1fixture', payment_hash: 'hash-1', expires_at: 1800000000 } };
        }
        if (method === 'pay_invoice') {
          expect(params.invoice).toBe('lnbc210n1fixture');
          return { result: { preimage: 'preimage-abc', fees_paid: 1_200 } };
        }
        if (method === 'list_transactions') {
          return {
            result: {
              transactions: [
                { type: 'incoming', amount: 100_000, payment_hash: 'tx-in', created_at: 1700000000, settled_at: 1700000005 },
                { type: 'outgoing', amount: 21_000, payment_hash: 'tx-out', created_at: 1700000100, state: 'settled' },
              ],
            },
          };
        }
        return { error: { code: 'NOT_IMPLEMENTED' } };
      },
    });

    const client = new NwcClient(conn, transport, 5_000);
    try {
      const connected = await client.connect();
      expect(connected.encryption).toBe('nip44_v2');
      expect((await client.getInfo()).alias).toBe('Alby Hub');
      expect(await client.getBalanceBits()).toBe(420);

      const inv = await client.makeInvoice(50);
      expect(inv).toEqual({ invoice: 'lnbc500n1fixture', paymentHash: 'hash-1', expiresAt: 1800000000 });

      const paid = await client.payInvoice('lnbc210n1fixture');
      expect(paid).toEqual({ preimage: 'preimage-abc', feeBits: 2 });

      const history = await client.listHistory(10);
      expect(history).toHaveLength(2);
      expect(history[0]!.kind).toBe('melt');
      expect(history[0]!.amountBits).toBe(21);
      expect(history[1]!.kind).toBe('mint');
      expect(history[1]!.amountBits).toBe(100);
    } finally {
      client.close();
    }
  });

  it('falls back to nip04 when info event omits nip44_v2 and redacts remote error text', async () => {
    const walletSk = generateSecretKey();
    const clientSk = generateSecretKey();
    const uri = `nostr+walletconnect://${getPublicKey(walletSk)}?relay=wss%3A%2F%2Flegacy.nwc.example&secret=${toHex(clientSk)}`;
    const conn = parseNwcConnection(uri);

    const transport = createMockNwcRelay({
      walletSk,
      methods: ['pay_invoice', 'get_balance'],
      // No encryption tag -> NIP-47 defaults to nip04
      onRequest(method) {
        if (method === 'get_balance') return { result: { balance: 10_000 } };
        return { error: { code: 'INSUFFICIENT_BALANCE', message: 'secret internal detail 12345' } };
      },
    });

    const client = new NwcClient(conn, transport, 5_000);
    try {
      const info = await client.connect();
      expect(info.encryption).toBe('nip04');
      expect(await client.getBalanceBits()).toBe(10);
      await expect(client.payInvoice('lnbc999n1')).rejects.toThrow(/Insufficient balance/i);
      try {
        await client.payInvoice('lnbc999n1');
      } catch (err) {
        expect((err as Error).message).not.toContain('secret internal detail');
      }
    } finally {
      client.close();
    }
  });

  it('rejects connections that do not authorize pay_invoice', async () => {
    const walletSk = generateSecretKey();
    const clientSk = generateSecretKey();
    const uri = `nostr+walletconnect://${getPublicKey(walletSk)}?relay=wss%3A%2F%2Fnwc.example&secret=${toHex(clientSk)}`;
    const transport = createMockNwcRelay({
      walletSk,
      methods: ['get_balance'],
      encryptionTag: 'nip44_v2',
      onRequest: () => ({ result: { balance: 0 } }),
    });
    const client = new NwcClient(parseNwcConnection(uri), transport, 5_000);
    try {
      await expect(client.connect()).rejects.toThrow(/pay_invoice/i);
    } finally {
      client.close();
    }
  });
});
