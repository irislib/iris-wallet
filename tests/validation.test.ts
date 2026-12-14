import { describe, expect, it } from 'vitest';
import {
  assertAutomaticPaymentFee,
  assertSatTokenUnit,
  normalizeWalletMintUrl,
  projectWalletOperationFeeBits,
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

  it('enforces sat unit and automatic fee limits', () => {
    expect(() => assertSatTokenUnit('sat')).not.toThrow();
    expect(() => assertSatTokenUnit('usd')).toThrow(/sat/i);
    expect(() => assertAutomaticPaymentFee(2, 3)).not.toThrow();
    expect(() => assertAutomaticPaymentFee(5, 3)).toThrow(/exceeds/i);
    expect(projectWalletOperationFeeBits({ effective: 2, swap: 1 })).toBe(3);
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
