import type { SocialGraph } from 'nostr-social-graph';
import { calculateRanking, createRankingSnapshot } from 'nostr-social-graph/ranking';

export const DEFAULT_MINT_DISCOVERY_RELAYS = [
  'wss://relay.damus.io',
  'wss://relay.primal.net',
  'wss://nos.lol',
  'wss://relay.ditto.pub',
] as const;

/** Same overmute consensus rule as iris-social and iris-client. */
export const MINT_OVERMUTE_THRESHOLD = 3;
export const MINT_PPR_DAMPING = 0.5;
const MAX_AUTHOR_WEIGHT = 1.5;
const VIEWER_AUTHOR_WEIGHT = 2.0;
const NUTZAP_USAGE_WEIGHT = 0.75;
const UNREACHABLE_DISTANCE = Number.POSITIVE_INFINITY;
const HEX_64_RE = /^[0-9a-f]{64}$/i;

export interface RawNostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig?: string;
}

export interface AuthorTrust {
  pubkey: string;
  distance: number;
  ppr: number;
  weight: number;
}

export interface ReviewerProfile {
  name?: string;
  displayName?: string;
  picture?: string;
}

export interface MintHttpInfo {
  name?: string;
  description?: string;
  motd?: string;
  pubkey?: string;
  iconUrl?: string;
  version?: string;
  nuts?: string[];
  depositsDisabled?: boolean;
  withdrawalsDisabled?: boolean;
  error?: boolean;
  fetchedAt?: number;
}

export interface DiscoveredMintReview {
  eventId: string;
  pubkey: string;
  authorName?: string;
  distance: number;
  weight: number;
  rating: number | null;
  comment: string;
  createdAt: number;
}

export interface DiscoveredMint {
  url: string;
  name: string;
  description?: string;
  motd?: string;
  pubkey?: string;
  iconUrl?: string;
  score: number;
  weightedRating: number | null;
  reviewCount: number;
  nutzapUserCount: number;
  supporterCount: number;
  minDistance: number;
  warning: boolean;
  unreachable: boolean;
  depositsDisabled: boolean;
  withdrawalsDisabled: boolean;
  infoLoaded: boolean;
  reviews: DiscoveredMintReview[];
}

export interface RankedMintDiscoveryResult {
  mints: DiscoveredMint[];
  effectiveRoot: string;
  rootedAtViewer: boolean;
  connectedUsersInGraph: number;
  discardedReviewCount: number;
  discardedNutzapCount: number;
}

export interface MintTrustContext {
  readonly effectiveRoot: string;
  readonly rootedAtViewer: boolean;
  readonly directSeed: number;
  readonly connectedUsersInGraph: number;
  evaluateAuthor(pubkey: string): AuthorTrust | null;
  topAuthors(limit: number): string[];
}

export function normalizeHexPubkey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return HEX_64_RE.test(trimmed) ? trimmed : null;
}

export function normalizeMintDiscoveryUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  if (
    !host
    || !host.includes('.')
    || host === 'localhost'
    || host.endsWith('.local')
    || host.endsWith('.onion')
    || host === 'testnut.cashu.space'
    || host.endsWith('.testnut.cashu.space')
    || /^(\d{1,3}\.){3}\d{1,3}$/.test(host)
  ) {
    return null;
  }
  const port = parsed.port ? `:${parsed.port}` : '';
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `https://${host}${port}${pathname}`;
}

export function parseMintReviewContent(content: string): {
  rating: number | null;
  comment: string;
} {
  const safe = typeof content === 'string' ? content : '';
  const match = safe.match(/^\s*\[([1-5])\s*\/\s*5\]\s*(.*)$/s);
  if (!match) {
    return { rating: null, comment: safe.trim() };
  }
  const rating = Number.parseInt(match[1], 10);
  const comment = (match[2] || '').trim();
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return { rating: null, comment };
  }
  return { rating, comment };
}

