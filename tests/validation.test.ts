import { describe, expect, it } from 'vitest';
import { getMintCapabilitySummary } from '../src/lib/mintCapabilities';
import { reclaimSendOperation } from '../src/workers/walletOperationRecovery';
import { createPacedRestoreFetch } from '../src/workers/walletRestorePacing';
import {
  assertAutomaticPaymentFee,
  assertSatTokenUnit,
  formatWalletMintError,
  normalizeWalletMintUrl,
  projectWalletOperationFeeBits,
  requireTrustedWalletMint,
  sanitizeWalletErrorMessage,
} from '../src/workers/walletValidation';
import { bytesToHex, parseWalletSecretInput } from '../src/workers/walletRegistryStore';

describe('walletValidation', () => {
  it('normalizes HTTPS and loopback mint URLs and rejects insecure hosts or credentials', () => {
    expect(normalizeWalletMintUrl('https://mint.example.com/')).toBe('https://mint.example.com');
    expect(normalizeWalletMintUrl('http://127.0.0.1:3338/?x=1#y')).toBe('http://127.0.0.1:3338');
    expect(normalizeWalletMintUrl('http://cashu-release-fixture.localhost/')).toBe('http://cashu-release-fixture.localhost');
    expect(() => normalizeWalletMintUrl('http://mint.example.com')).toThrow(/HTTPS/i);
    expect(() => normalizeWalletMintUrl('https://user:pass@mint.example.com')).toThrow(/credentials/i);
  });

  it('enforces sat unit, trusted mints, and automatic fee limits', async () => {
    expect(() => assertSatTokenUnit('sat')).not.toThrow();
    expect(() => assertSatTokenUnit('usd')).toThrow(/sat/i);
    await expect(requireTrustedWalletMint({ isTrustedMint: async () => false }, 'https://mint.example')).rejects.toThrow(/trusted/i);
    expect(() => assertAutomaticPaymentFee(2, 3)).not.toThrow();
    expect(() => assertAutomaticPaymentFee(5, 3)).toThrow(/exceeds/i);
    expect(projectWalletOperationFeeBits({ effective: 2, swap: 1 })).toBe(3);
  });

  it('recovers an interrupted executing send before reclaiming', async () => {
    let state = 'executing';
    const calls: string[] = [];
    await reclaimSendOperation({
      recovery: {
        run: async () => {
          calls.push('recover');
          state = 'pending';
        },
      },
      get: async () => {
        calls.push(`get:${state}`);
        return { state };
      },
      cancel: async () => { calls.push('cancel'); },
      reclaim: async () => { calls.push('reclaim'); },
    }, 'send-1');
    expect(calls).toEqual(['get:executing', 'recover', 'get:pending', 'reclaim']);
  });

  it('inspects Cashu /v1/info NUT-04/NUT-05 availability and MOTD', () => {
    const coinosInfo = {
      name: 'Coinos',
      motd: 'This mint is closing. Deposits and Lightning withdrawals are off.',
      nuts: {
        '4': { methods: [], disabled: true },
        '5': { methods: [], disabled: true },
      },
    };
    expect(getMintCapabilitySummary(coinosInfo)).toEqual({
      depositsDisabled: true,
      withdrawalsDisabled: true,
      motd: 'This mint is closing. Deposits and Lightning withdrawals are off.',
    });

    const healthyInfo = {
      name: 'Healthy Mint',
      nuts: {
        '4': { methods: [{ method: 'bolt11', unit: 'sat' }], disabled: false },
        '5': { methods: [{ method: 'bolt11', unit: 'sat' }], disabled: false },
      },
    };
    expect(getMintCapabilitySummary(healthyInfo)).toEqual({
      depositsDisabled: false,
      withdrawalsDisabled: false,
    });

    // Empty nuts object leaves flags false so minimal fixtures aren't misclassified.
    expect(getMintCapabilitySummary({ nuts: {} })).toEqual({
      depositsDisabled: false,
      withdrawalsDisabled: false,
    });
  });

  it('formats NUT-04/NUT-05 mint errors with MOTD and redacts secrets', () => {
    const motd = 'This mint is closing. Deposits and Lightning withdrawals are off. Cash out before 2027-01-08.';
    expect(formatWalletMintError(new Error('NUT-04 is disabled'), { motd }))
      .toBe(`Lightning deposits are disabled on this mint: ${motd}`);
    expect(formatWalletMintError(new Error('NUT-05 is disabled'), { motd }))
      .toBe(`Lightning withdrawals are disabled on this mint: ${motd}`);
    expect(formatWalletMintError(new Error('NUT-04 method bolt11 unit sat requires amount >= 10')))
      .toBe('Minimum deposit amount for this mint is 10 sats.');
    expect(formatWalletMintError(new Error('NUT-04 method bolt11 unit sat requires amount <= 50000')))
      .toBe('Maximum deposit amount for this mint is 50000 sats.');
    expect(formatWalletMintError(new Error('Mint temporarily unavailable')))
      .toBe('Mint temporarily unavailable');

    expect(sanitizeWalletErrorMessage(new Error(`Lightning deposits are disabled on this mint: ${motd}`)))
      .toBe(`Lightning deposits are disabled on this mint: ${motd}`);
    expect(sanitizeWalletErrorMessage(new Error(`failed cashuA${'a'.repeat(50)}`)))
      .toBe('Wallet operation failed.');
    expect(sanitizeWalletErrorMessage(new Error(`failed lnbc100n1${'q'.repeat(30)}`)))
      .toBe('Wallet operation failed.');
    expect(sanitizeWalletErrorMessage(new Error(`bad nostr+walletconnect://${'f'.repeat(64)}?secret=${'a'.repeat(64)}`)))
      .toBe('Wallet operation failed.');
  });

  it('paces POST /v1/restore bursts and retries transient 429 or CORS-stripped TypeErrors', async () => {
    let clock = 1_000;
    const sleeps: number[] = [];
    let calls = 0;
    const paced = createPacedRestoreFetch(
      (async () => {
        calls += 1;
        if (calls === 1) return new Response('rate limited', { status: 429 });
        if (calls === 2) throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify({ outputs: [], signatures: [] }), { status: 200 });
      }) as typeof fetch,
      {
        minIntervalMs: 250,
        retryDelaysMs: [1_000, 2_000],
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );

    const res = await paced('https://mint.example/v1/restore', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1_000, 2_000]);

    // Subsequent restore call on the same endpoint is paced by minIntervalMs.
    await paced('https://mint.example/v1/restore', { method: 'POST', body: '{}' });
    expect(sleeps.at(-1)).toBe(250);
  });

  it('parses valid 12-word BIP-39 phrases and 64-byte hex seeds', () => {
    const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const parsedMnemonic = parseWalletSecretInput(mnemonic);
    expect(parsedMnemonic.mnemonic).toBe(mnemonic);
    expect(parsedMnemonic.seed.byteLength).toBe(64);

    const hexSeed = bytesToHex(parsedMnemonic.seed);
    const parsedHex = parseWalletSecretInput(hexSeed);
    expect(parsedHex.mnemonic).toBeNull();
    expect(bytesToHex(parsedHex.seed)).toBe(hexSeed);

    expect(() => parseWalletSecretInput('not a valid phrase')).toThrow(/Invalid/i);
  });
});
