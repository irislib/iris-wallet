/**
 * A mint that is asked too often refuses everyone behind the same connection for a while, and asking
 * on makes that last longer. After a refusal nothing more is sent to that mint until it had a rest.
 * All tabs share one connection, so they share the rest too.
 */
export interface MintRefusalOptions {
  now?: () => number;
  online?: () => boolean;
  /** Tells the other tabs, and hears from them. */
  share?: { post: (origin: string, until: number) => void; listen: (heard: (origin: string, until: number) => void) => void };
}

interface MintState {
  until: number;
  refusals: number;
  /** Answers a browser may not read look the same as no connection, so only a row of them counts. */
  silent: number;
}

const FIRST_REST_MS = 60_000;
const LONGEST_REST_MS = 15 * 60_000;
const SILENT_IS_REFUSAL = 4;

function mintRequest(input: RequestInfo | URL): string | null {
  try {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    return /\/v1\//.test(url.pathname) && /^https?:$/.test(url.protocol) ? url.origin : null;
  } catch {
    return null;
  }
}

function askedToWait(response: Response, now: number): number {
  const value = response.headers.get('Retry-After')?.trim() ?? '';
  const wait = /^\d+$/.test(value) ? Number(value) * 1_000 : Date.parse(value) - now;
  return Number.isFinite(wait) && wait > 0 ? wait : 0;
}

/** Mints answer their own errors as JSON. A refusal comes from the server in front of them. */
function isRefusal(response: Response): boolean {
  return response.status === 429 || (response.status === 403 && !/json/i.test(response.headers.get('Content-Type') ?? ''));
}

function resting(seconds: number): Response {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return new Response(
    JSON.stringify({ detail: `This mint is limiting requests from your connection. Trying again in ${minutes} min.`, code: 0 }),
    { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': String(Math.max(1, Math.ceil(seconds))) } },
  );
}

export function createMintRefusalFetch(baseFetch: typeof fetch, options: MintRefusalOptions = {}): typeof fetch {
  const now = options.now ?? Date.now;
  const online = options.online ?? (() => globalThis.navigator?.onLine !== false);
  const mints = new Map<string, MintState>();
  const stateOf = (origin: string) => {
    let state = mints.get(origin);
    if (!state) mints.set(origin, (state = { until: 0, refusals: 0, silent: 0 }));
    return state;
  };
  options.share?.listen((origin, until) => {
    if (Number.isFinite(until)) stateOf(origin).until = Math.min(Math.max(stateOf(origin).until, until), now() + LONGEST_REST_MS);
  });

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const origin = mintRequest(input);
    if (!origin) return baseFetch(input, init);
    const state = stateOf(origin);
    if (state.until > now()) return resting((state.until - now()) / 1_000);

    const rest = (asked: number) => {
      // Requests that were already on their way are one refusal, not many.
      if (state.until <= now()) state.refusals += 1;
      const wait = Math.min(LONGEST_REST_MS, Math.max(asked, FIRST_REST_MS * 2 ** Math.min(8, state.refusals - 1)));
      state.until = Math.max(state.until, now() + wait);
      state.silent = 0;
      options.share?.post(origin, state.until);
    };
    try {
      const response = await baseFetch(input, init);
      if (isRefusal(response)) rest(askedToWait(response, now()));
      else {
        state.silent = 0;
        state.refusals = 0;
      }
      return response;
    } catch (error) {
      if (error instanceof TypeError && online() && (state.silent += 1) >= SILENT_IS_REFUSAL) rest(0);
      throw error;
    }
  }) as typeof fetch;
}

/** Every request of this worker goes through here, whichever library sends it. */
export function guardMintRequests(): void {
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('iris-wallet:mint-rest');
  globalThis.fetch = createMintRefusalFetch(globalThis.fetch.bind(globalThis), {
    share: channel
      ? {
          post: (origin, until) => channel.postMessage({ origin, until }),
          listen: (heard) => {
            channel.onmessage = (event: MessageEvent<{ origin?: unknown; until?: unknown }>) => {
              const { origin, until } = event.data ?? {};
              if (typeof origin === 'string' && typeof until === 'number') heard(origin, until);
            };
          },
        }
      : undefined,
  });
}
