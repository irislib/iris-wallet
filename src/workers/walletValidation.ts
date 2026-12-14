export function normalizeWalletMintUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.username || url.password) {
    throw new Error('Mint URLs cannot contain credentials.');
  }
  const loopback = url.hostname === 'localhost'
    || url.hostname.endsWith('.localhost')
    || url.hostname === '127.0.0.1'
    || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error('Mint URLs must use HTTPS.');
  }
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/$/, '');
}

export function assertSatTokenUnit(unit: string): void {
  if (unit !== 'sat') {
    throw new Error('Only sat-denominated Cashu tokens are supported.');
  }
}

export async function requireTrustedWalletMint(
  mint: { isTrustedMint(mintUrl: string): Promise<boolean> },
  mintUrl: string,
): Promise<void> {
  if (!(await mint.isTrustedMint(mintUrl))) {
    throw new Error('Select a trusted mint before creating a Lightning invoice.');
  }
}

export function assertAutomaticPaymentFee(
  feeBits: number,
  maxFeeBits: number,
  maximumBits = 100_000_000,
): void {
  const limit = Math.floor(maxFeeBits);
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > maximumBits) {
    throw new Error('Invalid automatic payment fee limit.');
  }
  if (feeBits > limit) {
    throw new Error(`Mint fee of ${feeBits} bits exceeds the automatic payment limit.`);
  }
}

export function projectWalletOperationFeeBits(fees: {
  effective?: number;
  quoted?: number;
  operation?: number;
  swap?: number;
}): number {
  return (fees.effective ?? fees.operation ?? fees.quoted ?? 0) + (fees.swap ?? 0);
}
