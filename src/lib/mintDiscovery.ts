import { createSharedLoginAppHelper, type SharedLoginAppHelper } from '@iris/identity/sharedLogin';
import { encodeNpub } from '@iris/nostr-content';
import { SocialGraph } from 'nostr-social-graph';
import socialGraphBinUrl from '../assets/socialGraph.bin?url';
import provenance from '../assets/socialGraphSnapshot.provenance.json';
import {
  buildMintReviewTemplate,
  buildMintTrustContext,
  DEFAULT_MINT_DISCOVERY_RELAYS,
  normalizeHexPubkey,
  normalizeMintDiscoveryUrl,
  rankDiscoveredMints,
  type MintHttpInfo,
  type MintTrustContext,
  type RankedMintDiscoveryResult,
  type RawNostrEvent,
  type ReviewerProfile,
} from './mintRanking';

export type {
  DiscoveredMint,
  DiscoveredMintReview,
  MintHttpInfo,
  RankedMintDiscoveryResult,
  ReviewerProfile,
} from './mintRanking';

export interface ActiveNostrIdentity {
  pubkey: string;
  source: 'shared-login' | 'extension';
}

export interface DiscoverMintsOptions {
  relays?: readonly string[];
  signal?: AbortSignal;
  forceRefresh?: boolean;
  onUpdate?: (result: RankedMintDiscoveryResult) => void;
}

const HTTP_INFO_TTL_SECONDS = 3600;
const RELAY_QUERY_TIMEOUT_MS = 5_000;
const VIEWER_GRAPH_TIMEOUT_MS = 2_500;
const MAX_MINTS_TO_PROBE = 24;
const MAX_ICON_BYTES = 256 * 1024;

let sharedLoginHelper: SharedLoginAppHelper | null = null;
let cachedBaseBytes: Uint8Array | null = null;
let cachedTrust: MintTrustContext | null = null;
let cachedViewerPubkey: string | null = null;
let cachedReviews: RawNostrEvent[] = [];
let cachedNutzapLists: RawNostrEvent[] = [];
let cachedAnnouncements: RawNostrEvent[] = [];
let cachedLastFetchedAt = 0;
const httpInfoCache = new Map<string, MintHttpInfo>();
const profileCache = new Map<string, ReviewerProfile>();

function getSharedLoginHelper(): SharedLoginAppHelper | null {
  if (typeof window === 'undefined') return null;
  if (!sharedLoginHelper) {
    sharedLoginHelper = createSharedLoginAppHelper();
  }
  return sharedLoginHelper;
}

function getNip07(): {
  getPublicKey?: () => Promise<string>;
  signEvent?: (draft: { kind: number; created_at: number; tags: string[][]; content: string }) => Promise<RawNostrEvent>;
} | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as Window & { nostr?: unknown }).nostr;
  if (!candidate || typeof candidate !== 'object') return null;
  return candidate as {
    getPublicKey?: () => Promise<string>;
    signEvent?: (draft: { kind: number; created_at: number; tags: string[][]; content: string }) => Promise<RawNostrEvent>;
  };
}

export function formatShortPubkey(pubkey: string): string {
  try {
    const npub = encodeNpub(pubkey);
    return `${npub.slice(0, 10)}…${npub.slice(-4)}`;
  } catch {
    return `${pubkey.slice(0, 8)}…${pubkey.slice(-4)}`;
  }
}

