import { afterEach, describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { NwcClient, type NwcConnection } from '../src/workers/nwcClient';
import { createNwcRelayTransport } from '../src/workers/nwcRelayTransport';

const RELAY = 'wss://nwc-relay.example.com/';
const walletSk = generateSecretKey();
const walletPubkey = getPublicKey(walletSk);
const originalWebSocket = globalThis.WebSocket;

/** A relay with a wallet behind it, which answers the moment a request arrives. */
class WalletRelay {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static log: string[] = [];
  static accept = true;
  static connectMs = 1;
  static answer: (request: Event) => unknown[] = () => [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  private subscriptions = new Map<string, { kinds?: number[] }[]>();

  constructor(readonly url: string) {
    WalletRelay.log.push('open');
    setTimeout(() => { this.readyState = 1; this.onopen?.(); }, WalletRelay.connectMs);
  }
  private say(frame: unknown[]): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  private deliver(event: { kind: number }): void {
    for (const [id, filters] of this.subscriptions) {
      if (filters.some((filter) => filter.kinds?.includes(event.kind))) this.say(['EVENT', id, event]);
    }
  }
  send(raw: string): void {
    const [type, value, ...rest] = JSON.parse(raw) as [string, never, ...never[]];
    if (type === 'REQ') {
      if (rest.length !== 1) throw new Error('This relay takes one filter per request');
      WalletRelay.log.push(`listen ${(rest[0] as { kinds: number[] }).kinds.join()}`);
      this.subscriptions.set(value, rest);
      if ((rest[0] as { kinds: number[] }).kinds.includes(13_194)) this.say(['EVENT', value, info]);
      this.say(['EOSE', value]);
    } else if (type === 'CLOSE') {
      this.subscriptions.delete(value);
    } else if (type === 'EVENT') {
      const request = value as Event;
      WalletRelay.log.push(`send ${request.kind}`);
      this.say(['OK', request.id, WalletRelay.accept, WalletRelay.accept ? '' : 'blocked: no']);
      if (WalletRelay.accept) for (const answer of WalletRelay.answer(request)) this.deliver(answer as { kind: number });
    }
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

const info = finalizeEvent({
  kind: 13_194, created_at: 1_750_000_000, tags: [['encryption', 'nip44_v2']], content: 'pay_invoice get_balance',
}, walletSk);
const answerTo = (request: Event, method: string, result: object) => finalizeEvent({
  kind: 23_195,
  created_at: Math.floor(Date.now() / 1000),
  tags: [['p', request.pubkey], ['e', request.id]],
  content: nip44.encrypt(JSON.stringify({ result_type: method, result }), nip44.getConversationKey(walletSk, request.pubkey)),
}, walletSk);

function connect(timeoutMs = 400) {
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: WalletRelay });
  const connection: NwcConnection = { walletPubkey, relays: [RELAY], secret: generateSecretKey(), relayHost: 'nwc-relay.example.com' };
  const transport = createNwcRelayTransport();
  return { client: new NwcClient(connection, transport, timeoutMs), transport };
}

afterEach(() => {
  WalletRelay.log = [];
  WalletRelay.accept = true;
  WalletRelay.connectMs = 1;
  WalletRelay.answer = () => [];
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: originalWebSocket });
});

describe('wallet connect over nostr-pubsub', () => {
  it('listens for the answer before every request, on one connection', async () => {
    const { client, transport } = connect();
    WalletRelay.answer = (request) => [answerTo(request, 'get_balance', { balance: 21_000 })];
    for (let i = 0; i < 5; i += 1) expect(await client.getBalanceBits()).toBe(21);
    expect(WalletRelay.log).toEqual(['open', 'listen 13194', ...Array.from({ length: 5 }, () => ['listen 23195', 'send 23194']).flat()]);
    transport.close();
  });

  it('answers several requests made at the same time', async () => {
    const { client, transport } = connect();
    await client.connect();
    let balance = 0;
    WalletRelay.answer = (request) => [answerTo(request, 'get_balance', { balance: (balance += 1_000) })];
    expect((await Promise.all([1, 2, 3].map(() => client.getBalanceBits()))).sort()).toEqual([1, 2, 3]);
    transport.close();
  });

  it('waits for a relay that takes a few seconds to connect', async () => {
    const { client, transport } = connect();
    WalletRelay.connectMs = 4_000;
    expect((await client.connect()).methods).toContain('pay_invoice');
    transport.close();
  }, 10_000);

  it('ignores an answer the wallet did not sign', async () => {
    const { client, transport } = connect();
    WalletRelay.answer = (request) => {
      const real = JSON.parse(JSON.stringify(answerTo(request, 'pay_invoice', { preimage: 'real' }))) as Event;
      return [{ ...real, id: '0'.repeat(64) }, { ...real, created_at: real.created_at - 1 }, real];
    };
    expect((await client.payInvoice('lnbc1')).preimage).toBe('real');
    WalletRelay.answer = (request) => [{ ...JSON.parse(JSON.stringify(answerTo(request, 'pay_invoice', { preimage: 'fake' }))), sig: '0'.repeat(128) }];
    await expect(client.payInvoice('lnbc1')).rejects.toThrow(/did not confirm payment/i);
    transport.close();
  });

  it('does not send a payment after the wallet was disconnected', async () => {
    const { client, transport } = connect();
    await client.connect();
    const payment = client.payInvoice('lnbc1');
    transport.close();
    await expect(payment).rejects.toThrow(/Payment delivery is uncertain/i);
    expect(WalletRelay.log).not.toContain('send 23194');
  });

  it('sends a payment request once, also when the relay refuses it', async () => {
    const { client, transport } = connect();
    await client.connect();
    WalletRelay.accept = false;
    await expect(client.payInvoice('lnbc1')).rejects.toThrow(/Payment delivery is uncertain/i);
    WalletRelay.accept = true;
    await new Promise((resolve) => setTimeout(resolve, 5_600)); // longer than the library's retry delay
    expect(WalletRelay.log.filter((entry) => entry === 'send 23194')).toHaveLength(1);
    transport.close();
  }, 10_000);
});