export function formatMintReviewContent(rating: number, comment = ''): string {
  const clamped = Math.max(1, Math.min(5, Math.round(rating)));
  const cleaned = comment.trim();
  return cleaned ? `[${clamped}/5] ${cleaned}` : `[${clamped}/5]`;
}

export function buildMintReviewTemplate(input: {
  mintUrl: string;
  rating: number;
  comment?: string;
  mintPubkey?: string;
  createdAt?: number;
}): {
  kind: 38000;
  created_at: number;
  tags: string[][];
  content: string;
} {
  const normalizedUrl = normalizeMintDiscoveryUrl(input.mintUrl);
  if (!normalizedUrl) {
    throw new Error('Enter a valid HTTPS Cashu mint URL.');
  }
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
    throw new Error('Select a rating from 1 to 5 stars.');
  }
  const tags: string[][] = [
    ['k', '38172'],
    ['u', normalizedUrl, 'cashu'],
  ];
  const dTag = input.mintPubkey?.trim();
  if (dTag) {
    tags.push(['d', dTag]);
  }
  return {
    kind: 38000,
    created_at: input.createdAt ?? Math.floor(Date.now() / 1000),
    tags,
    content: formatMintReviewContent(input.rating, input.comment ?? ''),
  };
}

function bfsDistances(
  followedByUser: Map<number, Set<number>>,
  rootId: number,
): Map<number, number> {
  const distances = new Map<number, number>([[rootId, 0]]);
  const queue = [rootId];
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]!;
    const nextDist = distances.get(current)! + 1;
    for (const target of followedByUser.get(current) ?? []) {
      if (!distances.has(target)) {
        distances.set(target, nextDist);
        queue.push(target);
      }
    }
  }
  return distances;
}

function computeOvermutedIds(
  followedByUser: Map<number, Set<number>>,
  followersByUser: Map<number, Set<number>>,
  mutedByUser: Map<number, Set<number>>,
  userMutedBy: Map<number, Set<number>>,
  distances: Map<number, number>,
  rootId: number,
  threshold = MINT_OVERMUTE_THRESHOLD,
): Set<number> {
  const directMutes = mutedByUser.get(rootId) ?? new Set<number>();
  const excluded = new Set<number>(directMutes);
  excluded.delete(rootId);

  for (const [targetId, muterIds] of userMutedBy) {
    if (targetId === rootId || muterIds.size === 0 || excluded.has(targetId)) {
      continue;
    }
    let nearest = UNREACHABLE_DISTANCE;
    let followers = 0;
    let muters = 0;
    const record = (opinionId: number, isMute: boolean): void => {
      const distance = distances.get(opinionId) ?? UNREACHABLE_DISTANCE;
      if (distance > nearest || distance === UNREACHABLE_DISTANCE) return;
      if (distance < nearest) {
        nearest = distance;
        followers = 0;
        muters = 0;
      }
      if (isMute) muters += 1;
      else followers += 1;
    };
    for (const followerId of followersByUser.get(targetId) ?? []) {
      record(followerId, false);
    }
    for (const muterId of muterIds) {
      record(muterId, true);
    }
    if (nearest !== UNREACHABLE_DISTANCE && muters * threshold > followers) {
      excluded.add(targetId);
    }
  }

  // Never allow muted/overmuted accounts to stay reachable as root's own follows in ranking
  void followedByUser;
  return excluded;
}

/**
 * Builds a Personalized PageRank trust context rooted at `viewerPubkey` (when
 * present with >= 1 follow in `graph`) or the public graph root otherwise.
 * Both directly muted and overmuted accounts (nearest-distance muters * 3 > followers)
 * are excluded from PPR propagation and receive zero trust.
 */