export function resolveDiscoveryRelays(override?: readonly string[]): string[] {
  if (override && override.length > 0) return [...override];
  if (typeof window !== 'undefined') {
    const injected = (window as Window & { __IRIS_WALLET_RELAYS__?: unknown }).__IRIS_WALLET_RELAYS__;
    if (Array.isArray(injected)) {
      const valid = injected.filter((r): r is string => typeof r === 'string' && /^wss?:\/\//i.test(r));
      if (valid.length > 0) return valid;
    }
  }
  return [...DEFAULT_MINT_DISCOVERY_RELAYS];
}

/**
 * Quietly resolves the active Nostr pubkey from login.iris.to (on *.iris.to)
 * without triggering an unsolicited browser-extension prompt.
 */
export async function detectActiveNostrIdentity(options?: {
  allowExtensionPrompt?: boolean;
}): Promise<ActiveNostrIdentity | null> {
  const helper = getSharedLoginHelper();
  if (helper?.isEnabled()) {
    try {
      const session = await helper.getClient().getSession({
        includeExtension: false,
        timeoutMs: 2_500,
      });
      const active = session.status === 'active'
        ? normalizeHexPubkey(session.activeAccount?.pubkey ?? session.accounts[0]?.pubkey)
        : null;
      if (active) {
        return { pubkey: active, source: 'shared-login' };
      }
    } catch {
      // Fall through cleanly if login.iris.to bridge is unavailable or signed out
    }
  }

  if (options?.allowExtensionPrompt) {
    const nip07 = getNip07();
    if (nip07?.getPublicKey) {
      try {
        const pubkey = normalizeHexPubkey(await nip07.getPublicKey());
        if (pubkey) return { pubkey, source: 'extension' };
      } catch {
        // User declined or extension unavailable
      }
    }
  }

  return null;
}

export function canSignMintReview(activeIdentity: ActiveNostrIdentity | null): boolean {
  if (activeIdentity) return true;
  const nip07 = getNip07();
  return Boolean(nip07?.getPublicKey && nip07?.signEvent);
}

function querySingleRelay(
  relayUrl: string,
  filters: readonly Record<string, unknown>[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RawNostrEvent[]> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve([]);
      return;
    }
    const events: RawNostrEvent[] = [];
    let settled = false;
    let ws: WebSocket | null = null;
    let eoseCount = 0;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          ws.close();
        }
      } catch {
        // Ignore close errors
      }
      resolve(events);
    };

    const onAbort = () => finish();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(finish, timeoutMs);

    try {
      ws = new WebSocket(relayUrl);
    } catch {
      finish();
      return;
    }

    ws.onopen = () => {
      try {
        filters.forEach((filter, idx) => {
          ws?.send(JSON.stringify(['REQ', `m${idx}`, filter]));
        });
      } catch {
        finish();
      }
    };

    ws.onmessage = (msg) => {
      try {
        const payload = JSON.parse(String(msg.data)) as unknown;
        if (!Array.isArray(payload)) return;
        if (payload[0] === 'EVENT' && payload[2] && typeof payload[2] === 'object') {
          const ev = payload[2] as Partial<RawNostrEvent>;
          if (
            typeof ev.id === 'string'
            && typeof ev.pubkey === 'string'
            && typeof ev.kind === 'number'
            && typeof ev.created_at === 'number'
            && Array.isArray(ev.tags)
            && typeof ev.content === 'string'
          ) {
            events.push(ev as RawNostrEvent);
          }
        } else if (payload[0] === 'EOSE') {
          eoseCount += 1;
          if (eoseCount >= filters.length) finish();
        }
      } catch {
        // Ignore malformed relay messages
      }
    };

    ws.onerror = () => finish();
    ws.onclose = () => finish();
  });
}

async function queryRelays(
  relays: readonly string[],
  filters: readonly Record<string, unknown>[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RawNostrEvent[]> {
  if (relays.length === 0 || filters.length === 0) return [];
  const perRelay = await Promise.all(
    relays.map((relay) => querySingleRelay(relay, filters, timeoutMs, signal)),
  );
  const deduped = new Map<string, RawNostrEvent>();
  for (const list of perRelay) {
    for (const ev of list) {
      if (!deduped.has(ev.id)) deduped.set(ev.id, ev);
    }
  }
  return [...deduped.values()];
}

function publishToSingleRelay(
  relayUrl: string,
  event: RawNostrEvent,
  timeoutMs = 5_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let ws: WebSocket | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          ws.close();
        }
      } catch {
        // Ignore
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      ws = new WebSocket(relayUrl);
    } catch {
      finish(false);
      return;
    }
    ws.onopen = () => {
      try {
        ws?.send(JSON.stringify(['EVENT', event]));
      } catch {
        finish(false);
      }
    };
    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(String(msg.data)) as unknown;
        if (Array.isArray(data) && data[0] === 'OK' && data[1] === event.id) {
          finish(Boolean(data[2]));
        }
      } catch {
        // Ignore
      }
    };
    ws.onerror = () => finish(false);
    ws.onclose = () => finish(false);
  });
}

