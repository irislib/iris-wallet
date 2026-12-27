import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { expect, test } from '@playwright/test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { SocialGraph } from 'nostr-social-graph';

const provenance = JSON.parse(
  readFileSync(new URL('../../src/assets/socialGraphSnapshot.provenance.json', import.meta.url), 'utf8'),
) as { root: string };

const mintUrl = 'http://cashu-release-fixture.localhost';
// Generator G (private scalar 1): C_ = 1 * B_ = B_, unblinds to C = Y -> valid 1-sat proof with no network.
const mintKey = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const keysetId = '00' + createHash('sha256').update(Buffer.from(mintKey, 'hex')).digest('hex').slice(0, 14);
const keyset = { id: keysetId, unit: 'sat', active: true, input_fee_ppk: 0 };
const code = (secret: string) => 'cashuA' + Buffer.from(JSON.stringify({ token: [{ mint: mintUrl, proofs: [{ amount: 1, id: keysetId, secret, C: mintKey }] }], unit: 'sat' })).toString('base64url');
const token = code('Iris wallet e2e fixture proof');

test('receives ecash token, persists across reload, reveals backup phrase, and switches wallets', async ({ page }) => {
  const headers = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
  };
  let usedUp = false;
  await page.context().route(`${mintUrl}/**`, async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    if (pathname === '/v1/info') {
      await route.fulfill({ json: { name: 'Fixture Mint', pubkey: mintKey, nuts: {} }, headers });
      return;
    }
    if (pathname === '/v1/keysets') {
      await route.fulfill({ json: { keysets: [keyset] }, headers });
      return;
    }
    if (pathname === '/v1/keys' || pathname === `/v1/keys/${keysetId}`) {
      await route.fulfill({ json: { keysets: [{ ...keyset, keys: { 1: mintKey } }] }, headers });
      return;
    }
    if (pathname === '/v1/swap' && request.method() === 'POST') {
      if (usedUp) {
        await route.fulfill({ status: 400, json: { code: 11001, detail: 'Token already spent.' }, headers });
        return;
      }
      const { outputs } = request.postDataJSON();
      await route.fulfill({
        json: { signatures: outputs.map((out: { id: string; amount: number; B_: string }) => ({ id: out.id, amount: out.amount, C_: out.B_ })) },
        headers,
      });
      return;
    }
    await route.fulfill({ status: 404, json: { detail: 'Unexpected fixture route' }, headers });
  });

  await page.goto('/');
  const balance = page.getByTestId('wallet-balance');
  const displayedSats = async () => (await balance.innerText()).replace(/[^0-9-]/g, '');
  await expect.poll(displayedSats).toBe('0');

  // Receive fixture token (also trusts mint on receive).
  await page.getByTestId('wallet-receive').click();
  await page.getByTestId('receive-ecash-input').fill(token.slice(0, 40));
  await expect(page.getByTestId('receive-error')).toContainText('could not be read');
  await expect(page.getByTestId('receive-ecash-submit')).toHaveCount(0);
  await page.getByTestId('receive-ecash-input').fill(`Here you go: ${token}`);
  // The long code gives way to what it is worth, and a new mint is asked about once.
  await expect(page.getByTestId('receive-ecash-input')).toHaveCount(0);
  await expect(page.getByTestId('receive-preview')).toContainText('1 sats');
  await page.getByTestId('receive-ecash-submit').click();
  await expect.poll(displayedSats).toBe('1');

  // From a mint this person uses, a pasted code is collected without another press.
  await page.getByTestId('wallet-receive').click();
  await page.getByTestId('receive-ecash-input').fill(code('another fixture proof'));
  await expect(page.getByTestId('receive-modal')).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(displayedSats).toBe('2');

  // The same code again brings nothing, and nothing is lost either.
  await page.getByTestId('wallet-receive').click();
  await page.getByTestId('receive-ecash-input').fill(token);
  await expect(page.getByTestId('receive-error')).toHaveText('You already have the money from this code.', { timeout: 10_000 });
  await expect(page.getByTestId('receive-ecash-submit')).toHaveCount(0);
  await page.getByTestId('receive-ecash-other').click();

  // One that was used already says so, without showing the code again.
  usedUp = true;
  await page.getByTestId('receive-ecash-input').fill(code('a used fixture proof'));
  await expect(page.getByTestId('receive-error')).toContainText('already used', { timeout: 10_000 });
  await expect(page.getByTestId('receive-ecash-submit')).toHaveCount(0);
  if (process.env.WALLET_SHOTS) await page.screenshot({ path: `${process.env.WALLET_SHOTS}/iw-again.png` });
  await page.getByTestId('receive-ecash-other').click();
  await expect(page.getByTestId('receive-ecash-input')).toHaveValue('');
  if (process.env.WALLET_SHOTS) await page.screenshot({ path: `${process.env.WALLET_SHOTS}/iw-empty.png` });
  await page.getByRole('button', { name: 'Close' }).click();

  // Reload and confirm IndexedDB persistence.
  await page.reload();
  await expect.poll(displayedSats).toBe('2');
  await expect(balance).toHaveAttribute('data-unit', 'sat');

  // Open Settings & Backup modal from header gear button, reveal 12-word phrase, verify fiat currency selector.
  await page.getByTestId('wallet-settings-btn').click();
  await page.getByTestId('backup-reveal').click();
  const mnemonic = await page.getByTestId('backup-mnemonic').inputValue();
  expect(mnemonic.trim().split(/\s+/)).toHaveLength(12);
  const seedHex = await page.getByTestId('backup-seed-hex').inputValue();
  expect(seedHex).toMatch(/^[0-9a-f]{128}$/);
  await expect(page.getByTestId('fiat-currency-select')).toBeVisible();
  await page.getByTestId('wallet-settings-modal').getByRole('button', { name: 'Close' }).click();

  // Open wallet dropdown in header, create a Routing Pocket wallet.
  await page.getByTestId('wallet-selector').click();
  await page.getByTestId('wallet-menu-add').click();
  await page.getByTestId('create-wallet-name').fill('Routing Pocket');
  await page.getByTestId('create-wallet-kind').selectOption('routing');
  await page.getByTestId('create-wallet-submit').click();
  await expect.poll(displayedSats).toBe('0');

  // Switch back to Main Wallet via header dropdown and confirm the 2 sats are still there.
  await page.getByTestId('wallet-selector').click();
  await page.locator('[data-testid="wallet-option"][data-wallet-id="default"]').click();
  await expect.poll(displayedSats).toBe('2');

  // Verify /embed shows balance + Receive/Send + Back up link, and NEVER exposes seed reveal or settings modal.
  await page.goto('/embed.html?theme=dark#backup');
  await expect.poll(displayedSats).toBe('2');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByTestId('wallet-settings-btn')).toHaveCount(0);
  await expect(page.getByTestId('backup-reveal')).toHaveCount(0);
  await expect(page.getByTestId('embed-manage-link')).toHaveAttribute('href', /#backup$/);
});