export function buildMintTrustContext(
  graph: SocialGraph,
  viewerPubkey?: string | null,
  options?: { damping?: number; overmuteThreshold?: number },
): MintTrustContext {
  const data = graph.getInternalData();
  const normalizedViewer = normalizeHexPubkey(viewerPubkey);
  const viewerId = normalizedViewer && data.ids.has(normalizedViewer)
    ? data.ids.id(normalizedViewer)
    : undefined;
  const viewerFollowCount = viewerId !== undefined
    ? (data.followedByUser.get(viewerId)?.size ?? 0)
    : 0;
  const rootedAtViewer = Boolean(normalizedViewer && viewerId !== undefined && viewerFollowCount > 0);
  const effectiveRoot = rootedAtViewer ? normalizedViewer! : graph.getRoot();
  const rootId = data.ids.has(effectiveRoot) ? data.ids.id(effectiveRoot) : undefined;

  if (rootId === undefined) {
    return {
      effectiveRoot,
      rootedAtViewer: false,
      directSeed: 0,
      connectedUsersInGraph: 0,
      evaluateAuthor: () => null,
      topAuthors: () => [],
    };
  }

  const distances = bfsDistances(data.followedByUser, rootId);
  const blockedIds = computeOvermutedIds(
    data.followedByUser,
    data.followersByUser,
    data.mutedByUser,
    data.userMutedBy,
    distances,
    rootId,
    options?.overmuteThreshold ?? MINT_OVERMUTE_THRESHOLD,
  );

  // Feed blocked (direct mutes + overmutes) as root mutes into the PPR snapshot so
  // overmuted accounts get zero score AND cannot pass PPR mass to downstream accounts.
  const mutedByUser = new Map(data.mutedByUser);
  mutedByUser.set(rootId, blockedIds);
  const snapshot = createRankingSnapshot({
    getRoot: () => effectiveRoot,
    getInternalData: () => ({ ...data, mutedByUser }),
  });
  const ranking = calculateRanking(snapshot, {
    algorithm: 'pagerank',
    damping: options?.damping ?? MINT_PPR_DAMPING,
  });

  const directSeed = ranking.directSeed;
  const cache = new Map<string, AuthorTrust | null>();

  const evaluateAuthor = (rawPubkey: string): AuthorTrust | null => {
    const pubkey = normalizeHexPubkey(rawPubkey);
    if (!pubkey) return null;
    if (cache.has(pubkey)) return cache.get(pubkey)!;

    if (!data.ids.has(pubkey)) {
      cache.set(pubkey, null);
      return null;
    }
    const id = data.ids.id(pubkey);
    if (blockedIds.has(id)) {
      cache.set(pubkey, null);
      return null;
    }
    const distance = distances.get(id);
    if (distance === undefined) {
      cache.set(pubkey, null);
      return null;
    }
    const ppr = ranking.get(pubkey);
    if (!(ppr > 0) || !(directSeed > 0)) {
      cache.set(pubkey, null);
      return null;
    }
    const weight = id === rootId
      ? VIEWER_AUTHOR_WEIGHT
      : Math.min(MAX_AUTHOR_WEIGHT, ppr / directSeed);
    const evaluated: AuthorTrust = { pubkey, distance, ppr, weight };
    cache.set(pubkey, evaluated);
    return evaluated;
  };

  let sortedTopKeys: string[] | null = null;
  const topAuthors = (limit: number): string[] => {
    if (limit <= 0) return [];
    if (!sortedTopKeys) {
      const scored: Array<{ key: string; ppr: number }> = [];
      for (const key of snapshot.keys) {
        const trust = evaluateAuthor(key);
        if (trust) scored.push({ key: trust.pubkey, ppr: trust.ppr });
      }
      scored.sort((a, b) => b.ppr - a.ppr || a.key.localeCompare(b.key));
      sortedTopKeys = scored.map((entry) => entry.key);
    }
    return sortedTopKeys.slice(0, limit);
  };

  return {
    effectiveRoot,
    rootedAtViewer,
    directSeed,
    connectedUsersInGraph: Math.max(0, distances.size - blockedIds.size),
    evaluateAuthor,
    topAuthors,
  };
}

