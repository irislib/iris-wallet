import { afterEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import { SocialGraph } from 'nostr-social-graph';
import {
  createSharedLoginAppHelper,
  SharedLoginUnavailableError,
  type SharedLoginAccount,
  type SharedLoginClient,
  type SharedLoginSession,
  type SharedLoginStorage,
} from '@iris/identity/sharedLogin';
import provenance from '../src/assets/socialGraphSnapshot.provenance.json';
import {
  detectActiveNostrIdentity,
  discoverRecommendedMints,
  publishMintReview,
  setSharedLoginHelperForTests,
} from '../src/lib/mintDiscovery';

function makeStorage(): SharedLoginStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function setFakeWindow(href: string, nostr?: unknown): void {
  const location = new URL(href);
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { href: location.href, origin: location.origin },
      history: { state: null, replaceState: vi.fn() },
      ...(nostr !== undefined ? { nostr } : {}),
    },
  });
}

class MockRelayWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static publishedEvents: unknown[] = [];
  static acceptOk = true;
  static stored: { kind: number; pubkey: string }[] = [];

  readyState = MockRelayWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(_url: string) {
    queueMicrotask(() => this.onopen?.());
  }

  send(raw: string): void {
    // Like many real relays: longer messages are refused.
    if (raw.length > 40_000) throw new Error('message too long');
    const frame = JSON.parse(raw) as unknown[];
    if (frame[0] === 'EVENT' && frame[1] && typeof frame[1] === 'object') {
      const ev = frame[1] as { id: string };
      MockRelayWebSocket.publishedEvents.push(ev);
      queueMicrotask(() => {
        this.onmessage?.({ data: JSON.stringify(['OK', ev.id, MockRelayWebSocket.acceptOk, '']) });
      });
    } else if (frame[0] === 'REQ' && typeof frame[1] === 'string') {
      const subId = frame[1];
      const filters = frame.slice(2) as { kinds?: number[]; authors?: string[] }[];
      queueMicrotask(() => {
        for (const event of MockRelayWebSocket.stored) {
          if (filters.some((f) => f.kinds?.includes(event.kind) && (!f.authors || f.authors.includes(event.pubkey)))) {
            this.onmessage?.({ data: JSON.stringify(['EVENT', subId, event]) });
          }
        }
        this.onmessage?.({ data: JSON.stringify(['EOSE', subId]) });
      });
    }
  }

  close(): void {
    this.readyState = MockRelayWebSocket.CLOSED;
  }
}

const originalWindow = globalThis.window;
const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;

afterEach(() => {
  setSharedLoginHelperForTests(null);
  MockRelayWebSocket.publishedEvents = [];
  MockRelayWebSocket.acceptOk = true;
  MockRelayWebSocket.stored = [];
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow });
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: originalWebSocket });
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: originalFetch });
});