async function loadBaseGraphBytes(signal?: AbortSignal): Promise<Uint8Array> {
  if (cachedBaseBytes) return cachedBaseBytes;
  const response = await fetch(socialGraphBinUrl, { signal, credentials: 'omit' });
  if (!response.ok) {
    throw new Error(`Failed to load social graph snapshot (${response.status})`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  cachedBaseBytes = bytes;
  return bytes;
}

async function loadTrustContext(
  viewerPubkey: string | null,
  relays: readonly string[],
  signal?: AbortSignal,
): Promise<MintTrustContext> {
  if (cachedTrust && cachedViewerPubkey === viewerPubkey) {
    return cachedTrust;
  }

  const baseBytes = await loadBaseGraphBytes(signal);
  const graph = await SocialGraph.fromBinary(provenance.root, baseBytes);

  if (viewerPubkey) {
    // Pull the signed-in viewer's latest follow list (kind:3) and mute list (kind:10000)
    // directly from relays and merge them into the base graph so PPR roots at the viewer.
    const viewerEvents = await queryRelays(
      relays,
      [{ kinds: [3, 10000], authors: [viewerPubkey], limit: 4 }],
      VIEWER_GRAPH_TIMEOUT_MS,
      signal,
    );
    let latestFollows: RawNostrEvent | null = null;
    let latestMutes: RawNostrEvent | null = null;
    for (const ev of viewerEvents) {
      if (ev.pubkey.toLowerCase() !== viewerPubkey) continue;
      if (ev.kind === 3 && (!latestFollows || ev.created_at > latestFollows.created_at)) {
        latestFollows = ev;
      } else if (ev.kind === 10000 && (!latestMutes || ev.created_at > latestMutes.created_at)) {
        latestMutes = ev;
      }
    }
    if (latestFollows) {
      graph.handleEvent(latestFollows as never);
    }
    if (latestMutes) {
      graph.handleEvent(latestMutes as never);
    }
  }

  const trust = buildMintTrustContext(graph, viewerPubkey);
  cachedTrust = trust;
  cachedViewerPubkey = viewerPubkey;
  return trust;
}

async function fetchCorsSafeIconBlobUrl(rawIconUrl: unknown, signal?: AbortSignal): Promise<string | undefined> {
  if (typeof rawIconUrl !== 'string') return undefined;
  const trimmed = rawIconUrl.trim();
  if (!trimmed.startsWith('https://')) return undefined;
  try {
    const res = await fetch(trimmed, {
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal,
    });
    if (!res.ok) return undefined;
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (!type.startsWith('image/')) return undefined;
    const blob = await res.blob();
    if (blob.size === 0 || blob.size > MAX_ICON_BYTES) return undefined;
    return URL.createObjectURL(blob);
  } catch {
    return undefined;
  }
}

async function fetchSingleMintHttpInfo(url: string, signal?: AbortSignal): Promise<MintHttpInfo> {
  const nowSec = Math.floor(Date.now() / 1000);
  const existing = httpInfoCache.get(url);
  if (existing && existing.fetchedAt && nowSec - existing.fetchedAt < HTTP_INFO_TTL_SECONDS) {
    return existing;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  const onParentAbort = () => controller.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const response = await fetch(`${url}/v1/info`, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (!response.ok) {
      const failed: MintHttpInfo = { error: true, fetchedAt: nowSec };
      httpInfoCache.set(url, failed);
      return failed;
    }
    const data = (await response.json()) as Record<string, unknown>;
    const iconUrl = await fetchCorsSafeIconBlobUrl(data.icon_url, controller.signal);
    const nuts = data.nuts && typeof data.nuts === 'object' ? Object.keys(data.nuts as Record<string, unknown>) : undefined;
    const info: MintHttpInfo = {
      name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : undefined,
      description: typeof data.description === 'string' && data.description.trim() ? data.description.trim() : undefined,
      pubkey: typeof data.pubkey === 'string' && data.pubkey.trim() ? data.pubkey.trim() : undefined,
      version: typeof data.version === 'string' && data.version.trim() ? data.version.trim() : undefined,
      iconUrl,
      nuts,
      error: false,
      fetchedAt: nowSec,
    };
    httpInfoCache.set(url, info);
    return info;
  } catch {
    const failed: MintHttpInfo = { error: true, fetchedAt: nowSec };
    httpInfoCache.set(url, failed);
    return failed;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

async function fetchReviewerProfiles(
  relays: readonly string[],
  pubkeys: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  const missing = [...new Set(pubkeys)].filter((pk) => !profileCache.has(pk)).slice(0, 60);
  if (missing.length === 0) return false;
  const events = await queryRelays(
    relays,
    [{ kinds: [0], authors: missing, limit: missing.length * 2 }],
    3_500,
    signal,
  );
  const latest = new Map<string, RawNostrEvent>();
  for (const ev of events) {
    if (ev.kind !== 0) continue;
    const pk = normalizeHexPubkey(ev.pubkey);
    if (!pk) continue;
    const prev = latest.get(pk);
    if (!prev || ev.created_at > prev.created_at) latest.set(pk, ev);
  }
  let changed = false;
  for (const [pk, ev] of latest) {
    try {
      const parsed = JSON.parse(ev.content) as Record<string, unknown>;
      const displayName = typeof parsed.display_name === 'string' && parsed.display_name.trim()
        ? parsed.display_name.trim()
        : (typeof parsed.displayName === 'string' && parsed.displayName.trim() ? parsed.displayName.trim() : undefined);
      const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined;
      if (displayName || name) {
        profileCache.set(pk, { displayName, name });
        changed = true;
      }
    } catch {
      // Ignore malformed profile JSON
    }
  }
  return changed;
}

function buildRankedSnapshot(trust: MintTrustContext): RankedMintDiscoveryResult {
  return rankDiscoveredMints({
    reviews: cachedReviews,
    nutzapLists: cachedNutzapLists,
    announcements: cachedAnnouncements,
    trust,
    httpInfoByUrl: httpInfoCache,
    profiles: profileCache,
  });
}

export async function discoverRecommendedMints(
  options: DiscoverMintsOptions = {},
): Promise<RankedMintDiscoveryResult> {
  const relays = resolveDiscoveryRelays(options.relays);
  const identity = await detectActiveNostrIdentity();
  const viewerPubkey = identity?.pubkey ?? null;
  const trust = await loadTrustContext(viewerPubkey, relays, options.signal);

  const now = Date.now();
  const stale = options.forceRefresh || now - cachedLastFetchedAt > 120_000 || (cachedReviews.length === 0 && cachedNutzapLists.length === 0);

  if (stale) {
    const topAuthors = trust.topAuthors(600);
    const filters: Record<string, unknown>[] = [
      { kinds: [38000], '#k': ['38172'], limit: 500 },
      { kinds: [38172], limit: 200 },
    ];
    if (topAuthors.length > 0) {
      filters.push({ kinds: [38000], '#k': ['38172'], authors: topAuthors.slice(0, 300), limit: 500 });
      filters.push({ kinds: [10019], authors: topAuthors.slice(0, 300), limit: 400 });
      if (topAuthors.length > 300) {
        filters.push({ kinds: [10019], authors: topAuthors.slice(300, 600), limit: 400 });
      }
    }

    const events = await queryRelays(relays, filters, RELAY_QUERY_TIMEOUT_MS, options.signal);
    const reviews: RawNostrEvent[] = [];
    const nutzaps: RawNostrEvent[] = [];
    const announcements: RawNostrEvent[] = [];
    for (const ev of events) {
      if (ev.kind === 38000) reviews.push(ev);
      else if (ev.kind === 10019) nutzaps.push(ev);
      else if (ev.kind === 38172) announcements.push(ev);
    }
    cachedReviews = reviews;
    cachedNutzapLists = nutzaps;
    cachedAnnouncements = announcements;
    cachedLastFetchedAt = Date.now();
  }

  let ranked = buildRankedSnapshot(trust);
  options.onUpdate?.(ranked);

  if (options.signal?.aborted) return ranked;

  const topMints = ranked.mints.slice(0, MAX_MINTS_TO_PROBE);
  const reviewerPubkeys = topMints.flatMap((m) => m.reviews.map((r) => r.pubkey));

  // Concurrently enrich top mints with /v1/info (bounded concurrency 6) and reviewer names
  const probeQueue = topMints.map((m) => m.url);
  let cursor = 0;
  const probeWorkers = Array.from({ length: Math.min(6, probeQueue.length) }, async () => {
    while (!options.signal?.aborted) {
      const idx = cursor++;
      if (idx >= probeQueue.length) break;
      await fetchSingleMintHttpInfo(probeQueue[idx]!, options.signal);
      if (!options.signal?.aborted) {
        ranked = buildRankedSnapshot(trust);
        options.onUpdate?.(ranked);
      }
    }
  });

  const profileTask = fetchReviewerProfiles(relays, reviewerPubkeys, options.signal).then((changed) => {
    if (changed && !options.signal?.aborted) {
      ranked = buildRankedSnapshot(trust);
      options.onUpdate?.(ranked);
    }
  });

  await Promise.allSettled([...probeWorkers, profileTask]);
  ranked = buildRankedSnapshot(trust);
  options.onUpdate?.(ranked);
  return ranked;
}

export async function publishMintReview(input: {
  mintUrl: string;
  rating: number;
  comment?: string;
  mintPubkey?: string;
  relays?: readonly string[];
}): Promise<{
  event: RawNostrEvent;
  publishedRelays: number;
  ranked: RankedMintDiscoveryResult | null;
}> {
  const relays = resolveDiscoveryRelays(input.relays);
  const normalizedUrl = normalizeMintDiscoveryUrl(input.mintUrl);
  if (!normalizedUrl) {
    throw new Error('Only public HTTPS Cashu mint URLs can be reviewed.');
  }

  let mintPubkey = input.mintPubkey?.trim();
  if (!mintPubkey) {
    const info = await fetchSingleMintHttpInfo(normalizedUrl);
    mintPubkey = info.pubkey;
  }

  const draft = buildMintReviewTemplate({
    mintUrl: normalizedUrl,
    rating: input.rating,
    comment: input.comment,
    mintPubkey,
  });

  const identity = await detectActiveNostrIdentity({ allowExtensionPrompt: true });
  if (!identity) {
    throw new Error('Sign in to an Iris app or enable a Nostr signer extension to publish a review.');
  }

  let signed: RawNostrEvent;
  if (identity.source === 'shared-login') {
    const helper = getSharedLoginHelper();
    if (!helper) throw new Error('Shared login is unavailable.');
    signed = (await helper.getClient().signEvent(identity.pubkey, draft, { timeoutMs: 25_000 })) as unknown as RawNostrEvent;
  } else {
    const nip07 = getNip07();
    if (!nip07?.signEvent) throw new Error('Nostr signer extension is unavailable.');
    signed = await nip07.signEvent(draft);
  }

  const results = await Promise.all(relays.map((relay) => publishToSingleRelay(relay, signed)));
  const publishedRelays = results.filter(Boolean).length;
  if (publishedRelays === 0) {
    throw new Error('No Nostr relay accepted the review event.');
  }

  // Inject immediately into local cache so UI updates right away
  cachedReviews = [
    ...cachedReviews.filter((ev) => ev.id !== signed.id),
    signed,
  ];

  const trust = cachedTrust ?? await loadTrustContext(identity.pubkey, relays);
  const ranked = buildRankedSnapshot(trust);
  return { event: signed, publishedRelays, ranked };
}