function extractMintReviewUrls(event: RawNostrEvent): string[] {
  if (event.kind !== 38000 || !Array.isArray(event.tags)) return [];
  const hasCashuKind = event.tags.some((t) => t[0] === 'k' && t[1] === '38172');
  if (!hasCashuKind) return [];
  const urls = new Set<string>();
  for (const tag of event.tags) {
    if (tag[0] !== 'u') continue;
    if (tag.length >= 3 && tag[2] && tag[2] !== 'cashu') continue;
    const normalized = normalizeMintDiscoveryUrl(tag[1]);
    if (normalized) urls.add(normalized);
  }
  return [...urls];
}

function extractNutzapMintUrls(event: RawNostrEvent): string[] {
  if (event.kind !== 10019 || !Array.isArray(event.tags)) return [];
  const urls = new Set<string>();
  for (const tag of event.tags) {
    if (tag[0] !== 'mint') continue;
    const units = tag.slice(2).map((u) => u.toLowerCase()).filter(Boolean);
    if (units.length > 0 && !units.includes('sat')) continue;
    const normalized = normalizeMintDiscoveryUrl(tag[1]);
    if (normalized) urls.add(normalized);
  }
  return [...urls];
}

function extractAnnouncementMeta(events: readonly RawNostrEvent[]): Map<string, { name?: string; description?: string; pubkey?: string }> {
  const out = new Map<string, { name?: string; description?: string; pubkey?: string }>();
  for (const ev of events) {
    if (ev.kind !== 38172 || !Array.isArray(ev.tags)) continue;
    const uTag = ev.tags.find((t) => t[0] === 'u' && (!t[2] || t[2] === 'cashu'));
    const url = normalizeMintDiscoveryUrl(uTag?.[1]);
    if (!url) continue;
    const dTag = ev.tags.find((t) => t[0] === 'd')?.[1]?.trim();
    let name: string | undefined;
    let description: string | undefined;
    if (ev.content) {
      try {
        const parsed = JSON.parse(ev.content) as Record<string, unknown>;
        if (typeof parsed.name === 'string' && parsed.name.trim()) name = parsed.name.trim();
        if (typeof parsed.about === 'string' && parsed.about.trim()) description = parsed.about.trim();
        else if (typeof parsed.description === 'string' && parsed.description.trim()) description = parsed.description.trim();
      } catch {
        // Ignore non-JSON announcement content
      }
    }
    if (!out.has(url)) {
      out.set(url, { name, description, pubkey: dTag || undefined });
    }
  }
  return out;
}

function mintHostLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname && parsed.pathname !== '/' ? `${parsed.host}${parsed.pathname}` : parsed.host;
  } catch {
    return url;
  }
}

