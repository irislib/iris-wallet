import { describe, expect, it } from 'vitest';
import { SocialGraph } from 'nostr-social-graph';
import {
  buildMintReviewTemplate,
  buildMintTrustContext,
  formatMintReviewContent,
  normalizeMintDiscoveryUrl,
  parseMintReviewContent,
  rankDiscoveredMints,
  type MintHttpInfo,
  type RawNostrEvent,
} from '../src/lib/mintRanking';

function hexKey(ch: string): string {
  return ch.repeat(64);
}

function makeFollowEvent(pubkey: string, follows: string[], createdAt = 1000): RawNostrEvent {
  return {
    id: hexKey('f').slice(0, 62) + pubkey.slice(0, 2),
    pubkey,
    created_at: createdAt,
    kind: 3,
    tags: follows.map((p) => ['p', p]),
    content: '',
  };
}

function makeMuteEvent(pubkey: string, mutes: string[], createdAt = 1000): RawNostrEvent {
  return {
    id: hexKey('e').slice(0, 62) + pubkey.slice(0, 2),
    pubkey,
    created_at: createdAt,
    kind: 10000,
    tags: mutes.map((p) => ['p', p]),
    content: '',
  };
}

function makeReview(
  id: string,
  pubkey: string,
  mintUrl: string,
  content: string,
  createdAt = 2000,
): RawNostrEvent {
  return {
    id,
    pubkey,
    created_at: createdAt,
    kind: 38000,
    tags: [
      ['k', '38172'],
      ['u', mintUrl, 'cashu'],
    ],
    content,
  };
}

function makeNutzapList(
  id: string,
  pubkey: string,
  mintUrls: Array<string | [string, string]>,
  createdAt = 2000,
): RawNostrEvent {
  return {
    id,
    pubkey,
    created_at: createdAt,
    kind: 10019,
    tags: mintUrls.map((entry) => (Array.isArray(entry) ? ['mint', entry[0], entry[1]] : ['mint', entry, 'sat'])),
    content: '',
  };
}

describe('mintRanking parsing & URL hygiene', () => {
  it('parses and formats cashu.me-compatible [N/5] ratings and comments', () => {
    expect(parseMintReviewContent('[5/5] Super fast & reliable')).toEqual({
      rating: 5,
      comment: 'Super fast & reliable',
    });
    expect(parseMintReviewContent('  [2 / 5]   slow withdrawals ')).toEqual({
      rating: 2,
      comment: 'slow withdrawals',
    });
    expect(parseMintReviewContent('Just recommending this mint')).toEqual({
      rating: null,
      comment: 'Just recommending this mint',
    });
    expect(formatMintReviewContent(4, 'Solid mint')).toBe('[4/5] Solid mint');
    expect(formatMintReviewContent(5, '  ')).toBe('[5/5]');
  });

  it('builds NIP-87 kind:38000 review template matching cashu.me', () => {
    const draft = buildMintReviewTemplate({
      mintUrl: 'https://MINT.Minibits.cash/Bitcoin/',
      rating: 5,
      comment: 'Works great',
      mintPubkey: '02abcdef',
      createdAt: 1700000000,
    });
    expect(draft).toEqual({
      kind: 38000,
      created_at: 1700000000,
      tags: [
        ['k', '38172'],
        ['u', 'https://mint.minibits.cash/Bitcoin', 'cashu'],
        ['d', '02abcdef'],
      ],
      content: '[5/5] Works great',
    });
  });

  it('normalizes public HTTPS mint URLs and rejects http, localhost, onion, and testnut', () => {
    expect(normalizeMintDiscoveryUrl('https://Mint.Minibits.Cash/Bitcoin/')).toBe('https://mint.minibits.cash/Bitcoin');
    expect(normalizeMintDiscoveryUrl('http://mint.example.com')).toBeNull();
    expect(normalizeMintDiscoveryUrl('https://localhost:3338')).toBeNull();
    expect(normalizeMintDiscoveryUrl('https://127.0.0.1:3338')).toBeNull();
    expect(normalizeMintDiscoveryUrl('https://abc.onion')).toBeNull();
    expect(normalizeMintDiscoveryUrl('https://testnut.cashu.space')).toBeNull();
    expect(normalizeMintDiscoveryUrl('https://nofees.testnut.cashu.space')).toBeNull();
    expect(normalizeMintDiscoveryUrl('https://mint.example.com/?foo=bar')).toBeNull();
  });
});

