import { DEFAULT_SHARED_WALLET_ALLOWED_ORIGINS } from '@iris/wallet';

export const DEFAULT_ALLOWED_FRAME_ANCESTORS = [...DEFAULT_SHARED_WALLET_ALLOWED_ORIGINS];

function forwardedScheme(request) {
  const forwardedProto = request.headers.get('x-forwarded-proto');
  if (forwardedProto) return forwardedProto.toLowerCase();
  const visitor = request.headers.get('cf-visitor');
  if (!visitor) return '';
  try {
    const parsed = JSON.parse(visitor);
    return typeof parsed.scheme === 'string' ? parsed.scheme.toLowerCase() : '';
  } catch {
    return '';
  }
}

function shouldRedirectToHttps(request, url) {
  const scheme = forwardedScheme(request);
  if (request.cf && !request.cf.tlsVersion) return true;
  return scheme === 'http' || (!scheme && url.protocol === 'http:');
}

function isFingerprintedAsset(pathname) {
  return /^\/assets\/[^/]+-[a-z0-9_-]{8,}\.[a-z0-9]+$/i.test(pathname);
}

function resolveAllowedFrameAncestors(env) {
  const raw = env?.IRIS_WALLET_ALLOWED_ORIGINS;
  if (typeof raw === 'string' && raw.trim()) {
    const origins = raw
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => /^https?:\/\/[^/\s]+$/i.test(entry));
    if (origins.length > 0) return origins;
  }
  return DEFAULT_ALLOWED_FRAME_ANCESTORS;
}

function buildCsp(frameAncestors) {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src https: wss:",
    "frame-src https://login.iris.to",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${frameAncestors}`,
  ].join('; ');
}

function withHeaders(response, entries) {
  const headers = new Headers(response.headers);
  for (const [name, value] of entries) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const COMMON_HEADERS = [
  ['strict-transport-security', 'max-age=31536000; includeSubDomains'],
  ['x-content-type-options', 'nosniff'],
  ['referrer-policy', 'no-referrer'],
  ['origin-agent-cluster', '?1'],
  ['permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'],
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (shouldRedirectToHttps(request, url)) {
      url.protocol = 'https:';
      url.port = '';
      return Response.redirect(url.toString(), 308);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    if (url.pathname === '/bridge' || url.pathname === '/bridge.html') {
      const assetUrl = new URL('/bridge.html', url.origin);
      const response = await env.ASSETS.fetch(new Request(assetUrl, request));
      const ancestors = resolveAllowedFrameAncestors(env).join(' ');
      return withHeaders(response, [
        ...COMMON_HEADERS,
        ['content-security-policy', buildCsp(ancestors)],
        ['x-frame-options', null],
        ['cross-origin-embedder-policy', 'require-corp'],
        ['cross-origin-resource-policy', 'cross-origin'],
        ['cache-control', 'no-store'],
      ]);
    }

    if (url.pathname === '/embed' || url.pathname === '/embed.html') {
      const assetUrl = new URL('/embed.html', url.origin);
      const response = await env.ASSETS.fetch(new Request(assetUrl, request));
      const ancestors = resolveAllowedFrameAncestors(env).join(' ');
      return withHeaders(response, [
        ...COMMON_HEADERS,
        ['content-security-policy', buildCsp(ancestors)],
        ['x-frame-options', null],
        ['cross-origin-embedder-policy', 'require-corp'],
        ['cross-origin-resource-policy', 'cross-origin'],
        ['cache-control', 'no-store'],
      ]);
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      const assetUrl = new URL('/index.html', url.origin);
      const response = await env.ASSETS.fetch(new Request(assetUrl, request));
      return withHeaders(response, [
        ...COMMON_HEADERS,
        ['content-security-policy', buildCsp("'none'")],
        ['x-frame-options', 'DENY'],
        ['cross-origin-opener-policy', 'same-origin'],
        ['cross-origin-embedder-policy', 'require-corp'],
        ['cross-origin-resource-policy', 'same-origin'],
        ['cache-control', 'no-store'],
      ]);
    }

    if (url.pathname === '/iris-wallet-icon.svg') {
      const response = await env.ASSETS.fetch(request);
      if (!response.ok) return new Response('Not Found', { status: 404 });
      return withHeaders(response, [
        ...COMMON_HEADERS,
        ['cross-origin-resource-policy', 'same-origin'],
        ['cache-control', 'public, max-age=86400'],
      ]);
    }

    if (url.pathname.startsWith('/assets/')) {
      const response = await env.ASSETS.fetch(request);
      if (!response.ok) {
        return new Response('Not Found', {
          status: 404,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
      const immutable = isFingerprintedAsset(url.pathname);
      return withHeaders(response, [
        ...COMMON_HEADERS,
        ['cross-origin-embedder-policy', 'require-corp'],
        ['cross-origin-resource-policy', 'same-origin'],
        ['cache-control', immutable ? 'public, max-age=31536000, immutable' : 'no-store'],
      ]);
    }

    return new Response('Not Found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  },
};
