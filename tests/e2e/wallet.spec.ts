import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const provenance = JSON.parse(
  readFileSync(new URL('../../src/assets/socialGraphSnapshot.provenance.json', import.meta.url), 'utf8'),
) as { root: string };

const mintUrl = 'http://cashu-release-fixture.localhost';
// Generator G (private scalar 1): C_ = 1 * B_ = B_, unblinds to C = Y -> valid 1-sat proof with no network.
const mintKey = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const keysetId = '00' + createHash('sha256').update(Buffer.from(mintKey, 'hex')).digest('hex').slice(0, 14);
const keyset = { id: keysetId, unit: 'sat', active: true, input_fee_ppk: 0 };
const proof = { amount: 1, id: keysetId, secret: 'Iris wallet e2e fixture proof', C: mintKey };
const token = 'cashuA' + Buffer.from(JSON.stringify({ token: [{ mint: mintUrl, proofs: [proof] }], unit: 'sat' })).toString('base64url');

test('receives ecash token, persists across reload, reveals backup phrase, and switches wallets', async ({ page }) => {
  const headers = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
  };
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
  await page.getByTestId('receive-ecash-input').fill(token);
  await page.getByTestId('receive-ecash-submit').click();
  await expect.poll(displayedSats).toBe('1');

  // Reload and confirm IndexedDB persistence.
  await page.reload();
  await expect.poll(displayedSats).toBe('1');
  await expect(balance).toHaveAttribute('data-unit', 'sat');

  // Open Backup & Wallets tab, reveal 12-word phrase, create a Routing Pocket wallet.
  await page.getByTestId('wallet-tab-backup').click();
  await page.getByTestId('backup-reveal').click();
  const mnemonic = await page.getByTestId('backup-mnemonic').inputValue();
  expect(mnemonic.trim().split(/\s+/)).toHaveLength(12);
  const seedHex = await page.getByTestId('backup-seed-hex').inputValue();
  expect(seedHex).toMatch(/^[0-9a-f]{128}$/);

  await page.getByTestId('create-wallet-name').fill('Routing Pocket');
  await page.getByTestId('create-wallet-kind').selectOption('routing');
  await page.getByTestId('create-wallet-submit').click();
  await expect.poll(displayedSats).toBe('0');

  // Switch back to Main Wallet and confirm 1 sat is still there.
  await page.getByTestId('wallet-selector').selectOption('default');
  await expect.poll(displayedSats).toBe('1');

  // Verify /embed shows balance + Receive/Send + Back up link, and NEVER exposes seed reveal UI.
  await page.goto('/embed.html?theme=dark#backup');
  await expect.poll(displayedSats).toBe('1');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByTestId('wallet-tab-backup')).toHaveCount(0);
  await expect(page.getByTestId('backup-reveal')).toHaveCount(0);
  await expect(page.getByTestId('embed-manage-link')).toHaveAttribute('href', /#backup$/);
});

test('discovers Web-of-Trust mints, discards unconnected spam, expands reviews, and adds a mint', async ({ page }) => {
  const trustedMintUrl = 'https://trusted-wot.mint.example';
  const spamMintUrl = 'https://unconnected-spam.mint.example';
  const relayUrl = 'wss://mock-relay.example';
  const connectedPubkey = provenance.root;
  const unconnectedPubkey = 'f'.repeat(64);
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
      await route.fulfill({ json: { name: 'Trusted WoT Mint', pubkey: mintKey, nuts: {} }, headers });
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

  await page.routeWebSocket(relayUrl, (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw)) as unknown[];
      if (msg[0] !== 'REQ') return;
      const subId = String(msg[1]);
      const filter = (msg[2] ?? {}) as { kinds?: number[] };
      const kinds = filter.kinds ?? [];
      if (kinds.includes(38000)) {
        ws.send(JSON.stringify(['EVENT', subId, {
          id: '1'.repeat(64),
          pubkey: connectedPubkey,
          created_at: 1730000000,
          kind: 38000,
          tags: [['k', '38172'], ['u', trustedMintUrl, 'cashu']],
          content: '[5/5] Instant melts and great uptime',
        }]));
        ws.send(JSON.stringify(['EVENT', subId, {
          id: '2'.repeat(64),
          pubkey: unconnectedPubkey,
          created_at: 1730000001,
          kind: 38000,
          tags: [['k', '38172'], ['u', spamMintUrl, 'cashu']],
          content: '[5/5] Totally legit spam mint',
        }]));
      }
      if (kinds.includes(0)) {
        ws.send(JSON.stringify(['EVENT', subId, {
          id: '3'.repeat(64),
          pubkey: connectedPubkey,
          created_at: 1730000000,
          kind: 0,
          tags: [],
          content: JSON.stringify({ display_name: 'Graph Root' }),
        }]));
      }
      ws.send(JSON.stringify(['EOSE', subId]));
    });
  });

  await page.goto('/');
  await page.getByTestId('wallet-tab-mints').click();

  const items = page.getByTestId('discover-mint-item');
  await expect(items).toHaveCount(1, { timeout: 15_000 });
  await expect(items.first()).toContainText('Trusted WoT Mint');
  await expect(items.first()).toContainText('5.0');
  await expect(page.getByTestId('discover-mints-list')).not.toContainText('unconnected-spam.mint.example');

  // Expand connected review
  await items.first().getByTestId('discover-mint-reviews-toggle').click();
  await expect(page.getByTestId('discover-mint-reviews-list')).toContainText('Graph Root');
  await expect(page.getByTestId('discover-mint-reviews-list')).toContainText('Instant melts and great uptime');

  // Add discovered mint in one click
  await items.first().getByTestId('discover-mint-add').click();
  await expect(items.first().getByTestId('discover-mint-added')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('wallet-mints-list')).toContainText('Trusted WoT Mint');
});