describe('mintDiscovery shared-login integration', () => {
  it('calls initFlag() and honors ?irisLogin=0 opt-out and ?irisLogin=1 opt-in in detectActiveNostrIdentity', async () => {
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk).toLowerCase();
    const account: SharedLoginAccount = {
      pubkey,
      npub: npubEncode(pubkey),
      method: 'nsec',
      name: 'Alice',
      createdAt: 1000,
    };
    const getSession = vi.fn(async (): Promise<SharedLoginSession> => ({
      status: 'active',
      activeAccount: account,
      accounts: [account],
      updatedAt: 2000,
    }));

    // Opt-out via ?irisLogin=0 on wallet.iris.to disables shared login before calling bridge
    const optOutStorage = makeStorage();
    setFakeWindow('https://wallet.iris.to/?irisLogin=0');
    const optOutHelper = createSharedLoginAppHelper({
      storage: optOutStorage,
      createClient: () => ({ getSession, destroy: vi.fn() }) as unknown as SharedLoginClient,
    });
    const initFlagSpy = vi.spyOn(optOutHelper, 'initFlag');
    setSharedLoginHelperForTests(optOutHelper);

    expect(await detectActiveNostrIdentity()).toBeNull();
    expect(initFlagSpy).toHaveBeenCalledTimes(1);
    expect(getSession).not.toHaveBeenCalled();

    // Opt-in via ?irisLogin=1 on a preview origin enables shared login and reads active pubkey
    const optInStorage = makeStorage();
    setFakeWindow('https://preview.example/?irisLogin=1');
    const optInHelper = createSharedLoginAppHelper({
      storage: optInStorage,
      createClient: () => ({ getSession, destroy: vi.fn() }) as unknown as SharedLoginClient,
    });
    const initFlagOptInSpy = vi.spyOn(optInHelper, 'initFlag');
    setSharedLoginHelperForTests(optInHelper);

    const detected = await detectActiveNostrIdentity();
    expect(initFlagOptInSpy).toHaveBeenCalledTimes(1);
    expect(getSession).toHaveBeenCalledWith({ includeExtension: false, timeoutMs: 2_500 });
    expect(detected).toEqual({ pubkey, source: 'shared-login' });
  });

  it('does not prompt extension unless allowExtensionPrompt is true, and falls back when bridge fails', async () => {
    const extPubkey = getPublicKey(generateSecretKey()).toLowerCase();
    const extGetPublicKey = vi.fn(async () => extPubkey);
    setFakeWindow('https://wallet.iris.to/', { getPublicKey: extGetPublicKey, signEvent: vi.fn() });

    const helper = createSharedLoginAppHelper({
      storage: makeStorage(),
      defaultEnabled: true,
      createClient: () =>
        ({
          getSession: async () => {
            throw new SharedLoginUnavailableError('offline');
          },
          destroy: vi.fn(),
        }) as unknown as SharedLoginClient,
    });
    setSharedLoginHelperForTests(helper);

    expect(await detectActiveNostrIdentity()).toBeNull();
    expect(extGetPublicKey).not.toHaveBeenCalled();

    expect(await detectActiveNostrIdentity({ allowExtensionPrompt: true })).toEqual({
      pubkey: extPubkey,
      source: 'extension',
    });
    expect(extGetPublicKey).toHaveBeenCalledTimes(1);
  });

  it('signs and publishes kind 38000 mint reviews through shared login', async () => {
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk).toLowerCase();
    const mintPubkey = getPublicKey(generateSecretKey()).toLowerCase();
    const account: SharedLoginAccount = {
      pubkey,
      npub: npubEncode(pubkey),
      method: 'nsec',
      name: 'Reviewer',
      createdAt: 1000,
    };

    const signEvent = vi.fn(
      async (
        _expectedPubkey: string,
        draft: Parameters<typeof finalizeEvent>[0],
        _options?: { timeoutMs?: number },
      ) => finalizeEvent(draft, sk),
    );
    const helper = createSharedLoginAppHelper({
      storage: makeStorage(),
      defaultEnabled: true,
      createClient: () =>
        ({
          getSession: async (): Promise<SharedLoginSession> => ({
            status: 'active',
            activeAccount: account,
            accounts: [account],
            updatedAt: 2000,
          }),
          signEvent,
          destroy: vi.fn(),
        }) as unknown as SharedLoginClient,
    });

    setFakeWindow('https://wallet.iris.to/');
    setSharedLoginHelperForTests(helper);
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: MockRelayWebSocket });

    const graph = new SocialGraph(provenance.root);
    graph.handleEvent({
      id: '1'.repeat(64),
      pubkey: provenance.root,
      created_at: 1000,
      kind: 3,
      tags: [['p', pubkey]],
      content: '',
      sig: '2'.repeat(128),
    });
    const baseGraphBytes = await graph.toBinary();
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: vi.fn(async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => baseGraphBytes.buffer.slice(
          baseGraphBytes.byteOffset,
          baseGraphBytes.byteOffset + baseGraphBytes.byteLength,
        ),
      })),
    });

    const result = await publishMintReview({
      mintUrl: 'https://mint.example.com/',
      rating: 5,
      comment: 'Fast melts and reliable lightning payouts.',
      mintPubkey,
      relays: ['wss://relay.example.com'],
    });

    expect(signEvent).toHaveBeenCalledTimes(1);
    expect(signEvent.mock.calls[0]?.[0]).toBe(pubkey);
    expect(signEvent.mock.calls[0]?.[1]).toMatchObject({
      kind: 38000,
      content: '[5/5] Fast melts and reliable lightning payouts.',
    });
    expect(signEvent.mock.calls[0]?.[2]).toEqual({ timeoutMs: 25_000 });
    expect(result.publishedRelays).toBe(1);
    expect(result.event.pubkey).toBe(pubkey);
    expect(result.event.kind).toBe(38000);
    expect(MockRelayWebSocket.publishedEvents).toHaveLength(1);
    expect(result.ranked?.mints.some((m) => m.url === 'https://mint.example.com')).toBe(true);
  });

  it('rejects publishMintReview cleanly when no identity is signed in or all relays reject', async () => {
    setFakeWindow('https://wallet.iris.to/?irisLogin=0');
    const disabledHelper = createSharedLoginAppHelper({
      storage: makeStorage(),
      createClient: () => ({ getSession: vi.fn(), destroy: vi.fn() }) as unknown as SharedLoginClient,
    });
    setSharedLoginHelperForTests(disabledHelper);

    await expect(
      publishMintReview({
        mintUrl: 'https://mint.example.com',
        rating: 4,
        mintPubkey: 'a'.repeat(64),
        relays: ['wss://relay.example.com'],
      }),
    ).rejects.toThrow(/Sign in to an Iris app/i);

    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk).toLowerCase();
    const account: SharedLoginAccount = {
      pubkey,
      npub: npubEncode(pubkey),
      method: 'nsec',
      createdAt: 1000,
    };
    const activeHelper = createSharedLoginAppHelper({
      storage: makeStorage(),
      defaultEnabled: true,
      createClient: () =>
        ({
          getSession: async (): Promise<SharedLoginSession> => ({
            status: 'active',
            activeAccount: account,
            accounts: [account],
            updatedAt: 2000,
          }),
          signEvent: async (_pk: string, draft: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(draft, sk),
          destroy: vi.fn(),
        }) as unknown as SharedLoginClient,
    });
    setFakeWindow('https://wallet.iris.to/');
    setSharedLoginHelperForTests(activeHelper);
    MockRelayWebSocket.acceptOk = false;
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: MockRelayWebSocket });

    await expect(
      publishMintReview({
        mintUrl: 'https://mint.example.com',
        rating: 4,
        mintPubkey: 'a'.repeat(64),
        relays: ['wss://relay.example.com'],
      }),
    ).rejects.toThrow(/No Nostr relay accepted/i);
  });
});