describe('mintRanking PPR social graph & strict exclusion', () => {
  const ROOT = hexKey('0');
  const FRIEND_A = hexKey('1');
  const FRIEND_B = hexKey('2');
  const FRIEND_C = hexKey('3');
  const FOF_GOOD = hexKey('4');
  const FOF_OTHER = hexKey('8');
  const DIRECT_MUTED = hexKey('5');
  const OVERMUTED = hexKey('6');
  const DOWNSTREAM_OF_OVERMUTED = hexKey('7');
  const UNCONNECTED_1 = hexKey('a');
  const UNCONNECTED_2 = hexKey('b');
  const UNCONNECTED_3 = hexKey('c');

  function createFixtureGraph(): SocialGraph {
    const graph = new SocialGraph(ROOT);
    // Root follows A, B, C; directly mutes DIRECT_MUTED
    graph.handleEvent(makeFollowEvent(ROOT, [FRIEND_A, FRIEND_B, FRIEND_C]) as never);
    graph.handleEvent(makeMuteEvent(ROOT, [DIRECT_MUTED]) as never);
    // A, B follow FOF_GOOD and FOF_OTHER; A follows OVERMUTED but B & C mute OVERMUTED -> muters(2)*3 > followers(1) => overmuted!
    graph.handleEvent(makeFollowEvent(FRIEND_A, [FOF_GOOD, FOF_OTHER, OVERMUTED]) as never);
    graph.handleEvent(makeFollowEvent(FRIEND_B, [FOF_GOOD, FOF_OTHER]) as never);
    graph.handleEvent(makeMuteEvent(FRIEND_B, [OVERMUTED]) as never);
    graph.handleEvent(makeMuteEvent(FRIEND_C, [OVERMUTED]) as never);
    // Overmuted follows DOWNSTREAM_OF_OVERMUTED (should receive zero PPR because overmuted is blocked)
    graph.handleEvent(makeFollowEvent(OVERMUTED, [DOWNSTREAM_OF_OVERMUTED]) as never);
    return graph;
  }

  it('strictly discards reviews and Nutzap lists from unconnected, directly muted, and overmuted authors', () => {
    const graph = createFixtureGraph();
    const trust = buildMintTrustContext(graph, ROOT);

    expect(trust.rootedAtViewer).toBe(true);
    expect(trust.evaluateAuthor(FRIEND_A)).not.toBeNull();
    expect(trust.evaluateAuthor(FOF_GOOD)).not.toBeNull();
    expect(trust.evaluateAuthor(DIRECT_MUTED)).toBeNull();
    expect(trust.evaluateAuthor(OVERMUTED)).toBeNull();
    expect(trust.evaluateAuthor(DOWNSTREAM_OF_OVERMUTED)).toBeNull();
    expect(trust.evaluateAuthor(UNCONNECTED_1)).toBeNull();

    const result = rankDiscoveredMints({
      trust,
      reviews: [
        // Spam mint praised by 3 unconnected bots + directly muted + overmuted + downstream of overmuted
        makeReview('r1', UNCONNECTED_1, 'https://scam.mint.example', '[5/5] Best mint!'),
        makeReview('r2', UNCONNECTED_2, 'https://scam.mint.example', '[5/5] Amazing!'),
        makeReview('r3', UNCONNECTED_3, 'https://scam.mint.example', '[5/5] 100% legit!'),
        makeReview('r4', DIRECT_MUTED, 'https://scam.mint.example', '[5/5] Trust me'),
        makeReview('r5', OVERMUTED, 'https://scam.mint.example', '[5/5] Great'),
        makeReview('r6', DOWNSTREAM_OF_OVERMUTED, 'https://scam.mint.example', '[5/5] Great'),
        // Legit mint endorsed by 2nd-degree FOF_GOOD
        makeReview('r7', FOF_GOOD, 'https://trusted.mint.example', '[5/5] Reliable'),
      ],
      nutzapLists: [
        makeNutzapList('n1', UNCONNECTED_1, ['https://scam.mint.example']),
        makeNutzapList('n2', OVERMUTED, ['https://scam.mint.example']),
      ],
    });

    expect(result.mints.map((m) => m.url)).toEqual(['https://trusted.mint.example']);
    expect(result.discardedReviewCount).toBe(6);
    expect(result.discardedNutzapCount).toBe(2);
  });

  it('ranks direct follow endorsements above distant friends and flags trusted 1-star warnings', () => {
    const graph = createFixtureGraph();
    const trust = buildMintTrustContext(graph, ROOT);

    const result = rankDiscoveredMints({
      trust,
      reviews: [
        makeReview('r-fof', FOF_GOOD, 'https://fof.mint.example', '[5/5] Good'),
        makeReview('r-direct', FRIEND_A, 'https://direct.mint.example', '[5/5] Solid'),
        makeReview('r-warn', FRIEND_B, 'https://bad.mint.example', '[1/5] Stuck melts'),
      ],
      nutzapLists: [
        makeNutzapList('n-a', FRIEND_A, ['https://used.mint.example', 'https://bad.mint.example']),
        makeNutzapList('n-b', FRIEND_B, ['https://used.mint.example', 'https://bad.mint.example']),
        makeNutzapList('n-c', FRIEND_C, ['https://used.mint.example']),
      ],
    });

    // used.mint.example has 3 direct follows using it (3 * 0.75w = 2.25w) > direct.mint.example (1 * 2.0w = 2.0w) > fof > bad
    expect(result.mints.map((m) => m.url)).toEqual([
      'https://used.mint.example',
      'https://direct.mint.example',
      'https://fof.mint.example',
      'https://bad.mint.example',
    ]);
    const bad = result.mints.find((m) => m.url === 'https://bad.mint.example')!;
    expect(bad.warning).toBe(true);
    expect(bad.weightedRating).toBe(1);
    expect(bad.score).toBeLessThan(0);
  });

  it('merges case-variant URLs sharing the same /v1/info pubkey and sinks unreachable mints', () => {
    const graph = createFixtureGraph();
    const trust = buildMintTrustContext(graph, ROOT);
    const httpInfoByUrl = new Map<string, MintHttpInfo>([
      ['https://mint.minibits.cash/Bitcoin', { name: 'Minibits', pubkey: '02minibits', error: false }],
      ['https://mint.minibits.cash/bitcoin', { name: 'Minibits', pubkey: '02minibits', error: false }],
      ['https://dead.mint.example', { error: true }],
    ]);

    const result = rankDiscoveredMints({
      trust,
      httpInfoByUrl,
      reviews: [
        makeReview('r-1', FRIEND_A, 'https://mint.minibits.cash/bitcoin', '[5/5] Lowercase path'),
        makeReview('r-2', FRIEND_B, 'https://mint.minibits.cash/Bitcoin', '[5/5] Canonical path'),
        makeReview('r-3', FRIEND_A, 'https://dead.mint.example', '[5/5] Used to work'),
        makeReview('r-4', FRIEND_B, 'https://dead.mint.example', '[5/5] Used to work'),
        makeReview('r-5', FRIEND_C, 'https://dead.mint.example', '[5/5] Used to work'),
      ],
      nutzapLists: [
        makeNutzapList('n-a', FRIEND_A, ['https://mint.minibits.cash/Bitcoin']),
      ],
    });

    expect(result.mints.map((m) => m.url)).toEqual([
      'https://mint.minibits.cash/Bitcoin',
      'https://dead.mint.example',
    ]);
    const minibits = result.mints[0]!;
    expect(minibits.name).toBe('Minibits');
    expect(minibits.reviewCount).toBe(2);
    expect(minibits.supporterCount).toBe(2); // FRIEND_A not double-counted across review + nutzap
    expect(result.mints[1]!.unreachable).toBe(true);
  });

  it('conserves PPR mass so a Sybil cluster behind one distant node cannot outrank a direct follow', () => {
    const graph = createFixtureGraph();
    const sybils = Array.from({ length: 10 }, (_, idx) => `${idx.toString(16).padStart(2, '0')}${'d'.repeat(62)}`);
    graph.handleEvent(makeFollowEvent(FOF_OTHER, sybils) as never);
    const trust = buildMintTrustContext(graph, ROOT);

    const result = rankDiscoveredMints({
      trust,
      reviews: [
        makeReview('r-direct', FRIEND_A, 'https://direct.mint.example', '[5/5] Trusted'),
        ...sybils.map((pk, idx) => makeReview(`r-syb-${idx}`, pk, 'https://sybil.mint.example', '[5/5] Pump!')),
      ],
      nutzapLists: [],
    });

    expect(result.mints[0]!.url).toBe('https://direct.mint.example');
    expect(result.mints[0]!.score).toBeGreaterThan(result.mints[1]!.score * 3);
  });

  it('sinks deposits-disabled mints below healthy mints and preserves MOTD', () => {
    const graph = createFixtureGraph();
    const trust = buildMintTrustContext(graph, ROOT);
    const httpInfoByUrl = new Map<string, MintHttpInfo>([
      ['https://closing.mint.example', {
        name: 'Coinos',
        depositsDisabled: true,
        withdrawalsDisabled: true,
        motd: 'This mint is closing.',
        error: false,
      }],
      ['https://healthy.mint.example', { name: 'Healthy', depositsDisabled: false, error: false }],
      ['https://offline.mint.example', { error: true }],
    ]);

    const result = rankDiscoveredMints({
      trust,
      httpInfoByUrl,
      reviews: [
        makeReview('r-close-1', FRIEND_A, 'https://closing.mint.example', '[5/5] Historically great'),
        makeReview('r-close-2', FRIEND_B, 'https://closing.mint.example', '[5/5] Historically great'),
        makeReview('r-ok', FOF_GOOD, 'https://healthy.mint.example', '[5/5] Active'),
        makeReview('r-off', FRIEND_C, 'https://offline.mint.example', '[5/5] Offline'),
      ],
      nutzapLists: [],
    });

    expect(result.mints.map((m) => m.url)).toEqual([
      'https://healthy.mint.example',
      'https://closing.mint.example',
      'https://offline.mint.example',
    ]);
    expect(result.mints[1]!.depositsDisabled).toBe(true);
    expect(result.mints[1]!.withdrawalsDisabled).toBe(true);
    expect(result.mints[1]!.motd).toBe('This mint is closing.');
  });

  it('falls back cleanly to public graph root when viewer is unknown or has no follows', () => {
    const graph = createFixtureGraph();
    const stranger = hexKey('9');
    const trust = buildMintTrustContext(graph, stranger);
    expect(trust.rootedAtViewer).toBe(false);
    expect(trust.effectiveRoot).toBe(ROOT);
    expect(trust.evaluateAuthor(FRIEND_A)).not.toBeNull();
  });
});
