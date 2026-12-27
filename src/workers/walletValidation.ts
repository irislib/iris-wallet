import { parseBolt11Millisats } from '@iris/nostr-content/bolt11';

const MAX_INVOICE_LENGTH = 20_000;

export function assertInvoiceAmount(invoice: string, expectedBits: number): void {
  if (!Number.isSafeInteger(expectedBits) || expectedBits <= 0 || expectedBits > 100_000_000) {
    throw new Error('Invalid payment amount. Enter 1 to 100,000,000 whole sats.');
  }
  if (!invoice || invoice.length > MAX_INVOICE_LENGTH) {
    throw new Error('Invalid payment invoice.');
  }
  const millisats = parseBolt11Millisats(invoice);
  if (millisats === null) {
    throw new Error('Invalid payment invoice. Include an exact sat amount.');
  }
  if (millisats !== expectedBits * 1_000) {
    throw new Error('Invoice amount does not match the requested payment amount.');
  }
}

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

const MAX_SAFE_ERROR_LENGTH = 360;

function extractRawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.trim();
  if (typeof error === 'string') return error.trim();
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message.trim();
  }
  return '';
}

export function sanitizeWalletErrorMessage(error: unknown): string {
  const message = extractRawErrorMessage(error);
  if (
    !message
    || /cashu[ab][a-z0-9_-]{40}/i.test(message)
    || /ln(?:bc|tb|bcrt|sb)[a-z0-9]{20}/i.test(message)
    || /nostr\+walletconnect:\/\/[a-z0-9]{16,}/i.test(message)
    || /[?&]secret=[0-9a-f]{16,}/i.test(message)
  ) {
    return 'Wallet operation failed.';
  }
  return message.slice(0, MAX_SAFE_ERROR_LENGTH);
}

export function formatWalletMintError(
  error: unknown,
  mintInfo?: { motd?: string | null } | null,
): string {
  const raw = extractRawErrorMessage(error);
  const motd = typeof mintInfo?.motd === 'string' && mintInfo.motd.trim() ? mintInfo.motd.trim() : '';

  if (/^NUT-0?4 is disabled$/i.test(raw)) {
    return motd
      ? `Lightning deposits are disabled on this mint: ${motd}`
      : 'Lightning deposits are disabled on this mint.';
  }
  if (/^NUT-0?5 is disabled$/i.test(raw)) {
    return motd
      ? `Lightning withdrawals are disabled on this mint: ${motd}`
      : 'Lightning withdrawals are disabled on this mint.';
  }
  if (/^NUT-0?4 method (?:metadata is missing|\S+ does not support unit \S+)$/i.test(raw)) {
    return motd
      ? `This mint does not support sat Lightning deposits: ${motd}`
      : 'This mint does not support sat Lightning deposits.';
  }
  if (/^NUT-0?5 method (?:metadata is missing|\S+ does not support unit \S+)$/i.test(raw)) {
    return motd
      ? `This mint does not support sat Lightning withdrawals: ${motd}`
      : 'This mint does not support sat Lightning withdrawals.';
  }

  const minMatch = raw.match(/^NUT-0?(4|5) method \S+ unit \S+ requires amount >= (\d+)$/i);
  if (minMatch) {
    const action = minMatch[1] === '4' ? 'deposit' : 'withdrawal';
    return `Minimum ${action} amount for this mint is ${minMatch[2]} sats.`;
  }
  const maxMatch = raw.match(/^NUT-0?(4|5) method \S+ unit \S+ requires amount <= (\d+)$/i);
  if (maxMatch) {
    const action = maxMatch[1] === '4' ? 'deposit' : 'withdrawal';
    return `Maximum ${action} amount for this mint is ${maxMatch[2]} sats.`;
  }

  return raw || 'Wallet operation failed.';
}
