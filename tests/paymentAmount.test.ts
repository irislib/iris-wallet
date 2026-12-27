import { describe, expect, it, vi } from 'vitest';
import { openNwcClient } from '../src/workers/nwcClient';
import { handleNwcWalletCommand } from '../src/workers/nwcWalletRuntime';
import type { NwcWalletRecord } from '../src/workers/walletRegistryStore';

vi.mock(import('../src/workers/nwcClient'), async (importOriginal) => ({
  ...await importOriginal(),
  openNwcClient: vi.fn(() => { throw new Error('Unexpected connection'); }),
}));

// Synthetic 21 sat invoice from makeValidBolt11('lnbc210n') in the browser fixtures.
const invoice = 'lnbc210n1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqrrzw23';
const wallet: NwcWalletRecord = {
  id: 'offline', name: 'Test', kind: 'custom', backend: 'nwc',
  nwcUri: '', nwcRelayHost: '', nwcMethods: ['pay_invoice'], createdAt: 0, updatedAt: 0,
};

describe('Lightning payment amounts', () => {
  it('prepares an exact whole-sat match', async () => {
    const { result } = await handleNwcWalletCommand(wallet, {
      type: 'wallet:preparePayment', requestId: 'match', intentId: 'match', invoice, expectedBits: 21,
    });
    expect(result).toMatchObject({ status: 'prepared', amountBits: 21 });
  });

  it.each([20, 21.5, 22])('rejects a request for %s sats before quoting or paying', async (expectedBits) => {
    const request = { requestId: 'mismatch', intentId: 'mismatch', invoice, expectedBits };
    await expect(handleNwcWalletCommand(wallet, {
      ...request, type: 'wallet:preparePayment',
    })).rejects.toThrow(/amount/i);
    await expect(handleNwcWalletCommand(wallet, {
      ...request, type: 'wallet:payInvoice', maxFeeBits: 0,
    })).rejects.toThrow(/amount/i);
    expect(openNwcClient).not.toHaveBeenCalled();
  });
});
