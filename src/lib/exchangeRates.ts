import {
  CURRENCY_LABELS,
  createExchangeRateClient,
  FIAT_CURRENCIES,
  formatSatsAmount,
  isFiatCurrency,
  isValidCurrency,
  type ExchangeRateSnapshot,
  type FiatExchangeRateCurrency,
} from '@iris/svelte-ui/exchangeRates';

export {
  CURRENCY_LABELS,
  FIAT_CURRENCIES,
  type ExchangeRateSnapshot,
  type FiatExchangeRateCurrency,
};

export type WalletFiatDisplay = FiatExchangeRateCurrency | 'OFF';

const RATE_CACHE_KEY = 'iris-wallet:btc-exchange-rates:v1';
const CURRENCY_STORAGE_KEY = 'iris-wallet:fiat-currency:v1';

const client = createExchangeRateClient({
  cacheKey: RATE_CACHE_KEY,
});

export function readSelectedFiatCurrency(): WalletFiatDisplay {
  try {
    const raw = localStorage.getItem(CURRENCY_STORAGE_KEY);
    if (raw === 'OFF') return 'OFF';
    if (raw && isValidCurrency(raw) && isFiatCurrency(raw)) return raw;
  } catch {
    // Ignore storage read errors.
  }
  return 'USD';
}

export function saveSelectedFiatCurrency(currency: WalletFiatDisplay): WalletFiatDisplay {
  try {
    localStorage.setItem(CURRENCY_STORAGE_KEY, currency);
  } catch {
    // Ignore storage write errors.
  }
  return currency;
}

export function readCachedWalletExchangeRates(): ExchangeRateSnapshot | null {
  return client.readCachedRates();
}

export async function fetchWalletExchangeRates(forceRefresh = false): Promise<ExchangeRateSnapshot | null> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return client.readCachedRates();
  }
  try {
    return await client.getRates({ forceRefresh });
  } catch {
    return client.readCachedRates();
  }
}

export function formatFiatEquivalent(
  sats: number,
  currency: WalletFiatDisplay,
  rates: ExchangeRateSnapshot | null,
): string {
  if (currency === 'OFF' || !rates) return '';
  const formatted = formatSatsAmount(sats, currency, rates);
  if (!formatted || formatted === '—') return '';
  return `≈ ${formatted}`;
}