test('discovers Web-of-Trust mints with progress/countdown, filters closing mints and spam, expands reviews, and adds a mint', async ({ page }) => {
  const trustedMintUrl = 'https://trusted-wot.mint.example';
  const closingMintUrl = 'https://closing-coinos.mint.example';
  const spamMintUrl = 'https://unconnected-spam.mint.example';
  const forgedMintUrl = 'https://forged-review.mint.example';
  const relayUrl = 'wss://mock-relay.example';
  const sign = (sk: Uint8Array, kind: number, created_at: number, tags: string[][], content: string) =>
    JSON.parse(JSON.stringify(finalizeEvent({ kind, created_at, tags, content }, sk))) as Record<string, unknown>;
  const connectedKey = generateSecretKey();
  const unconnectedKey = generateSecretKey();
  const connectedPubkey = getPublicKey(connectedKey);
  // The wallet's trust network, with one person in it whose key this test has.
  const graph = new SocialGraph(provenance.root);
  graph.handleEvent({
    id: '1'.repeat(64), pubkey: provenance.root, created_at: 1000, kind: 3,
    tags: [['p', connectedPubkey]], content: '', sig: '2'.repeat(128),
  });
  const graphBytes = Buffer.from(await graph.toBinary());
  await page.route('**/socialGraph*.bin', (route) => route.fulfill({ body: graphBytes, contentType: 'application/octet-stream' }));
  const headers = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
  };

  await page.addInitScript((relays) => {
    (window as Window & { __IRIS_WALLET_RELAYS__?: string[] }).__IRIS_WALLET_RELAYS__ = relays;
  }, [relayUrl]);

  await page.context().route(`${trustedMintUrl}/**`, async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    if (pathname === '/v1/info') {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await route.fulfill({
        json: {
          name: 'Trusted WoT Mint',
          pubkey: mintKey,
          nuts: {
            '4': { methods: [{ method: 'bolt11', unit: 'sat' }], disabled: false },
            '5': { methods: [{ method: 'bolt11', unit: 'sat' }], disabled: false },
          },
        },
        headers,
      });
      return;
    }
    if (pathname === '/v1/keysets') {
      await route.fulfill({ json: { keysets: [keyset] }, headers });
      return;
    }
    if (pathname === '/v1/keys' || pathname === `/v1/keys/${keysetId}`) {
      await route.fulfill({ json: { keysets: [{ ...keyset, keys: { 1: mintKey } }] }, headers });
      return;
    }
    await route.fulfill({ status: 404, json: { detail: 'Unexpected route' }, headers });
  });

  await page.context().route(`${closingMintUrl}/**`, async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    if (pathname === '/v1/info') {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await route.fulfill({
        json: {
          name: 'Closing Mint',
          pubkey: '03'.padEnd(66, 'a'),
          motd: 'This mint is closing. Deposits and Lightning withdrawals are off.',
          nuts: {
            '4': { methods: [], disabled: true },
            '5': { methods: [], disabled: true },
          },
        },
        headers,
      });
      return;
    }
    await route.fulfill({ status: 404, json: { detail: 'Unexpected route' }, headers });
  });

  await page.routeWebSocket(relayUrl, (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw)) as unknown[];
      if (msg[0] !== 'REQ') return;
      const subId = String(msg[1]);
      const filter = (msg[2] ?? {}) as { kinds?: number[] };
      const kinds = filter.kinds ?? [];
      setTimeout(() => {
        if (kinds.includes(38000)) {
          const review = (sk: Uint8Array, at: number, mint: string, text: string) =>
            sign(sk, 38000, at, [['d', mint], ['k', '38172'], ['u', mint, 'cashu']], text);
          ws.send(JSON.stringify(['EVENT', subId, review(connectedKey, 1730000000, trustedMintUrl, '[5/5] Instant melts and great uptime')]));
          ws.send(JSON.stringify(['EVENT', subId, review(connectedKey, 1730000002, closingMintUrl, '[5/5] Used to be great before shutting down')]));
          ws.send(JSON.stringify(['EVENT', subId, review(unconnectedKey, 1730000001, spamMintUrl, '[5/5] Totally legit spam mint')]));
          // A relay putting a trusted person's name on a review they never wrote.
          ws.send(JSON.stringify(['EVENT', subId, {
            ...review(unconnectedKey, 1730000003, forgedMintUrl, '[5/5] Trust me'),
            pubkey: connectedPubkey,
          }]));
        }
        if (kinds.includes(0)) {
          ws.send(JSON.stringify(['EVENT', subId, sign(connectedKey, 0, 1730000000, [], JSON.stringify({ display_name: 'Trusted Friend' }))]));
        }
        ws.send(JSON.stringify(['EOSE', subId]));
      }, 300);
    });
  });

  await page.goto('/');
  await page.getByTestId('wallet-tab-mints').click();

  // Progress indicator and live countdown appear during discovery
  const progressBox = page.getByTestId('discover-mints-progress');
  await expect(progressBox).toBeVisible({ timeout: 10_000 });
  await expect(progressBox.getByRole('progressbar')).toBeVisible();
  await expect(page.getByTestId('discover-mints-countdown')).toHaveText(/\d+s|<1s/);

  // Once probing finishes, progress hides and only the healthy mint remains recommended
  await expect(progressBox).toHaveCount(0, { timeout: 15_000 });
  const items = page.getByTestId('discover-mint-item');
  await expect(items).toHaveCount(1, { timeout: 15_000 });
  await expect(items.first()).toContainText('Trusted WoT Mint');
  await expect(items.first()).toContainText('5.0');
  await expect(page.getByTestId('discover-mints-list')).not.toContainText('unconnected-spam.mint.example');
  await expect(page.getByTestId('discover-mints-list')).not.toContainText('closing-coinos.mint.example');
  await expect(page.getByTestId('discover-mints-list')).not.toContainText('forged-review.mint.example');

  // Expand connected review
  await items.first().getByTestId('discover-mint-reviews-toggle').click();
  await expect(page.getByTestId('discover-mint-reviews-list')).toContainText('Trusted Friend');
  await expect(page.getByTestId('discover-mint-reviews-list')).toContainText('Instant melts and great uptime');

  // Add discovered mint in one click
  await items.first().getByTestId('discover-mint-add').click();
  await expect(items.first().getByTestId('discover-mint-added')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('wallet-mints-list')).toContainText('Trusted WoT Mint');
});

