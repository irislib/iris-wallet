import { expect, test, type Page, type Route } from '@playwright/test';

const mintUrl = process.env.IRIS_MINT_INTEGRATION_URL ?? '';

test.skip(!mintUrl, 'Run through pnpm run test:mint-integration with a local Cashu mint.');
test.setTimeout(90_000);

async function displayedSats(page: Page): Promise<number> {
  const raw = await page.getByTestId('wallet-balance').innerText();
  return Number.parseInt(raw.replace(/[^0-9-]/g, ''), 10);
}

async function waitForReceiveModalToSettle(page: Page): Promise<void> {
  const modal = page.getByTestId('receive-modal');
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if ((await modal.count()) === 0) return;
    const checkBtn = modal.getByTestId('receive-lightning-check');
    if (await checkBtn.isVisible().catch(() => false) && await checkBtn.isEnabled().catch(() => false)) {
      await checkBtn.click();
    }
    await page.waitForTimeout(400);
  }
  throw new Error('Timed out waiting for local mint Lightning invoice to settle.');
}

test('full Cashu UI flow against real local cdk-mintd + fakewallet Lightning backend', async ({ browser }) => {
  const aliceCtx = await browser.newContext();
  const bobCtx = await browser.newContext();
  try {
    const alice = await aliceCtx.newPage();
    const bob = await bobCtx.newPage();
    for (const page of [alice, bob]) {
      await page.addInitScript(() => {
        (window as Window & { __IRIS_WALLET_RELAYS__?: string[] }).__IRIS_WALLET_RELAYS__ = [];
      });
    }

    // 1. Alice adds the real local Cashu mint and receives 100 sats via a real BOLT-11 invoice
    await alice.goto('/');
    await expect.poll(() => displayedSats(alice)).toBe(0);
    await alice.getByTestId('wallet-tab-mints').click();
    await alice.getByTestId('mint-url-input').fill(mintUrl);
    await alice.getByTestId('mint-add-submit').click();
    await expect(alice.locator(`[data-testid="wallet-mint-row"][data-mint-url="${mintUrl}"]`)).toBeVisible({ timeout: 20_000 });

    await alice.getByTestId('wallet-receive').click();
    const aliceReceive = alice.getByTestId('receive-modal');
    await aliceReceive.getByTestId('receive-lightning-tab').click();
    await aliceReceive.getByTestId('receive-lightning-amount').fill('100');
    await aliceReceive.getByTestId('receive-lightning-submit').click();
    await expect(aliceReceive.getByTestId('receive-lightning-invoice')).toHaveValue(/^ln(?:bc|tb|bcrt)/i, { timeout: 15_000 });
    await waitForReceiveModalToSettle(alice);
    await expect.poll(() => displayedSats(alice), { timeout: 15_000 }).toBe(100);

    // Reload persistence against real IndexedDB proofs
    await alice.reload();
    await expect.poll(() => displayedSats(alice), { timeout: 15_000 }).toBe(100);

    // 2. Alice sends a 21-sat Cashu ecash token and Bob redeems it
    await alice.getByTestId('wallet-send').click();
    const aliceSend = alice.getByTestId('send-modal');
    await aliceSend.getByTestId('send-ecash-amount').fill('21');
    await aliceSend.getByTestId('send-ecash-submit').click();
    const tokenInput = aliceSend.getByTestId('send-ecash-token');
    await expect(tokenInput).toHaveValue(/^cashu[AB]/, { timeout: 15_000 });
    const ecashToken = await tokenInput.inputValue();
    await aliceSend.getByRole('button', { name: 'Done' }).click();

    await bob.goto('/');
    await expect.poll(() => displayedSats(bob)).toBe(0);
    await bob.getByTestId('wallet-receive').click();
    const bobReceive = bob.getByTestId('receive-modal');
    await bobReceive.getByTestId('receive-ecash-input').fill(ecashToken);
    await bobReceive.getByTestId('receive-ecash-submit').click();
    await expect(bobReceive).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => displayedSats(bob), { timeout: 15_000 }).toBeGreaterThan(0);

    // 2b. Answers to Bob get lost. His money comes in all the same, once.
    let lostToken = '', afterLost = 0;
    for (const alsoAfterwards of [false, true]) {
      await alice.getByTestId('wallet-send').click();
      await aliceSend.getByTestId('send-ecash-amount').fill('13');
      await aliceSend.getByTestId('send-ecash-submit').click();
      await expect(tokenInput).toHaveValue(/^cashu[AB]/, { timeout: 15_000 });
      lostToken = await tokenInput.inputValue();
      await aliceSend.getByRole('button', { name: 'Done' }).click();
      const beforeLost = await displayedSats(bob);
      let cut = 0;
      const lose = async (route: Route) => {
        cut += 1;
        await route.fetch();
        await route.abort();
      };
      await bobCtx.route('**/v1/swap', lose);
      if (alsoAfterwards) await bobCtx.route('**/v1/checkstate', lose);
      await bob.getByTestId('wallet-receive').click();
      // A code from a mint that Bob knows goes on alone.
      await bobReceive.getByTestId('receive-ecash-input').fill(lostToken);
      if (alsoAfterwards) {
        await expect(bobReceive.getByTestId('receive-error')).toBeVisible({ timeout: 15_000 });
        expect(await displayedSats(bob)).toBe(beforeLost);
      } else {
        await expect(bobReceive).toHaveCount(0, { timeout: 15_000 });
      }
      expect(cut).toBeGreaterThan(0);
      await bobCtx.unroute('**/v1/swap');
      await bobCtx.unroute('**/v1/checkstate');
      if (alsoAfterwards) {
        await bobReceive.getByTestId('receive-ecash-submit').click();
        await expect(bobReceive).toHaveCount(0, { timeout: 15_000 });
      }
      await expect.poll(() => displayedSats(bob), { timeout: 15_000 }).toBeGreaterThan(beforeLost);
      afterLost = await displayedSats(bob);
    }
    await bob.getByTestId('wallet-receive').click();
    await bobReceive.getByTestId('receive-ecash-input').fill(lostToken);
    await expect(bobReceive.getByTestId('receive-error')).toHaveText('You already have the money from this code.', { timeout: 15_000 });
    await expect(bobReceive.getByTestId('receive-ecash-submit')).toHaveCount(0);
    expect(await displayedSats(bob)).toBe(afterLost);
    await bob.reload();
    await expect.poll(() => displayedSats(bob), { timeout: 15_000 }).toBe(afterLost);

    // 3. Bob creates a 10-sat BOLT-11 invoice and Alice pays it through Send -> Lightning (melt)
    await bob.getByTestId('wallet-receive').click();
    await bobReceive.getByTestId('receive-lightning-tab').click();
    await bobReceive.getByTestId('receive-lightning-amount').fill('10');
    await bobReceive.getByTestId('receive-lightning-submit').click();
    const bobInvoiceField = bobReceive.getByTestId('receive-lightning-invoice');
    await expect(bobInvoiceField).toHaveValue(/^ln(?:bc|tb|bcrt)/i, { timeout: 15_000 });
    const bobInvoice = await bobInvoiceField.inputValue();

    const aliceBeforeMelt = await displayedSats(alice);
    await alice.getByTestId('wallet-send').click();
    await aliceSend.getByTestId('send-lightning-tab').click();
    await aliceSend.getByTestId('send-lightning-input').fill(bobInvoice);
    await expect(aliceSend.getByTestId('send-lightning-quote')).toBeVisible({ timeout: 15_000 });
    await aliceSend.getByTestId('send-lightning-pay').click();
    await expect(aliceSend).toHaveCount(0, { timeout: 20_000 });
    await expect.poll(() => displayedSats(alice), { timeout: 15_000 }).toBeLessThanOrEqual(aliceBeforeMelt - 10);

    // 4. Bob settles the paid Lightning invoice and receives +10 sats
    await waitForReceiveModalToSettle(bob);
    await expect.poll(() => displayedSats(bob), { timeout: 15_000 }).toBe(afterLost + 10);
  } finally {
    await Promise.all([aliceCtx.close(), bobCtx.close()]);
  }
});