export function rankDiscoveredMints(input: {
  reviews: readonly RawNostrEvent[];
  nutzapLists: readonly RawNostrEvent[];
  announcements?: readonly RawNostrEvent[];
  trust: MintTrustContext;
  httpInfoByUrl?: ReadonlyMap<string, MintHttpInfo>;
  profiles?: ReadonlyMap<string, ReviewerProfile>;
}): RankedMintDiscoveryResult {
  const { trust, httpInfoByUrl, profiles } = input;
  const announcementByUrl = extractAnnouncementMeta(input.announcements ?? []);

  // Build canonical URL map so case-variants sharing the same /v1/info mint pubkey
  // (e.g. mint.minibits.cash/bitcoin vs mint.minibits.cash/Bitcoin) collapse cleanly.
  const canonicalByMintPubkey = new Map<string, string>();
  const canonicalByLowerUrl = new Map<string, string>();
  if (httpInfoByUrl) {
    for (const [url, info] of httpInfoByUrl) {
      const normalized = normalizeMintDiscoveryUrl(url);
      if (!normalized || info.error) continue;
      if (info.pubkey && !canonicalByMintPubkey.has(info.pubkey)) {
        canonicalByMintPubkey.set(info.pubkey, normalized);
      }
      canonicalByLowerUrl.set(normalized.toLowerCase(), normalized);
    }
  }
  const canonicalizeUrl = (url: string): string => {
    const info = httpInfoByUrl?.get(url);
    if (info && !info.error && info.pubkey) {
      return canonicalByMintPubkey.get(info.pubkey) ?? url;
    }
    return canonicalByLowerUrl.get(url.toLowerCase()) ?? url;
  };

  // 1. Filter & deduplicate NIP-87 kind:38000 reviews (STRICTLY discard unconnected/muted/overmuted)
  let discardedReviewCount = 0;
  const latestReviewByAuthorUrl = new Map<string, { url: string; event: RawNostrEvent; trust: AuthorTrust }>();
  for (const event of input.reviews) {
    const urls = extractMintReviewUrls(event);
    if (urls.length === 0) continue;
    const authorTrust = trust.evaluateAuthor(event.pubkey);
    if (!authorTrust) {
      discardedReviewCount += 1;
      continue;
    }
    for (const rawUrl of urls) {
      const url = canonicalizeUrl(rawUrl);
      const key = `${authorTrust.pubkey}|${url}`;
      const prev = latestReviewByAuthorUrl.get(key);
      if (!prev || event.created_at > prev.event.created_at) {
        latestReviewByAuthorUrl.set(key, { url, event, trust: authorTrust });
      }
    }
  }

  // 2. Filter & deduplicate NIP-61 kind:10019 Nutzap mint lists (STRICTLY discard unconnected/muted/overmuted)
  let discardedNutzapCount = 0;
  const latestNutzapByAuthor = new Map<string, { event: RawNostrEvent; trust: AuthorTrust; urls: string[] }>();
  for (const event of input.nutzapLists) {
    if (event.kind !== 10019) continue;
    const urls = extractNutzapMintUrls(event);
    if (urls.length === 0) continue;
    const authorTrust = trust.evaluateAuthor(event.pubkey);
    if (!authorTrust) {
      discardedNutzapCount += 1;
      continue;
    }
    const prev = latestNutzapByAuthor.get(authorTrust.pubkey);
    if (!prev || event.created_at > prev.event.created_at) {
      latestNutzapByAuthor.set(authorTrust.pubkey, {
        event,
        trust: authorTrust,
        urls: [...new Set(urls.map(canonicalizeUrl))],
      });
    }
  }

  // 3. Aggregate per-mint PPR signals
  type Bucket = {
    url: string;
    reviewsByAuthor: Map<string, DiscoveredMintReview>;
    nutzapAuthors: Map<string, AuthorTrust>;
  };
  const buckets = new Map<string, Bucket>();
  const ensureBucket = (url: string): Bucket => {
    let bucket = buckets.get(url);
    if (!bucket) {
      bucket = { url, reviewsByAuthor: new Map(), nutzapAuthors: new Map() };
      buckets.set(url, bucket);
    }
    return bucket;
  };

  for (const { url, event, trust: authorTrust } of latestReviewByAuthorUrl.values()) {
    const bucket = ensureBucket(url);
    const { rating, comment } = parseMintReviewContent(event.content);
    const profile = profiles?.get(authorTrust.pubkey);
    const authorName = profile?.displayName?.trim() || profile?.name?.trim() || undefined;
    bucket.reviewsByAuthor.set(authorTrust.pubkey, {
      eventId: event.id,
      pubkey: authorTrust.pubkey,
      authorName,
      distance: authorTrust.distance,
      weight: authorTrust.weight,
      rating,
      comment,
      createdAt: event.created_at || 0,
    });
  }

  for (const { trust: authorTrust, urls } of latestNutzapByAuthor.values()) {
    for (const url of urls) {
      ensureBucket(url).nutzapAuthors.set(authorTrust.pubkey, authorTrust);
    }
  }

  const mints: DiscoveredMint[] = [];
  for (const bucket of buckets.values()) {
    const allAuthors = new Set<string>([
      ...bucket.reviewsByAuthor.keys(),
      ...bucket.nutzapAuthors.keys(),
    ]);

    let score = 0;
    let ratingWeightSum = 0;
    let ratingWeightedTotal = 0;
    let minDistance = UNREACHABLE_DISTANCE;

    for (const pubkey of allAuthors) {
      const review = bucket.reviewsByAuthor.get(pubkey);
      const nutzap = bucket.nutzapAuthors.get(pubkey);
      const distance = review?.distance ?? nutzap!.distance;
      minDistance = Math.min(minDistance, distance);

      if (review) {
        const centered = review.rating !== null ? review.rating - 3 : 1.0;
        const reviewContrib = review.weight * centered;
        if (review.rating !== null) {
          ratingWeightSum += review.weight;
          ratingWeightedTotal += review.weight * review.rating;
        }
        if (nutzap && (review.rating === null || review.rating >= 3)) {
          // Do not double-count an author who both uses and endorses a mint
          score += Math.max(reviewContrib, nutzap.weight * NUTZAP_USAGE_WEIGHT);
        } else {
          score += reviewContrib;
        }
      } else if (nutzap) {
        score += nutzap.weight * NUTZAP_USAGE_WEIGHT;
      }
    }

    const weightedRating = ratingWeightSum > 0 ? ratingWeightedTotal / ratingWeightSum : null;
    const warning = score < 0 || (weightedRating !== null && weightedRating < 2.5);
    const httpInfo = httpInfoByUrl?.get(bucket.url);
    const announcement = announcementByUrl.get(bucket.url);
    const reviews = [...bucket.reviewsByAuthor.values()].sort(
      (a, b) => b.weight - a.weight || b.createdAt - a.createdAt || a.pubkey.localeCompare(b.pubkey),
    );

    mints.push({
      url: bucket.url,
      name: httpInfo?.name?.trim() || announcement?.name || mintHostLabel(bucket.url),
      description: httpInfo?.description?.trim() || announcement?.description,
      motd: httpInfo?.motd,
      pubkey: httpInfo?.pubkey || announcement?.pubkey,
      iconUrl: httpInfo?.iconUrl,
      score,
      weightedRating,
      reviewCount: reviews.length,
      nutzapUserCount: bucket.nutzapAuthors.size,
      supporterCount: allAuthors.size,
      minDistance: Number.isFinite(minDistance) ? minDistance : 99,
      warning,
      unreachable: Boolean(httpInfo?.error),
      depositsDisabled: Boolean(httpInfo?.depositsDisabled),
      withdrawalsDisabled: Boolean(httpInfo?.withdrawalsDisabled),
      infoLoaded: Boolean(httpInfo),
      reviews,
    });
  }

  mints.sort((a, b) => {
    if (a.unreachable !== b.unreachable) return a.unreachable ? 1 : -1;
    if (a.depositsDisabled !== b.depositsDisabled) return a.depositsDisabled ? 1 : -1;
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    const ratingDiff = (b.weightedRating ?? 0) - (a.weightedRating ?? 0);
    if (Math.abs(ratingDiff) > 1e-9) return ratingDiff;
    if (b.supporterCount !== a.supporterCount) return b.supporterCount - a.supporterCount;
    if (a.minDistance !== b.minDistance) return a.minDistance - b.minDistance;
    return a.url.localeCompare(b.url);
  });

  return {
    mints,
    effectiveRoot: trust.effectiveRoot,
    rootedAtViewer: trust.rootedAtViewer,
    connectedUsersInGraph: trust.connectedUsersInGraph,
    discardedReviewCount,
    discardedNutzapCount,
  };
}