function makeValidBolt11(hrp: string): string {
  const charset = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const data = new Array<number>(52).fill(0);
  const polymod = (values: number[]) => {
    let chk = 1;
    for (const v of values) {
      const b = chk >>> 25;
      chk = ((chk & 0x1ff_ffff) << 5) ^ v;
      for (let i = 0; i < 5; i += 1) if ((b >>> i) & 1) chk ^= gen[i]!;
    }
    return chk;
  };
  const hrpExpand = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
  const mod = polymod([...hrpExpand, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...checksum].map((v) => charset[v]).join('')}`;
}

test('Cashu rejects mismatched Lightning amounts before starting a payment', async ({ page }) => {
  await page.context().route('**/*', (route) => new URL(route.request().url()).hostname === '127.0.0.1'
    ? route.continue() : route.abort());
  const ready = page.waitForEvent('worker', (worker) => worker.url().includes('wallet.worker'));
  await page.goto('/');
  const workerUrl = (await ready).url();
  await expect(page.getByTestId('wallet-balance')).toBeVisible();
  // Use the built worker with a fresh, empty wallet. The UI only submits whole sats.
  const errors = await page.evaluate(async ({ workerUrl, invoice }) => {
    const worker = new Worker(workerUrl, { type: 'module' });
    const results = [];
    for (const type of ['wallet:preparePayment', 'wallet:payInvoice']) {
      for (const expectedBits of [20, 21.5, 22]) {
        const requestId = 'payment_' + results.length;
        const reply = new Promise((resolve) => {
          worker.onmessage = ({ data }) => { if (data.requestId === requestId) resolve(data); };
        });
        worker.postMessage({ type, requestId, intentId: requestId, invoice, expectedBits, maxFeeBits: 0 });
        results.push(await reply);
      }
    }
    worker.terminate();
    return results;
  }, { workerUrl, invoice: makeValidBolt11('lnbc210n') });
  for (const error of errors) {
    expect(error).toMatchObject({ type: 'wallet:error', message: expect.stringMatching(/amount/i), paymentStarted: false });
  }
});

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

async function startLocalWsRelay(
  onClient: (client: { send: (text: string) => void; onMessage: (fn: (text: string) => void) => void; onClose: (fn: () => void) => void }) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<Duplex>();
  const server: Server = createServer();
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);

    const msgListeners: Array<(text: string) => void> = [];
    const closeListeners: Array<() => void> = [];
    let buf = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        const masked = (buf[1]! & 0x80) !== 0;
        let len = buf[1]! & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        buf = buf.subarray(offset + maskLen + len);
        if (mask) {
          for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ mask[i % 4]!;
        }
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x1) {
          const text = payload.toString('utf8');
          for (const fn of msgListeners) fn(text);
        }
      }
    });

    // A browser may hang up while an answer is on its way.
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      for (const fn of closeListeners) fn();
    });

    onClient({
      send: (text: string) => {
        if (!socket.destroyed) socket.write(encodeWsTextFrame(text));
      },
      onMessage: (fn) => msgListeners.push(fn),
      onClose: (fn) => closeListeners.push(fn),
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `ws://127.0.0.1:${port}/`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('connects an NWC wallet, views balance/history, creates and pays Lightning invoices, and disconnects safely', async ({ page }) => {
  const walletSk = generateSecretKey();
  const clientSk = generateSecretKey();
  const walletPubkey = getPublicKey(walletSk);
  const clientSecretHex = [...clientSk].map((b) => b.toString(16).padStart(2, '0')).join('');
  const invoice21Sats = makeValidBolt11('lnbc210n');
  const generatedInvoice = makeValidBolt11('lnbc500n');

  let balanceMsats = 500_000;
  const transactions: Array<Record<string, unknown>> = [
    { type: 'incoming', amount: 500_000, payment_hash: 'initial-in', created_at: 1730000000, settled_at: 1730000005 },
  ];

  const infoEvent = finalizeEvent({
    kind: 13_194,
    created_at: Math.floor(Date.now() / 1_000),
    tags: [['encryption', 'nip44_v2 nip04']],
    content: 'get_info get_balance make_invoice pay_invoice list_transactions',
  }, walletSk);

  const activeSubscribers = new Set<(event: ReturnType<typeof finalizeEvent>) => void>();

  const relay = await startLocalWsRelay((ws) => {
    const subs = new Map<string, { kinds?: number[]; '#e'?: string[] }>();
    const dispatch = (ev: ReturnType<typeof finalizeEvent>) => {
      for (const [subId, filter] of subs) {
        if (filter.kinds && !filter.kinds.includes(ev.kind)) continue;
        if (filter['#e'] && !ev.tags.some((t) => t[0] === 'e' && filter['#e']!.includes(t[1]!))) continue;
        ws.send(JSON.stringify(['EVENT', subId, ev]));
      }
    };
    activeSubscribers.add(dispatch);
    ws.onClose(() => activeSubscribers.delete(dispatch));

    ws.onMessage((raw) => {
      const msg = JSON.parse(raw) as unknown[];
      if (msg[0] === 'REQ') {
        const subId = String(msg[1]);
        const filter = (msg[2] ?? {}) as { kinds?: number[]; '#e'?: string[] };
        subs.set(subId, filter);
        if (filter.kinds?.includes(13_194)) {
          ws.send(JSON.stringify(['EVENT', subId, infoEvent]));
        }
        ws.send(JSON.stringify(['EOSE', subId]));
      } else if (msg[0] === 'CLOSE') {
        subs.delete(String(msg[1]));
      } else if (msg[0] === 'EVENT') {
        const reqEvent = msg[1] as { id: string; pubkey: string; content: string };
        ws.send(JSON.stringify(['OK', reqEvent.id, true, '']));
        const convKey = nip44.getConversationKey(walletSk, reqEvent.pubkey);
        const { method, params } = JSON.parse(nip44.decrypt(reqEvent.content, convKey)) as {
          method: string;
          params?: Record<string, unknown>;
        };
        let result: Record<string, unknown> = {};
        if (method === 'get_info') {
          result = { alias: 'Alby Hub' };
        } else if (method === 'get_balance') {
          result = { balance: balanceMsats };
        } else if (method === 'list_transactions') {
          result = { transactions };
        } else if (method === 'make_invoice') {
          result = { invoice: generatedInvoice, payment_hash: 'hash-50', expires_at: Math.floor(Date.now() / 1_000) + 600 };
        } else if (method === 'pay_invoice') {
          expect(params?.invoice).toBe(invoice21Sats);
          balanceMsats -= 22_000; // 21 sat + 1 sat fee
          transactions.unshift({
            type: 'outgoing',
            amount: 21_000,
            payment_hash: 'paid-21',
            created_at: Math.floor(Date.now() / 1_000),
            settled_at: Math.floor(Date.now() / 1_000),
          });
          result = { preimage: 'preimage-21', fees_paid: 1_000 };
        }
        const resEvent = finalizeEvent({
          kind: 23_195,
          created_at: Math.floor(Date.now() / 1_000),
          tags: [['p', reqEvent.pubkey], ['e', reqEvent.id]],
          content: nip44.encrypt(JSON.stringify({ result_type: method, result }), convKey),
        }, walletSk);
        setTimeout(() => {
          for (const fn of activeSubscribers) fn(resEvent);
        }, 10);
      }
    });
  });

  try {
    const nwcUri = `nostr+walletconnect://${walletPubkey}?relay=${encodeURIComponent(relay.url)}&secret=${clientSecretHex}&lud16=alice%40alby.example`;

    await page.goto('/');
    await page.getByTestId('wallet-selector').click();
    await page.getByTestId('wallet-menu-add').click();
    await page.getByTestId('add-wallet-tab-nwc').click();
    await page.getByTestId('nwc-wallet-uri').fill(nwcUri);
    await page.getByTestId('nwc-wallet-submit').click();

    const balance = page.getByTestId('wallet-balance');
    const displayedSats = async () => (await balance.innerText()).replace(/[^0-9-]/g, '');
    await expect.poll(displayedSats, { timeout: 15_000 }).toBe('500');
    await expect(page.getByTestId('wallet-nwc-badge')).toBeVisible();
    await expect(page.getByTestId('wallet-tab-mints')).toHaveCount(0);
    await expect(page.getByTestId('wallet-history-list')).toContainText('500');

    // Receive opens directly in Lightning mode (no Cashu tab) and creates an NWC invoice
    await page.getByTestId('wallet-receive').click();
    await expect(page.getByTestId('receive-ecash-tab')).toHaveCount(0);
    await page.getByTestId('receive-lightning-amount').fill('50');
    await page.getByTestId('receive-lightning-submit').click();
    await expect(page.getByTestId('receive-lightning-invoice')).toHaveValue(generatedInvoice, { timeout: 10_000 });
    await page.getByRole('button', { name: 'Close' }).click();

    // Send opens directly in Lightning mode and pays a 21-sat BOLT-11 invoice via NWC
    await page.getByTestId('wallet-send').click();
    await expect(page.getByTestId('send-ecash-tab')).toHaveCount(0);
    await page.getByTestId('send-lightning-input').fill(invoice21Sats);
    await page.getByTestId('send-lightning-pay').click();
    await expect.poll(displayedSats, { timeout: 15_000 }).toBe('478');

    // /embed shows the NWC balance and hides connect/disconnect/backup controls
    const selectedWalletId = (await page.getByTestId('wallet-selector').getAttribute('data-wallet-id')) ?? '';
    expect(selectedWalletId).toBeTruthy();
    await page.goto(`/embed.html?wallet=${encodeURIComponent(selectedWalletId)}`);
    await expect.poll(displayedSats, { timeout: 15_000 }).toBe('478');
    await expect(page.getByTestId('wallet-nwc-badge')).toBeVisible();
    await expect(page.getByTestId('connect-nwc-section')).toHaveCount(0);
    await expect(page.getByTestId('nwc-disconnect')).toHaveCount(0);

    // Back on top-level, #backup opens Settings modal where disconnecting an NWC wallet succeeds even with non-zero balance
    await page.goto(`/?wallet=${encodeURIComponent(selectedWalletId)}#backup`);
    await expect(page.getByTestId('nwc-connected-section')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('nwc-disconnect').click();
    await expect(page.getByTestId('wallet-selector')).toHaveAttribute('data-wallet-id', 'default', { timeout: 10_000 });
  } finally {
    await relay.close();
  }
});

