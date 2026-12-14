import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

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