describe('mint recommendations from relays that are not trusted', () => {
  const signer = () => {
    const sk = generateSecretKey();
    return { sk, pubkey: getPublicKey(sk).toLowerCase() };
  };
  type Signer = ReturnType<typeof signer>;
  const sign = (who: Signer, kind: number, tags: string[][], content = '') =>
    finalizeEvent({ kind, tags, content, created_at: 1_750_000_000 }, who.sk);
  const review = (who: Signer, url: string, stars = 5) =>
    sign(who, 38000, [['d', url], ['k', '38172'], ['u', url, 'cashu']], `[${stars}/5] note`);
  /** What a dishonest relay can do: put somebody else's name on an event it made. */
  const forge = (event: ReturnType<typeof sign>, name: Signer) => ({ ...event, pubkey: name.pubkey });

  async function useRelay(events: { kind: number; pubkey: string }[], friends: Signer[], viewer?: Signer): Promise<void> {
    const account = viewer && {
      pubkey: viewer.pubkey, npub: npubEncode(viewer.pubkey), method: 'nsec', createdAt: 1000,
    } as SharedLoginAccount;
    setFakeWindow('https://wallet.iris.to/');
    setSharedLoginHelperForTests(createSharedLoginAppHelper({
      storage: makeStorage(),
      defaultEnabled: Boolean(account),
      createClient: () => ({
        getSession: async () => ({ status: 'active', activeAccount: account, accounts: [account], updatedAt: 2000 }),
        destroy: vi.fn(),
      }) as unknown as SharedLoginClient,
    }));
    MockRelayWebSocket.stored = JSON.parse(JSON.stringify(events));
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: MockRelayWebSocket });
    const graph = new SocialGraph(provenance.root);
    graph.handleEvent({
      id: '1'.repeat(64), pubkey: provenance.root, created_at: 1000, kind: 3,
      tags: friends.map((friend) => ['p', friend.pubkey]), content: '', sig: '2'.repeat(128),
    });
    const bytes = await graph.toBinary();
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: vi.fn(async (url: string) => String(url).endsWith('/v1/info')
        ? { ok: true, status: 200, json: async () => ({ name: 'Mint' }) }
        : { ok: true, status: 200, arrayBuffer: async () => bytes.slice().buffer }),
    });
  }
  const recommended = async () => (await discoverRecommendedMints({ relays: ['wss://relay.example.com'], forceRefresh: true }))
    .mints.map((mint) => mint.url);

  it('counts signed reviews and payment lists, and ignores forged ones', async () => {
    const [friend, other, attacker] = [signer(), signer(), signer()];
    await useRelay([
      review(friend, 'https://good.example.com'),
      sign(other, 10019, [['mint', 'https://used.example.com', 'sat']]),
      forge(review(attacker, 'https://forged-review.example.com'), friend),
      forge(sign(attacker, 10019, [['mint', 'https://forged-list.example.com', 'sat']]), friend),
      { ...review(friend, 'https://good.example.com'), content: '[5/5] changed on the way', id: '7'.repeat(64) },
    ], [friend, other]);
    expect(await recommended()).toEqual(['https://good.example.com', 'https://used.example.com']);
  });

  it('asks in pieces a relay accepts when the network is large', async () => {
    const [friend, ...many] = Array.from({ length: 650 }, signer);
    await useRelay([
      review(friend!, 'https://good.example.com'),
      sign(friend!, 10019, [['mint', 'https://used.example.com', 'sat']]),
    ], [friend!, ...many]);
    expect(await recommended()).toEqual(['https://good.example.com', 'https://used.example.com']);
  });

  it('does not let a relay invent whom the signed-in person follows', async () => {
    const [viewer, stranger] = [signer(), signer()];
    const follows = sign(stranger, 3, [['p', stranger.pubkey]]);
    await useRelay([forge(follows, viewer), review(stranger, 'https://pushed.example.com')], [viewer], viewer);
    expect(await recommended()).toEqual([]);
    await useRelay([sign(viewer, 3, [['p', stranger.pubkey]]), review(stranger, 'https://followed.example.com')], [viewer], viewer);
    expect(await recommended()).toEqual(['https://followed.example.com']);
  });
});