test('Cashu Lightning receive/send, ecash send/reclaim, and visible modal errors for disabled or failing mints', async ({ page }) => {
  const healthyMintUrl = 'http://cashu-healthy-fixture.localhost';
  const closingMintUrl = 'http://cashu-coinos-closing.localhost';
  const errorMintUrl = 'http://cashu-error-fixture.localhost';
  const invoice1Sat = makeValidBolt11('lnbc10n');
  const invoice2Sat = makeValidBolt11('lnbc20n');
  const coinosMotd = 'This mint is closing. Deposits and Lightning withdrawals are off. Cash out before 2027-01-08.';
  const headers = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
  };

  let mintQuoteSeq = 0;
  let currentMintQuoteId = 'mint-q-1';
  let mintQuoteState: 'UNPAID' | 'PAID' | 'ISSUED' = 'UNPAID';
  let meltQuoteState: 'UNPAID' | 'PAID' = 'UNPAID';
  const expiry = Math.floor(Date.now() / 1000) + 3600;

  await page.context().route(`${healthyMintUrl}/**`, async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    if (pathname === '/v1/info') {
      await route.fulfill({
        json: {
          name: 'Healthy Fixture Mint',
          pubkey: mintKey,
          nuts: {
            '4': { methods: [{ method: 'bolt11', unit: 'sat', min_amount: 1, max_amount: 100000 }], disabled: false },
            '5': { methods: [{ method: 'bolt11', unit: 'sat', min_amount: 1, max_amount: 100000 }], disabled: false },
            '7': { supported: true },
          },
        },
        headers,
      });
      return;
    }
    if (pathname === '/v1/keysets') {
      await route.fulfill({ json: { keysets: [keyset] }, headers });
      return;
    }
    if (pathname === '/v1/keys' || pathname === `/v1/keys/${keysetId}`) {
      await route.fulfill({ json: { keysets: [{ ...keyset, keys: { 1: mintKey } }] }, headers });
      return;
    }
    if (pathname === '/v1/mint/quote/bolt11' && req.method() === 'POST') {
      currentMintQuoteId = `mint-q-${++mintQuoteSeq}`;
      mintQuoteState = 'UNPAID';
      await route.fulfill({
        json: {
          quote: currentMintQuoteId,
          request: invoice1Sat,
          amount: 1,
          unit: 'sat',
          state: mintQuoteState,
          expiry,
        },
        headers,
      });
      return;
    }
    if (pathname === `/v1/mint/quote/bolt11/${currentMintQuoteId}` && req.method() === 'GET') {
      await route.fulfill({
        json: {
          quote: currentMintQuoteId,
          request: invoice1Sat,
          amount: 1,
          unit: 'sat',
          state: mintQuoteState,
          expiry,
        },
        headers,
      });
      return;
    }
    if (pathname === '/v1/mint/bolt11' && req.method() === 'POST') {
      const { outputs } = req.postDataJSON() as { outputs: Array<{ id: string; amount: number; B_: string }> };
      mintQuoteState = 'ISSUED';
      await route.fulfill({
        json: {
          signatures: outputs.map((out) => ({ id: out.id, amount: out.amount, C_: out.B_ })),
        },
        headers,
      });
      return;
    }
    if (pathname === '/v1/swap' && req.method() === 'POST') {
      const { outputs } = req.postDataJSON() as { outputs: Array<{ id: string; amount: number; B_: string }> };
      await route.fulfill({
        json: {
          signatures: outputs.map((out) => ({ id: out.id, amount: out.amount, C_: out.B_ })),
        },
        headers,
      });
      return;
    }
    if (pathname === '/v1/checkstate' && req.method() === 'POST') {
      const { Ys } = req.postDataJSON() as { Ys: string[] };
      await route.fulfill({
        json: {
          states: Ys.map((Y) => ({ Y, state: 'UNSPENT', witness: null })),
        },
        headers,
      });
      return;
    }
    if (pathname === '/v1/melt/quote/bolt11' && req.method() === 'POST') {
      meltQuoteState = 'UNPAID';
      await route.fulfill({
        json: {
          quote: 'melt-q-1',
          request: invoice1Sat,
          amount: 1,
          fee_reserve: 0,
          unit: 'sat',
          state: meltQuoteState,
          expiry,
          payment_preimage: null,
        },
        headers,
      });
      return;
    }
    if (pathname === '/v1/melt/quote/bolt11/melt-q-1' && req.method() === 'GET') {
      await route.fulfill({
        json: {
          quote: 'melt-q-1',
          request: invoice1Sat,
          amount: 1,
          fee_reserve: 0,
          unit: 'sat',
          state: meltQuoteState,
          expiry,
          payment_preimage: meltQuoteState === 'PAID' ? 'preimage-melt-1' : null,
        },
        headers,
      });
      return;
    }
    if (pathname === '/v1/melt/bolt11' && req.method() === 'POST') {
      meltQuoteState = 'PAID';
      await route.fulfill({
        json: {
          quote: 'melt-q-1',
          request: invoice1Sat,
          amount: 1,
          fee_reserve: 0,
          unit: 'sat',
          state: 'PAID',
          expiry,
          payment_preimage: 'preimage-melt-1',
          change: [],
        },
        headers,
      });
      return;
    }
    await route.fulfill({ status: 404, json: { detail: `Unexpected route ${pathname}` }, headers });
  });

  await page.context().route(`${closingMintUrl}/**`, async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    if (pathname === '/v1/info') {
      await route.fulfill({
        json: {
          name: 'Coinos Closing',
          pubkey: mintKey,
          motd: coinosMotd,
          nuts: {
            '4': { methods: [], disabled: true },
            '5': { methods: [], disabled: true },
          },
        },
        headers,
      });
      return;
    }
    if (pathname === '/v1/keysets') {
      await route.fulfill({ json: { keysets: [keyset] }, headers });
      return;
    }
    if (pathname === '/v1/keys' || pathname === `/v1/keys/${keysetId}`) {
      await route.fulfill({ json: { keysets: [{ ...keyset, keys: { 1: mintKey } }] }, headers });
      return;
    }
    if (pathname === '/v1/mint/quote/bolt11' && req.method() === 'POST') {
      await route.fulfill({ status: 400, json: { detail: coinosMotd, code: 20000 }, headers });
      return;
    }
    await route.fulfill({ status: 404, json: { detail: 'Unexpected route' }, headers });
  });

  await page.context().route(`${errorMintUrl}/**`, async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    if (pathname === '/v1/info') {
      await route.fulfill({
        json: {
          name: 'Error Mint',
          pubkey: mintKey,
          nuts: {
            '4': { methods: [{ method: 'bolt11', unit: 'sat', min_amount: 1, max_amount: 100000 }], disabled: false },
          },
        },
        headers,
      });
      return;
    }
    if (pathname === '/v1/keysets') {
      await route.fulfill({ json: { keysets: [keyset] }, headers });
      return;
    }
    if (pathname === '/v1/keys' || pathname === `/v1/keys/${keysetId}`) {
      await route.fulfill({ json: { keysets: [{ ...keyset, keys: { 1: mintKey } }] }, headers });
      return;
    }
    if (pathname === '/v1/mint/quote/bolt11' && req.method() === 'POST') {
      await route.fulfill({ status: 400, json: { detail: 'Mint deposits temporarily paused', code: 20000 }, headers });
      return;
    }
    await route.fulfill({ status: 404, json: { detail: 'Unexpected route' }, headers });
  });

  // Prevent discovery relay noise during this test
  await page.addInitScript(() => {
    (window as Window & { __IRIS_WALLET_RELAYS__?: string[] }).__IRIS_WALLET_RELAYS__ = [];
  });

  await page.goto('/');
  const balance = page.getByTestId('wallet-balance');
  const displayedSats = async () => (await balance.innerText()).replace(/[^0-9-]/g, '');
  await expect.poll(displayedSats).toBe('0');

  // 1. Add healthy mint, Coinos closing mint, and runtime-error mint
  await page.getByTestId('wallet-tab-mints').click();
  for (const url of [closingMintUrl, healthyMintUrl, errorMintUrl]) {
    await page.getByTestId('mint-url-input').fill(url);
    await page.getByTestId('mint-add-submit').click();
    await expect(page.locator(`[data-testid="wallet-mint-row"][data-mint-url="${url}"]`)).toBeVisible({ timeout: 15_000 });
  }

  // Closing mint shows Deposits off badge & MOTD in Mints tab, and buttons align right across rows
  const closingRow = page.locator(`[data-testid="wallet-mint-row"][data-mint-url="${closingMintUrl}"]`);
  const healthyRow = page.locator(`[data-testid="wallet-mint-row"][data-mint-url="${healthyMintUrl}"]`);
  await expect(closingRow.getByTestId('wallet-mint-disabled')).toBeVisible();
  await expect(closingRow.getByTestId('wallet-mint-motd')).toContainText('This mint is closing');
  await expect(healthyRow.getByTestId('wallet-mint-active')).toBeVisible();
  await expect(page.getByTestId('active-mint-badge')).toContainText('Healthy Fixture Mint');

  const closingRight = await closingRow.getByTestId('mint-remove-btn').boundingBox();
  const healthyRight = await healthyRow.getByTestId('mint-remove-btn').boundingBox();
  expect(closingRight && healthyRight).toBeTruthy();
  expect(Math.abs((closingRight!.x + closingRight!.width) - (healthyRight!.x + healthyRight!.width))).toBeLessThanOrEqual(2);

  // Active mint selection persists across switching active mints and pre-selects in Receive -> Lightning
  const errorRow = page.locator(`[data-testid="wallet-mint-row"][data-mint-url="${errorMintUrl}"]`);
  await errorRow.getByTestId('mint-select-active').click();
  await expect(errorRow.getByTestId('wallet-mint-active')).toBeVisible();
  await expect(page.getByTestId('active-mint-badge')).toContainText('Error Mint');
  await healthyRow.getByTestId('mint-select-active').click();
  await expect(healthyRow.getByTestId('wallet-mint-active')).toBeVisible();

  // 2. Receive -> Lightning defaults to the active healthy mint (skipping the closing mint added first)
  await page.getByTestId('wallet-receive').click();
  const receiveModal = page.getByTestId('receive-modal');
  await receiveModal.getByTestId('receive-lightning-tab').click();
  await expect(receiveModal.getByTestId('receive-lightning-mint')).toHaveValue(healthyMintUrl);

  // 3. Switch to Coinos closing mint -> upfront warning + clicking Create invoice shows error INSIDE modal
  await receiveModal.getByTestId('receive-lightning-mint').selectOption(closingMintUrl);
  await expect(receiveModal.getByTestId('receive-mint-disabled-warning')).toBeVisible();
  await expect(receiveModal.getByTestId('receive-mint-disabled-warning')).toContainText('This mint is closing');
  await receiveModal.getByTestId('receive-lightning-amount').fill('1');
  await receiveModal.getByTestId('receive-lightning-submit').click();
  await expect(receiveModal.getByTestId('receive-error')).toBeVisible({ timeout: 10_000 });
  await expect(receiveModal.getByTestId('receive-error')).toContainText('Lightning deposits are disabled');
  await expect(receiveModal.getByTestId('receive-error')).toContainText('This mint is closing');

  // 4. Switch to runtime-error mint -> HTTP 400 detail error renders INSIDE modal
  await receiveModal.getByTestId('receive-lightning-mint').selectOption(errorMintUrl);
  await receiveModal.getByTestId('receive-lightning-submit').click();
  await expect(receiveModal.getByTestId('receive-error')).toBeVisible({ timeout: 10_000 });
  await expect(receiveModal.getByTestId('receive-error')).toContainText('Mint deposits temporarily paused');

  // 5. Switch to healthy mint -> creates BOLT-11 invoice, pending status displays INSIDE modal, then settles to 1 sat
  await receiveModal.getByTestId('receive-lightning-mint').selectOption(healthyMintUrl);
  await receiveModal.getByTestId('receive-lightning-amount').fill('1');
  await receiveModal.getByTestId('receive-lightning-submit').click();
  await expect(receiveModal.getByTestId('receive-lightning-invoice')).toHaveValue(invoice1Sat, { timeout: 10_000 });
  await receiveModal.getByTestId('receive-lightning-check').click();
  await expect(receiveModal.getByTestId('receive-status')).toContainText('Invoice status: pending.');

  mintQuoteState = 'PAID';
  await receiveModal.getByTestId('receive-lightning-check').click();
  await expect(receiveModal).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(displayedSats).toBe('1');

  // 6. Send Cashu ecash: insufficient balance error renders INSIDE send modal, then valid 1-sat token sends and reclaims
  await page.getByTestId('wallet-send').click();
  const sendModal = page.getByTestId('send-modal');
  await sendModal.getByTestId('send-ecash-amount').fill('5');
  await sendModal.getByTestId('send-ecash-submit').click();
  await expect(sendModal.getByTestId('send-error')).toBeVisible({ timeout: 10_000 });

  await sendModal.getByTestId('send-ecash-amount').fill('1');
  await sendModal.getByTestId('send-ecash-submit').click();
  await expect(sendModal.getByTestId('send-ecash-token')).toHaveValue(/^cashu[AB]/, { timeout: 10_000 });
  await sendModal.getByRole('button', { name: 'Done' }).click();
  await expect.poll(displayedSats).toBe('0');

  await page.getByTestId('wallet-tab-activity').click();
  await page.getByRole('button', { name: 'Take back' }).first().click();
  await expect.poll(displayedSats, { timeout: 10_000 }).toBe('1');

  // 7. Send Lightning (melt): insufficient balance error renders INSIDE modal, then 1-sat invoice quotes & pays
  await page.getByTestId('wallet-send').click();
  await sendModal.getByTestId('send-lightning-tab').click();
  await sendModal.getByTestId('send-lightning-input').fill(invoice2Sat);
  await expect(sendModal.getByTestId('send-error')).toBeVisible({ timeout: 10_000 });
  await expect(sendModal.getByTestId('send-error')).toContainText(/balance is too low/i);

  await sendModal.getByTestId('send-lightning-other').click();
  await sendModal.getByTestId('send-lightning-input').fill(invoice1Sat);
  await expect(sendModal.getByTestId('send-lightning-quote')).toBeVisible({ timeout: 10_000 });
  await sendModal.getByTestId('send-lightning-pay').click();
  await expect(sendModal).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(displayedSats).toBe('0');

  // 8. Removing mints: 0-sat mints remove in one click; funded mint prompts to untrust or discard
  await page.getByTestId('wallet-tab-mints').click();
  await closingRow.getByTestId('mint-remove-btn').click();
  await expect(closingRow).toHaveCount(0, { timeout: 10_000 });
  await errorRow.getByTestId('mint-remove-btn').click();
  await expect(errorRow).toHaveCount(0, { timeout: 10_000 });

  // Re-fund healthy mint with 1 sat, then verify Remove offers Untrust (keeps 1 sat) and Remove & discard (clears balance)
  await page.getByTestId('wallet-receive').click();
  await receiveModal.getByTestId('receive-lightning-tab').click();
  await receiveModal.getByTestId('receive-lightning-amount').fill('1');
  await receiveModal.getByTestId('receive-lightning-submit').click();
  await expect(receiveModal.getByTestId('receive-lightning-invoice')).toHaveValue(invoice1Sat, { timeout: 10_000 });
  mintQuoteState = 'PAID';
  await receiveModal.getByTestId('receive-lightning-check').click();
  await expect(receiveModal).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(displayedSats).toBe('1');

  await healthyRow.getByTestId('mint-remove-btn').click();
  const removeModal = page.getByTestId('remove-mint-modal');
  await expect(removeModal).toBeVisible();
  await removeModal.getByTestId('remove-mint-untrust').click();
  await expect(removeModal).toHaveCount(0, { timeout: 10_000 });
  await expect(healthyRow.getByTestId('wallet-mint-untrusted')).toBeVisible();
  await expect.poll(displayedSats).toBe('1');

  await healthyRow.getByTestId('mint-remove-btn').click();
  await expect(removeModal).toBeVisible();
  await removeModal.getByTestId('remove-mint-discard').click();
  await expect(removeModal).toHaveCount(0, { timeout: 10_000 });
  await expect(healthyRow).toHaveCount(0, { timeout: 10_000 });
  await expect.poll(displayedSats).toBe('0');
});
