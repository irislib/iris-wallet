import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSharedWalletFramePolicy,
  DEFAULT_SHARED_WALLET_ALLOWED_ORIGINS,
  DEFAULT_SHARED_WALLET_BRIDGE_PATH,
  DEFAULT_SHARED_WALLET_EMBED_PATH,
} from '@iris/wallet';
import worker, { DEFAULT_ALLOWED_FRAME_ANCESTORS } from '../scripts/https-static-assets-worker.mjs';

function makeEnv(files = {}) {
  return {
    ASSETS: {
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname in files) {
          return new Response(files[pathname], {
            status: 200,
            headers: { 'content-type': pathname.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/javascript' },
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    },
  };
}

test('worker frame-ancestors allowlist matches @iris/wallet exactly', () => {
  assert.deepEqual(DEFAULT_ALLOWED_FRAME_ANCESTORS, [...DEFAULT_SHARED_WALLET_ALLOWED_ORIGINS]);
});

test('redirects http to https with 308', async () => {
  const res = await worker.fetch(new Request('http://wallet.iris.to/'), makeEnv({ '/index.html': '<h1>ok</h1>' }));
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), 'https://wallet.iris.to/');
});

test('/bridge.html (and legacy /bridge) sets explicit frame-ancestors, connect-src https: wss:, COEP require-corp, CORP cross-origin, and no X-Frame-Options', async () => {
  assert.equal(DEFAULT_SHARED_WALLET_BRIDGE_PATH, '/bridge.html');
  for (const path of ['/bridge.html', '/bridge']) {
    const res = await worker.fetch(
      new Request(`https://wallet.iris.to${path}`, { headers: { 'x-forwarded-proto': 'https' } }),
      makeEnv({ '/bridge.html': '<script></script>' }),
    );
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.match(csp, /frame-ancestors .*https:\/\/social\.iris\.to/);
    assert.match(csp, /connect-src https: wss:/);
    assert.match(csp, /frame-src https:\/\/login\.iris\.to/);
    assert.match(csp, /img-src 'self' data: blob:/);
    assert.match(csp, /worker-src 'self'/);
    assert.equal(res.headers.get('x-frame-options'), null);
    assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  const policy = buildSharedWalletFramePolicy();
  assert.equal(policy.default, 'none');
  assert.ok(policy.paths['/bridge.html']?.samePublisherApps.includes('torrents'));
  assert.ok(policy.paths['/embed.html']?.samePublisherApps.includes('torrents'));
});

test('/embed.html (and legacy /embed) allows framing by allowlisted *.iris.to origins with COEP require-corp and CORP cross-origin', async () => {
  assert.equal(DEFAULT_SHARED_WALLET_EMBED_PATH, '/embed.html');
  for (const path of ['/embed.html', '/embed']) {
    const res = await worker.fetch(
      new Request(`https://wallet.iris.to${path}`, { headers: { 'x-forwarded-proto': 'https' } }),
      makeEnv({ '/embed.html': '<div id="app"></div>' }),
    );
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.match(csp, /frame-ancestors .*https:\/\/video\.iris\.to/);
    assert.match(csp, /frame-ancestors .*https:\/\/nostreddit\.iris\.to/);
    assert.equal(res.headers.get('x-frame-options'), null);
    assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  }
});

test('/ wallet page forbids framing and sets COOP same-origin', async () => {
  const res = await worker.fetch(
    new Request('https://wallet.iris.to/', { headers: { 'x-forwarded-proto': 'https' } }),
    makeEnv({ '/index.html': '<div id="app"></div>' }),
  );
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
});

test('assets are immutable same-origin and unknown paths return 404', async () => {
  const env = makeEnv({ '/assets/index-12345678.js': 'console.log(1);' });
  const asset = await worker.fetch(
    new Request('https://wallet.iris.to/assets/index-12345678.js', { headers: { 'x-forwarded-proto': 'https' } }),
    env,
  );
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(asset.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal(asset.headers.get('cross-origin-resource-policy'), 'same-origin');

  const missing = await worker.fetch(
    new Request('https://wallet.iris.to/does-not-exist', { headers: { 'x-forwarded-proto': 'https' } }),
    env,
  );
  assert.equal(missing.status, 404);
});
