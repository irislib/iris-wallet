export interface RestoreFetchPacingOptions {
  minIntervalMs?: number;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const DEFAULT_MIN_INTERVAL_MS = 280;
const DEFAULT_RETRY_DELAYS_MS = [1_500, 3_000] as const;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function resolveRequestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof Request !== 'undefined' && input instanceof Request && input.method) {
    return input.method.toUpperCase();
  }
  return 'GET';
}

function isRestorePost(input: RequestInfo | URL, init?: RequestInit): boolean {
  if (resolveRequestMethod(input, init) !== 'POST') return false;
  try {
    const pathname = new URL(resolveRequestUrl(input)).pathname;
    return /\/v1\/restore\/?$/i.test(pathname);
  } catch {
    return /\/v1\/restore\/?$/i.test(resolveRequestUrl(input));
  }
}

/**
 * Wraps fetch to gently pace Cashu NUT-13 POST /v1/restore bursts and retry
 * transient rate limits (HTTP 429/503 or CORS-stripped TypeError), preventing
 * nginx-fronted mints like Minibits from rejecting multi-keyset restores.
 */
export function createPacedRestoreFetch(
  baseFetch: typeof fetch,
  options: RestoreFetchPacingOptions = {},
): typeof fetch {
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const nextSlotByEndpoint = new Map<string, number>();

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!isRestorePost(input, init)) {
      return baseFetch(input, init);
    }

    const endpoint = resolveRequestUrl(input);
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      const targetAt = nextSlotByEndpoint.get(endpoint) ?? 0;
      const waitMs = targetAt - now();
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      nextSlotByEndpoint.set(endpoint, now() + minIntervalMs);

      try {
        const response = await baseFetch(input, init);
        if ((response.status === 429 || response.status === 503) && attempt < retryDelaysMs.length) {
          const retryMs = retryDelaysMs[attempt]!;
          nextSlotByEndpoint.set(endpoint, now() + retryMs);
          await sleep(retryMs);
          continue;
        }
        return response;
      } catch (error) {
        if (error instanceof TypeError && attempt < retryDelaysMs.length) {
          const retryMs = retryDelaysMs[attempt]!;
          nextSlotByEndpoint.set(endpoint, now() + retryMs);
          await sleep(retryMs);
          continue;
        }
        throw error;
      }
    }

    return baseFetch(input, init);
  }) as typeof fetch;
}

let activeRestoreDepth = 0;
let savedFetch: typeof fetch | null = null;

export async function withRestoreFetchPacing<T>(
  task: () => Promise<T>,
  options?: RestoreFetchPacingOptions,
): Promise<T> {
  if (typeof globalThis.fetch !== 'function') {
    return task();
  }
  if (activeRestoreDepth === 0) {
    savedFetch = globalThis.fetch;
    globalThis.fetch = createPacedRestoreFetch(savedFetch.bind(globalThis), options);
  }
  activeRestoreDepth += 1;
  try {
    return await task();
  } finally {
    activeRestoreDepth -= 1;
    if (activeRestoreDepth === 0 && savedFetch) {
      globalThis.fetch = savedFetch;
      savedFetch = null;
    }
  }
}
