<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { parseBolt11Millisats } from '@iris/nostr-content/bolt11';
  import {
    DEFAULT_SHARED_WALLET_ALLOWED_HTREE_APPS,
    DEFAULT_SHARED_WALLET_ALLOWED_ORIGINS,
    DEFAULT_SHARED_WALLET_ID,
    getSharedWalletBackupUrl,
    normalizeSharedWalletId,
    normalizeSharedWalletOrigin,
    parseLocalHtreeWalletAppOrigin,
    SHARED_WALLET_PROTOCOL,
  } from '@iris/wallet';
  import type {
    WalletBackupSecret,
    WalletKind,
    WalletMintInvoice,
    WalletPaymentQuote,
    WalletSnapshot,
    WalletSummary,
    WalletTokenPreview,
    WalletTokenResult,
  } from './lib/walletTypes';
  import { subscribeWalletSnapshots, walletTopLevelApi } from './lib/walletWorkerTransport';
  import { renderQrDataUrl } from './lib/qr';
  import {
    CURRENCY_LABELS,
    fetchWalletExchangeRates,
    FIAT_CURRENCIES,
    formatFiatEquivalent,
    readCachedWalletExchangeRates,
    readSelectedFiatCurrency,
    saveSelectedFiatCurrency,
    type ExchangeRateSnapshot,
    type WalletFiatDisplay,
  } from './lib/exchangeRates';
  import DiscoverMints from './components/DiscoverMints.svelte';

  export let embedded = false;

  const isFramed = embedded || (typeof window !== 'undefined' && window.top !== window.self);
  const allowedParentOrigins = new Set(DEFAULT_SHARED_WALLET_ALLOWED_ORIGINS.map(normalizeSharedWalletOrigin));
  const allowedParentHtreeApps = new Set<string>(DEFAULT_SHARED_WALLET_ALLOWED_HTREE_APPS);

  function isAllowedParentOrigin(origin: string): boolean {
    const localHost = typeof window !== 'undefined'
      ? parseLocalHtreeWalletAppOrigin(window.location.origin)
      : null;
    if (localHost) {
      const localCaller = parseLocalHtreeWalletAppOrigin(origin);
      return Boolean(
        localCaller
        && localCaller.protocol === localHost.protocol
        && localCaller.npub === localHost.npub
        && localCaller.port === localHost.port
        && localCaller.app !== localHost.app
        && allowedParentHtreeApps.has(localCaller.app),
      );
    }
    return allowedParentOrigins.has(origin);
  }

  function resolveParentOrigin(): string | null {
    if (!isFramed || typeof document === 'undefined' || !document.referrer) return null;
    try {
      const origin = normalizeSharedWalletOrigin(document.referrer);
      return isAllowedParentOrigin(origin) ? origin : null;
    } catch {
      return null;
    }
  }

  function applyTheme(value: string | null): void {
    if (typeof document === 'undefined') return;
    if (value === 'dark' || value === 'light') {
      document.documentElement.dataset.theme = value;
    }
  }

  const EMPTY_SNAPSHOT: WalletSnapshot = {
    walletId: DEFAULT_SHARED_WALLET_ID,
    walletName: 'Main Wallet',
    initialized: false,
    active: false,
    spendableBits: 0,
    reservedBits: 0,
    totalBits: 0,
    balances: [],
    mints: [],
    history: [],
    updatedAt: 0,
  };

  let wallets: WalletSummary[] = [];
  let selectedWalletId = DEFAULT_SHARED_WALLET_ID;
  let snapshot: WalletSnapshot = EMPTY_SNAPSHOT;
  let activeTab: 'activity' | 'mints' = 'activity';
  let loading = true;
  let refreshing = false;
  let notice: { tone: 'info' | 'ok' | 'error'; text: string } | null = null;
  let persistedStorage: boolean | null = null;
  let walletMenuOpen = false;
  let walletMenuEl: HTMLDivElement | null = null;
  let settingsOpen = false;
  let addWalletOpen = false;
  let addWalletMode: 'cashu' | 'nwc' | 'import' = 'cashu';
  let fiatCurrency: WalletFiatDisplay = 'USD';
  let exchangeRates: ExchangeRateSnapshot | null = null;

  // Receive modal state
  let receiveOpen = false;
  let receiveMode: 'ecash' | 'lightning' = 'ecash';
  let receiveTokenInput = '';
  let receivePreview: WalletTokenPreview | null = null;
  let receivePreviewError = '';
  let receiveNotice: { tone: 'info' | 'error'; text: string } | null = null;
  let receiveBusy = false;
  let receiveMintUrl = '';
  let receiveAmount = '100';
  let receiveInvoice: WalletMintInvoice | null = null;
  let receiveQr = '';

  // Send modal state
  let sendOpen = false;
  let sendMode: 'ecash' | 'lightning' = 'ecash';
  let sendMintUrl = '';
  let sendAmount = '21';
  let sendMemo = '';
  let sendBusy = false;
  let sendError = '';
  let sentToken: WalletTokenResult | null = null;
  let sentTokenQr = '';
  let sendInvoiceInput = '';
  let sendInvoiceBits: number | null = null;
  let sendQuote: WalletPaymentQuote | null = null;
  let sendIntentId = '';

  // Mints state
  let newMintUrl = '';
  let mintBusy = false;
  let activeMintUrl = '';
  let restoringMintUrl = '';
  let restoreMintSelectUrl = '';
  let removeMintTarget: { url: string; name: string; trusted: boolean; totalBits: number } | null = null;
  let reviewRequest: { url: string; name?: string; nonce: number } | null = null;
  let reviewNonce = 0;

  // Backup & multi-wallet state
  let backupSecret: WalletBackupSecret | null = null;
  let backupBusy = false;
  let copiedField = '';
  let newWalletName = '';
  let newWalletKind: WalletKind = 'custom';
  let importWalletName = '';
  let importWalletKind: WalletKind = 'custom';
  let importSecret = '';
  let nwcWalletName = '';
  let nwcUriInput = '';
  let renameInput = '';
  let manageBusy = false;
  let addWalletError = '';
  let settingsNotice: { tone: 'info' | 'ok' | 'error'; text: string } | null = null;

  let unsubscribeSnapshots: (() => void) | null = null;

  $: activeWalletSummary = wallets.find((w) => w.id === selectedWalletId) ?? null;
  $: isNwcActive = snapshot.backend === 'nwc' || activeWalletSummary?.backend === 'nwc';
  $: nwcMethods = snapshot.nwcMethods ?? activeWalletSummary?.nwcMethods ?? [];
  $: nwcRelayHost = snapshot.nwcRelayHost ?? activeWalletSummary?.nwcRelayHost ?? '';
  $: nwcLud16 = snapshot.nwcLud16 ?? activeWalletSummary?.nwcLud16 ?? '';
  $: nwcCanMakeInvoice = !isNwcActive || nwcMethods.includes('make_invoice');
  $: if (isNwcActive && activeTab === 'mints') activeTab = 'activity';
  $: trustedMints = snapshot.mints.filter((m) => m.trusted);
  $: backupDeepLink = getSharedWalletBackupUrl(selectedWalletId, typeof window !== 'undefined' ? window.location.origin : undefined);
  $: manageWalletsDeepLink = `${typeof window !== 'undefined' ? window.location.origin : 'https://wallet.iris.to'}/?wallet=${encodeURIComponent(selectedWalletId)}#wallets`;
  $: activeWalletLabel = activeWalletSummary
    ? `${activeWalletSummary.name}${activeWalletSummary.backend === 'nwc' ? ' (NWC)' : activeWalletSummary.kind === 'routing' ? ' (Routing)' : ''}`
    : snapshot.walletName || 'Main Wallet';
  $: menuWallets = wallets.length > 0
    ? wallets
    : [{ id: DEFAULT_SHARED_WALLET_ID, name: 'Main Wallet', kind: 'main', backend: 'cashu', createdAt: 0, updatedAt: 0 } satisfies WalletSummary];
  $: fiatEquivalent = loading ? '' : formatFiatEquivalent(snapshot.spendableBits, fiatCurrency, exchangeRates);
  function activeMintStorageKey(walletId: string): string {
    return `iris-wallet:active-mint:${walletId}`;
  }

  function readSavedActiveMint(walletId: string): string {
    try {
      return window.localStorage.getItem(activeMintStorageKey(walletId)) ?? '';
    } catch {
      return '';
    }
  }

  function saveActiveMint(walletId: string, url: string): void {
    try {
      if (url) window.localStorage.setItem(activeMintStorageKey(walletId), url);
      else window.localStorage.removeItem(activeMintStorageKey(walletId));
    } catch {
      // Ignore restricted storage environments.
    }
  }

  function selectActiveMint(url: string): void {
    if (!trustedMints.some((m) => m.url === url)) return;
    activeMintUrl = url;
    saveActiveMint(selectedWalletId, url);
  }

  $: {
    const currentActive = trustedMints.find((m) => m.url === activeMintUrl) ?? null;
    if (!currentActive) {
      const preferred = trustedMints.find((m) => !m.depositsDisabled) ?? trustedMints[0] ?? null;
      const nextUrl = preferred?.url ?? '';
      if (nextUrl !== activeMintUrl) activeMintUrl = nextUrl;
    } else if (currentActive.depositsDisabled && !receiveOpen) {
      const healthy = trustedMints.find((m) => !m.depositsDisabled);
      if (healthy && healthy.url !== activeMintUrl) {
        activeMintUrl = healthy.url;
        saveActiveMint(selectedWalletId, healthy.url);
      }
    }
  }
  $: activeMint = trustedMints.find((m) => m.url === activeMintUrl) ?? null;
  $: {
    const currentReceive = trustedMints.find((m) => m.url === receiveMintUrl) ?? null;
    if (!currentReceive) {
      const nextUrl = activeMintUrl || trustedMints[0]?.url || '';
      if (nextUrl !== receiveMintUrl) receiveMintUrl = nextUrl;
    } else if (!receiveOpen && activeMintUrl && receiveMintUrl !== activeMintUrl) {
      receiveMintUrl = activeMintUrl;
    }
  }
  $: selectedReceiveMint = trustedMints.find((m) => m.url === receiveMintUrl) ?? null;
  $: if (restoreMintSelectUrl && !snapshot.mints.some((m) => m.url === restoreMintSelectUrl)) restoreMintSelectUrl = '';
  $: if (!restoreMintSelectUrl && snapshot.mints.length > 0) {
    restoreMintSelectUrl = activeMintUrl || snapshot.mints[0].url;
  }
  $: if (sendMintUrl && !snapshot.balances.some((b) => b.mintUrl === sendMintUrl)) sendMintUrl = '';

  function formatSats(value: number): string {
    return new Intl.NumberFormat(undefined).format(Math.max(0, Math.floor(value)));
  }

  function mintHost(url: string): string {
    try {
      return new URL(url).hostname;
    } catch {
      return url;
    }
  }

  function formatTime(ts: number): string {
    if (!ts) return '';
    const ms = ts > 1e12 ? ts : ts * 1000;
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(ms);
  }

  function errorText(error: unknown): string {
    return error instanceof Error && error.message ? error.message : 'Something went wrong.';
  }

  function setNotice(tone: 'info' | 'ok' | 'error', text: string): void {
    notice = { tone, text };
  }

  async function copyText(label: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copiedField = label;
      setTimeout(() => {
        if (copiedField === label) copiedField = '';
      }, 2000);
    } catch {
      const msg = 'Clipboard write failed. Select and copy manually.';
      if (receiveOpen) receiveNotice = { tone: 'error', text: msg };
      else if (sendOpen) sendError = msg;
      else if (settingsOpen) settingsNotice = { tone: 'error', text: msg };
      else setNotice('error', msg);
    }
  }

  async function refreshStorageStatus(): Promise<void> {
    try {
      if (navigator.storage?.persisted) {
        persistedStorage = await navigator.storage.persisted();
      }
    } catch {
      persistedStorage = null;
    }
  }

  async function requestPersistence(): Promise<void> {
    try {
      if (navigator.storage?.persist) {
        persistedStorage = await navigator.storage.persist();
        const tone = persistedStorage ? 'ok' : 'info';
        const text = persistedStorage
          ? 'Browser granted persistent storage for your wallets.'
          : 'Browser declined automatic persistence — keep your recovery phrase backed up.';
        if (settingsOpen) settingsNotice = { tone, text };
        else setNotice(tone, text);
      }
    } catch {
      const text = 'Unable to request persistent storage.';
      if (settingsOpen) settingsNotice = { tone: 'error', text };
      else setNotice('error', text);
    }
  }

  async function loadWalletListAndSnapshot(targetId = selectedWalletId): Promise<void> {
    refreshing = true;
    try {
      const list = await walletTopLevelApi.listWallets();
      wallets = list.wallets;
      const validTarget = list.wallets.some((item) => item.id === targetId)
        ? targetId
        : list.defaultWalletId;
      selectedWalletId = validTarget;
      activeMintUrl = readSavedActiveMint(validTarget);
      snapshot = await walletTopLevelApi.setActive(validTarget, true);
      renameInput = snapshot.walletName;
      // Refresh list balances now that the active manager is initialized.
      const updatedList = await walletTopLevelApi.listWallets();
      wallets = updatedList.wallets;
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  async function switchWallet(nextId: string): Promise<void> {
    walletMenuOpen = false;
    const prevId = selectedWalletId;
    backupSecret = null;
    activeMintUrl = readSavedActiveMint(nextId);
    receiveMintUrl = '';
    restoreMintSelectUrl = '';
    sendMintUrl = '';
    if (prevId && prevId !== nextId) {
      void walletTopLevelApi.setActive(prevId, false).catch(() => undefined);
    }
    selectedWalletId = nextId;
    const url = new URL(window.location.href);
    if (nextId === DEFAULT_SHARED_WALLET_ID) url.searchParams.delete('wallet');
    else url.searchParams.set('wallet', nextId);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    if (isFramed) {
      const parentOrigin = resolveParentOrigin();
      if (parentOrigin) {
        window.parent?.postMessage(
          { protocol: SHARED_WALLET_PROTOCOL, type: 'wallet-selected', walletId: nextId },
          parentOrigin,
        );
      }
    }
    await loadWalletListAndSnapshot(nextId);
  }

  function openReceive(): void {
    receiveOpen = true;
    receiveMode = isNwcActive ? 'lightning' : 'ecash';
    receiveMintUrl = activeMintUrl || trustedMints[0]?.url || '';
    receiveTokenInput = '';
    receivePreview = null;
    receivePreviewError = '';
    receiveNotice = null;
    receiveInvoice = null;
    receiveQr = '';
  }

  function openSend(): void {
    sendOpen = true;
    sendMode = isNwcActive ? 'lightning' : 'ecash';
    sendError = '';
    sentToken = null;
    sentTokenQr = '';
    sendInvoiceInput = '';
    sendInvoiceBits = null;
    sendQuote = null;
    sendIntentId = '';
  }

  const UNREADABLE_CODE = 'This payment code could not be read. Check that you copied all of it.';
  const USED_CODE = 'This payment code was already used, so its money is gone.';
  const HERE_CODE = 'You already have the money from this code.';
  let receiveAsk = 0;
  /** Whoever pastes a whole code wants the money, not another button. A mint they don't use yet is asked about first. */
  async function inspectReceiveToken(raw: string): Promise<void> {
    const asked = ++receiveAsk;
    receiveTokenInput = raw;
    receivePreview = null;
    receivePreviewError = '';
    if (!raw.trim()) return;
    // Also from inside a message.
    const token = raw.match(/cashu[AB][A-Za-z0-9_-]+={0,2}/)?.[0];
    let preview: WalletTokenPreview | null = null;
    try {
      if (token) preview = await walletTopLevelApi.inspectToken(selectedWalletId, token);
    } catch {
      // A code that was cut off stays in its field.
    }
    if (asked !== receiveAsk) return;
    if (!token || !preview) {
      receivePreviewError = UNREADABLE_CODE;
      return;
    }
    receiveTokenInput = token;
    receivePreview = preview;
    if (preview.trusted) await submitReceiveToken(true);
  }

  async function pasteReceiveToken(): Promise<void> {
    try {
      const text = await navigator.clipboard.readText();
      await inspectReceiveToken(text);
    } catch {
      receivePreviewError = 'Your browser did not allow that. Paste the code into the box.';
    }
  }

  async function submitReceiveToken(trustMint: boolean): Promise<void> {
    const token = receiveTokenInput.trim();
    if (!token) return;
    receiveBusy = true;
    receivePreviewError = '';
    try {
      const result = await walletTopLevelApi.receiveToken(selectedWalletId, token, trustMint);
      snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId);
      receiveOpen = false;
      setNotice('ok', `Received ${formatSats(result.amountBits)} sats from ${mintHost(result.mintUrl)}.`);
    } catch (error) {
      receivePreviewError = /already (been )?(spent|claimed|used)/i.test(errorText(error)) ? USED_CODE : /already received/i.test(errorText(error)) ? HERE_CODE : errorText(error);
      // It can have come in just now, from a first try whose answer got lost.
      if (receivePreviewError === HERE_CODE) snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId).catch(() => snapshot);
    } finally {
      receiveBusy = false;
    }
  }

  async function createLightningReceive(): Promise<void> {
    receiveNotice = null;
    const bits = Math.floor(Number(receiveAmount));
    const targetMint = isNwcActive ? `nwc://${nwcRelayHost || 'nwc'}` : receiveMintUrl;
    if (!targetMint) {
      receiveNotice = { tone: 'error', text: 'Add and trust a mint first.' };
      return;
    }
    if (!Number.isSafeInteger(bits) || bits <= 0) {
      receiveNotice = { tone: 'error', text: 'Enter a positive sat amount.' };
      return;
    }
    receiveBusy = true;
    try {
      receiveInvoice = await walletTopLevelApi.createMintInvoice(selectedWalletId, targetMint, bits);
      receiveQr = await renderQrDataUrl(receiveInvoice.invoice.toUpperCase());
    } catch (error) {
      receiveNotice = { tone: 'error', text: errorText(error) };
    } finally {
      receiveBusy = false;
    }
  }

  async function refreshReceiveInvoice(): Promise<void> {
    if (!receiveInvoice) return;
    receiveNotice = null;
    receiveBusy = true;
    try {
      const op = await walletTopLevelApi.refreshMint(selectedWalletId, receiveInvoice.operationId);
      snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId);
      if (op.state === 'finalized') {
        receiveOpen = false;
        setNotice('ok', `Received ${formatSats(op.amountBits)} sats via Lightning.`);
      } else {
        receiveNotice = { tone: 'info', text: `Invoice status: ${op.state}.` };
      }
    } catch (error) {
      receiveNotice = { tone: 'error', text: errorText(error) };
    } finally {
      receiveBusy = false;
    }
  }

  async function submitSendToken(): Promise<void> {
    sendError = '';
    const bits = Math.floor(Number(sendAmount));
    if (!Number.isSafeInteger(bits) || bits <= 0) {
      sendError = 'Enter a positive sat amount.';
      return;
    }
    sendBusy = true;
    try {
      sentToken = await walletTopLevelApi.sendToken(selectedWalletId, {
        amountBits: bits,
        mintUrl: sendMintUrl || undefined,
        memo: sendMemo.trim() || undefined,
        purpose: 'interactive',
      });
      sentTokenQr = await renderQrDataUrl(sentToken.token);
      snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId);
    } catch (error) {
      sendError = errorText(error);
    } finally {
      sendBusy = false;
    }
  }

  function handleInvoiceInput(value: string): void {
    sendInvoiceInput = value;
    sendError = '';
    dropQuote();
    const trimmed = value.trim().replace(/^lightning:/i, '');
    const msat = trimmed ? parseBolt11Millisats(trimmed) : null;
    sendInvoiceBits = msat && msat > 0 && msat % 1000 === 0 ? msat / 1000 : null;
    // The fee is looked up at once; paying stays its own press.
    if (sendInvoiceBits !== null) void prepareLightningSend();
  }

  let payPressed = false;
  /** An invoice that was looked up but not paid no longer holds money back. A payment that was started is left alone. */
  function dropQuote(): void {
    const quote = sendQuote;
    sendQuote = null;
    sendIntentId = '';
    if (quote && !payPressed) void walletTopLevelApi.cancelOperation(selectedWalletId, quote.operationId, 'melt').catch(() => {});
  }
  function closeSend(): void {
    if (!sendBusy) dropQuote();
    sendOpen = false;
  }

  async function prepareLightningSend(): Promise<void> {
    sendError = '';
    const invoice = sendInvoiceInput.trim().replace(/^lightning:/i, '');
    if (!invoice || !sendInvoiceBits) {
      sendError = 'Paste a valid BOLT-11 Lightning invoice with a sat amount.';
      return;
    }
    sendBusy = true;
    try {
      const intentId = `send_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await walletTopLevelApi.preparePayment(selectedWalletId, {
        invoice,
        expectedBits: sendInvoiceBits,
        intentId,
        preferredMintUrl: sendMintUrl || undefined,
        purpose: 'interactive',
      });
      if (res.status === 'prepared') {
        sendQuote = res;
        sendIntentId = intentId;
        payPressed = false;
        // The window was closed while the fee was looked up.
        if (!sendOpen) dropQuote();
      } else {
        snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId);
        sendOpen = false;
        setNotice('ok', `Payment ${res.status}: ${formatSats(res.amountBits)} sats.`);
      }
    } catch (error) {
      sendError = errorText(error);
    } finally {
      sendBusy = false;
    }
  }

  async function executeLightningSend(): Promise<void> {
    if (!sendIntentId) return;
    payPressed = true;
    sendError = '';
    sendBusy = true;
    try {
      const res = await walletTopLevelApi.executePayment(selectedWalletId, sendIntentId, 'interactive');
      snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId);
      sendOpen = false;
      setNotice('ok', `Payment ${res.status}: ${formatSats(res.amountBits)} sats (fee ${res.feeBits} sats).`);
    } catch (error) {
      sendError = errorText(error);
    } finally {
      sendBusy = false;
    }
  }

  async function addMint(urlOverride?: string): Promise<void> {
    const target = (urlOverride ?? newMintUrl).trim();
    if (!target) return;
    mintBusy = true;
    try {
      snapshot = await walletTopLevelApi.addMint(selectedWalletId, target);
      if (!urlOverride) newMintUrl = '';
      setNotice('ok', 'Mint added and trusted.');
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      mintBusy = false;
    }
  }

  async function toggleMintTrust(url: string, trusted: boolean): Promise<void> {
    mintBusy = true;
    try {
      snapshot = await walletTopLevelApi.setMintTrusted(selectedWalletId, url, trusted);
      if (removeMintTarget?.url === url) removeMintTarget = null;
      setNotice('ok', trusted ? `Trusted ${mintHost(url)}.` : `Untrusted ${mintHost(url)}. Your ecash remains safe to cash out.`);
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      mintBusy = false;
    }
  }

  function requestRemoveMint(mint: { url: string; name: string; trusted: boolean }, totalBits: number): void {
    if (totalBits > 0) {
      removeMintTarget = { url: mint.url, name: mint.name, trusted: mint.trusted, totalBits };
      return;
    }
    void removeMint(mint.url, false);
  }

  async function removeMint(url: string, discardProofs: boolean): Promise<void> {
    mintBusy = true;
    try {
      snapshot = await walletTopLevelApi.removeMint(selectedWalletId, url, discardProofs);
      if (activeMintUrl === url) {
        activeMintUrl = '';
        saveActiveMint(selectedWalletId, '');
      }
      if (removeMintTarget?.url === url) removeMintTarget = null;
      setNotice('ok', `Removed ${mintHost(url)}.`);
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      mintBusy = false;
    }
  }

  async function restoreMint(url: string): Promise<void> {
    if (!url) return;
    settingsNotice = null;
    restoringMintUrl = url;
    try {
      const beforeBits = snapshot.totalBits;
      const res = await walletTopLevelApi.restoreMint(selectedWalletId, url);
      snapshot = res.snapshot;
      const recovered = Math.max(0, res.snapshot.totalBits - beforeBits);
      const msg = recovered > 0
        ? `Restored ${formatSats(recovered)} sats from ${mintHost(url)}.`
        : `Scanned ${mintHost(url)} — no unspent proofs found for this recovery phrase.`;
      if (settingsOpen) settingsNotice = { tone: 'ok', text: msg };
      else setNotice('ok', msg);
    } catch (error) {
      const msg = errorText(error);
      if (settingsOpen) settingsNotice = { tone: 'error', text: msg };
      else setNotice('error', msg);
    } finally {
      restoringMintUrl = '';
    }
  }

  async function reclaimOrCancel(operationId: string, kind: 'send' | 'receive' | 'melt'): Promise<void> {
    try {
      await walletTopLevelApi.cancelOperation(selectedWalletId, operationId, kind);
      snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId);
      setNotice('ok', 'Operation updated.');
    } catch (error) {
      setNotice('error', errorText(error));
    }
  }

  async function refreshOperation(operationId: string, kind: 'mint' | 'melt'): Promise<void> {
    try {
      if (kind === 'mint') {
        await walletTopLevelApi.refreshMint(selectedWalletId, operationId);
      } else {
        await walletTopLevelApi.refreshPayment(selectedWalletId, operationId);
      }
      snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId);
    } catch (error) {
      setNotice('error', errorText(error));
    }
  }

  async function revealBackup(): Promise<void> {
    if (isFramed) return;
    settingsNotice = null;
    backupBusy = true;
    try {
      backupSecret = await walletTopLevelApi.exportBackup(selectedWalletId);
    } catch (error) {
      settingsNotice = { tone: 'error', text: errorText(error) };
    } finally {
      backupBusy = false;
    }
  }

  function openSettingsModal(): void {
    if (isFramed) return;
    walletMenuOpen = false;
    backupSecret = null;
    settingsNotice = null;
    renameInput = snapshot.walletName || activeWalletSummary?.name || '';
    settingsOpen = true;
  }

  function openAddWalletModal(mode: 'cashu' | 'nwc' | 'import' = 'cashu'): void {
    if (isFramed) return;
    walletMenuOpen = false;
    addWalletError = '';
    addWalletMode = mode;
    addWalletOpen = true;
  }

  function selectFiatCurrency(next: WalletFiatDisplay): void {
    fiatCurrency = saveSelectedFiatCurrency(next);
    if (next !== 'OFF' && !exchangeRates) {
      void fetchWalletExchangeRates().then((res) => { if (res) exchangeRates = res; });
    }
  }

  function handleWindowClick(event: MouseEvent): void {
    if (!walletMenuOpen) return;
    const target = event.target as Node | null;
    if (walletMenuEl && target && !walletMenuEl.contains(target)) {
      walletMenuOpen = false;
    }
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    if (walletMenuOpen) walletMenuOpen = false;
    else if (removeMintTarget && !mintBusy) removeMintTarget = null;
    else if (receiveOpen && !receiveBusy) receiveOpen = false;
    else if (sendOpen && !sendBusy) sendOpen = false;
    else if (settingsOpen && !manageBusy && !backupBusy && !restoringMintUrl) settingsOpen = false;
    else if (addWalletOpen && !manageBusy) addWalletOpen = false;
  }

  async function createNewWallet(): Promise<void> {
    addWalletError = '';
    manageBusy = true;
    try {
      const created = await walletTopLevelApi.createWallet({
        name: newWalletName.trim() || undefined,
        kind: newWalletKind,
      });
      newWalletName = '';
      addWalletOpen = false;
      await switchWallet(created.id);
      setNotice('ok', `Created wallet "${created.name}".`);
    } catch (error) {
      addWalletError = errorText(error);
    } finally {
      manageBusy = false;
    }
  }

  async function connectNwcWallet(): Promise<void> {
    if (!nwcUriInput.trim()) return;
    addWalletError = '';
    manageBusy = true;
    try {
      const connected = await walletTopLevelApi.connectNwcWallet({
        name: nwcWalletName.trim() || undefined,
        uri: nwcUriInput.trim(),
      });
      nwcWalletName = '';
      nwcUriInput = '';
      addWalletOpen = false;
      await switchWallet(connected.id);
      activeTab = 'activity';
      setNotice('ok', `Connected NWC wallet "${connected.name}".`);
    } catch (error) {
      addWalletError = errorText(error);
    } finally {
      manageBusy = false;
    }
  }

  async function importExistingWallet(): Promise<void> {
    if (!importSecret.trim()) return;
    addWalletError = '';
    manageBusy = true;
    try {
      const imported = await walletTopLevelApi.importWallet({
        name: importWalletName.trim() || 'Restored Wallet',
        kind: importWalletKind,
        secret: importSecret.trim(),
      });
      importWalletName = '';
      importSecret = '';
      addWalletOpen = false;
      await switchWallet(imported.id);
      activeTab = 'mints';
      setNotice('ok', `Imported "${imported.name}". Add your mints, then open Settings → Restore ecash to recover proofs.`);
    } catch (error) {
      addWalletError = errorText(error);
    } finally {
      manageBusy = false;
    }
  }

  async function renameActiveWallet(): Promise<void> {
    if (!renameInput.trim()) return;
    settingsNotice = null;
    manageBusy = true;
    try {
      await walletTopLevelApi.renameWallet(selectedWalletId, renameInput.trim());
      await loadWalletListAndSnapshot(selectedWalletId);
      settingsNotice = { tone: 'ok', text: 'Wallet renamed.' };
    } catch (error) {
      settingsNotice = { tone: 'error', text: errorText(error) };
    } finally {
      manageBusy = false;
    }
  }

  async function deleteActiveWallet(): Promise<void> {
    if (selectedWalletId === DEFAULT_SHARED_WALLET_ID) return;
    settingsNotice = null;
    manageBusy = true;
    try {
      const toDelete = selectedWalletId;
      const wasNwc = isNwcActive;
      await walletTopLevelApi.deleteWallet(toDelete);
      backupSecret = null;
      settingsOpen = false;
      await switchWallet(DEFAULT_SHARED_WALLET_ID);
      setNotice('ok', wasNwc ? 'NWC wallet disconnected.' : 'Wallet deleted.');
    } catch (error) {
      settingsNotice = { tone: 'error', text: errorText(error) };
    } finally {
      manageBusy = false;
    }
  }

  function applyHashRoute(): void {
    const hash = window.location.hash.replace(/^#\/?/, '').toLowerCase();
    if (!isFramed && (hash === 'backup' || hash === 'settings')) {
      settingsOpen = true;
    } else if (!isFramed && (hash === 'wallets' || hash === 'add-wallet')) {
      addWalletOpen = true;
    } else if (hash === 'mints') {
      activeTab = 'mints';
    }
  }

  onMount(() => {
    const params = new URLSearchParams(window.location.search);
    const paramWallet = normalizeSharedWalletId(params.get('wallet'));
    if (paramWallet) selectedWalletId = paramWallet;
    applyTheme(params.get('theme'));
    applyHashRoute();

    const onHashChange = () => applyHashRoute();
    const onParentMessage = (event: MessageEvent) => {
      if (!isFramed || event.source !== window.parent) return;
      let origin: string;
      try {
        origin = normalizeSharedWalletOrigin(event.origin);
      } catch {
        return;
      }
      if (!isAllowedParentOrigin(origin)) return;
      const data = event.data as { protocol?: string; type?: string; theme?: string; walletId?: string } | null;
      if (!data || data.protocol !== SHARED_WALLET_PROTOCOL) return;
      if (data.type === 'embed-theme') applyTheme(data.theme ?? null);
      if (data.type === 'select-wallet' && data.walletId) {
        const nextId = normalizeSharedWalletId(data.walletId);
        if (nextId && nextId !== selectedWalletId) void switchWallet(nextId);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    if (isFramed) window.addEventListener('message', onParentMessage);

    unsubscribeSnapshots = subscribeWalletSnapshots((next) => {
      if (next.walletId === selectedWalletId) {
        snapshot = next;
      }
      wallets = wallets.map((w) => (
        w.id === next.walletId
          ? { ...w, name: next.walletName, spendableBits: next.spendableBits, reservedBits: next.reservedBits, totalBits: next.totalBits }
          : w
      ));
    });

    fiatCurrency = readSelectedFiatCurrency();
    exchangeRates = readCachedWalletExchangeRates();
    if (fiatCurrency !== 'OFF') {
      void fetchWalletExchangeRates().then((res) => { if (res) exchangeRates = res; });
    }

    void refreshStorageStatus();
    void loadWalletListAndSnapshot(selectedWalletId);

    return () => {
      window.removeEventListener('hashchange', onHashChange);
      if (isFramed) window.removeEventListener('message', onParentMessage);
    };
  });

  onDestroy(() => {
    unsubscribeSnapshots?.();
    void walletTopLevelApi.setActive(selectedWalletId, false).catch(() => undefined);
  });
</script>

<svelte:window on:click={handleWindowClick} on:keydown={handleWindowKeydown} />

<main class="shell">
  <header class="topbar">
    <div class="brand">
      <img src="./iris-wallet-icon.svg" alt="Iris Wallet" />
      <div class="wallet-select-wrap" bind:this={walletMenuEl}>
        <button
          type="button"
          class="wallet-menu-btn"
          aria-label="Active wallet"
          aria-haspopup="menu"
          aria-expanded={walletMenuOpen}
          data-testid="wallet-selector"
          data-wallet-id={selectedWalletId}
          on:click|stopPropagation={() => walletMenuOpen = !walletMenuOpen}
        >
          <span class="wallet-menu-label">{activeWalletLabel}</span>
          <span class="wallet-menu-caret" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 20 20" fill="currentColor">
              <path fill-rule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clip-rule="evenodd"/>
            </svg>
          </span>
        </button>

        {#if walletMenuOpen}
          <div class="wallet-popover" role="menu" data-testid="wallet-menu">
            {#each menuWallets as w (w.id)}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={w.id === selectedWalletId}
                class="wallet-popover-item"
                class:active={w.id === selectedWalletId}
                data-testid="wallet-option"
                data-wallet-id={w.id}
                on:click={() => void switchWallet(w.id)}
              >
                <span class="wallet-popover-main">
                  <span class="wallet-popover-name">
                    {w.name}{w.backend === 'nwc' ? ' (NWC)' : w.kind === 'routing' ? ' (Routing)' : ''}
                  </span>
                  {#if w.spendableBits !== undefined}
                    <span class="wallet-popover-sub">{formatSats(w.spendableBits)} sats</span>
                  {/if}
                </span>
                {#if w.id === selectedWalletId}
                  <span class="wallet-popover-check" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor">
                      <path fill-rule="evenodd" d="M16.704 4.153a.75.75 0 01.143 1.052l-8 10.5a.75.75 0 01-1.127.075l-4.5-4.5a.75.75 0 011.06-1.06l3.894 3.893 7.48-9.817a.75.75 0 011.05-.143z" clip-rule="evenodd"/>
                    </svg>
                  </span>
                {/if}
              </button>
            {/each}

            <div class="wallet-popover-divider"></div>

            {#if isFramed}
              <a
                href={manageWalletsDeepLink}
                target="_blank"
                rel="noopener noreferrer"
                class="wallet-popover-action"
                data-testid="wallet-menu-manage-external"
                on:click={() => walletMenuOpen = false}
              >
                Manage wallets ↗
              </a>
            {:else}
              <button
                type="button"
                class="wallet-popover-action"
                data-testid="wallet-menu-add"
                on:click={() => openAddWalletModal('cashu')}
              >
                <svg width="15" height="15" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                  <path d="M10.75 4.75a.75.75 0 00-1.5 0v4.5h-4.5a.75.75 0 000 1.5h4.5v4.5a.75.75 0 001.5 0v-4.5h4.5a.75.75 0 000-1.5h-4.5v-4.5z"/>
                </svg>
                Add or connect wallet
              </button>
              <button
                type="button"
                class="wallet-popover-action"
                data-testid="wallet-menu-settings"
                on:click={openSettingsModal}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v9.8z"/>
                </svg>
                Backup &amp; settings
              </button>
            {/if}
          </div>
        {/if}
      </div>
    </div>

    <div class="topbar-actions">
      <button
        type="button"
        class="icon-btn"
        aria-label="Refresh wallet"
        data-testid="wallet-refresh"
        disabled={refreshing}
        on:click={() => void loadWalletListAndSnapshot(selectedWalletId)}
      >
        <svg class:spin={refreshing} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>
        </svg>
      </button>
      {#if isFramed}
        <a
          href={backupDeepLink}
          target="_blank"
          rel="noopener noreferrer"
          class="btn btn-secondary btn-sm"
          style="text-decoration: none;"
          data-testid="embed-manage-link"
        >
          Back up ↗
        </a>
      {:else}
        <button
          type="button"
          class="icon-btn"
          aria-label="Wallet settings and backup"
          data-testid="wallet-settings-btn"
          on:click={openSettingsModal}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path fill-rule="evenodd" d="M11.078 2.25c-.917 0-1.699.663-1.85 1.567L9.05 4.889c-.02.12-.115.26-.297.348a7.493 7.493 0 00-.986.57c-.166.115-.334.126-.45.083L6.3 5.508a1.875 1.875 0 00-2.282.819l-.922 1.597a1.875 1.875 0 00.432 2.385l.84.692c.095.078.17.229.154.43a7.598 7.598 0 000 1.139c.015.2-.059.352-.153.43l-.841.692a1.875 1.875 0 00-.432 2.385l.922 1.597a1.875 1.875 0 002.282.818l1.019-.382c.115-.043.283-.031.45.082.312.214.641.405.985.57.182.088.277.228.297.35l.178 1.071c.151.904.933 1.567 1.85 1.567h1.844c.916 0 1.699-.663 1.85-1.567l.178-1.072c.02-.12.114-.26.297-.349.344-.165.673-.356.985-.57.167-.114.335-.125.45-.082l1.02.382a1.875 1.875 0 002.28-.819l.923-1.597a1.875 1.875 0 00-.432-2.385l-.84-.692c-.095-.078-.17-.229-.154-.43a7.614 7.614 0 000-1.139c-.016-.2.059-.352.153-.43l.84-.692c.708-.582.891-1.59.433-2.385l-.922-1.597a1.875 1.875 0 00-2.282-.818l-1.02.382c-.114.043-.282.031-.449-.083a7.49 7.49 0 00-.985-.57c-.183-.087-.277-.227-.297-.348l-.179-1.072a1.875 1.875 0 00-1.85-1.567h-1.843zM12 15.75a3.75 3.75 0 100-7.5 3.75 3.75 0 000 7.5z" clip-rule="evenodd"/>
          </svg>
        </button>
      {/if}
    </div>
  </header>

  <section class="hero" aria-label="Wallet balance">
    <div class="hero-meta">
      {#if isNwcActive}
        <span class="badge routing" data-testid="wallet-nwc-badge">NWC Lightning</span>
        {#if nwcRelayHost}
          <span class="badge">{nwcRelayHost}</span>
        {/if}
      {:else}
        {#if activeWalletSummary?.kind === 'routing'}
          <span class="badge routing">Routing pocket</span>
        {/if}
        {#if activeMint}
          <button
            type="button"
            class="badge badge-btn active-mint-pill"
            data-testid="active-mint-badge"
            title="Active mint for Lightning deposits — click to manage mints"
            on:click={() => activeTab = 'mints'}
          >
            <span class="mint-dot active" aria-hidden="true"></span>
            {activeMint.name}
          </button>
        {:else if trustedMints.length > 0}
          <span class="badge">{trustedMints.length} {trustedMints.length === 1 ? 'mint' : 'mints'}</span>
        {/if}
        {#if persistedStorage === false && (snapshot.history.length > 0 || snapshot.spendableBits > 0)}
          {#if isFramed}
            <a href={backupDeepLink} target="_blank" rel="noopener noreferrer" class="badge warn" style="text-decoration: none;">
              Back up wallet
            </a>
          {:else}
            <button type="button" class="badge warn badge-btn" on:click={openSettingsModal}>
              Back up wallet
            </button>
          {/if}
        {/if}
      {/if}
    </div>

    <p class="balance-value" data-testid="wallet-balance" data-unit="sat">
      {loading ? '—' : formatSats(snapshot.spendableBits)}<span class="balance-unit">sats</span>
    </p>
    {#if fiatEquivalent}
      <p class="balance-sub" data-testid="wallet-fiat-balance">{fiatEquivalent}</p>
    {/if}
    {#if snapshot.reservedBits > 0}
      <p class="balance-sub">{formatSats(snapshot.reservedBits)} sats pending</p>
    {/if}

    <div class="actions">
      <button type="button" class="btn btn-primary" data-testid="wallet-receive" on:click={openReceive}>
        ↓ Receive
      </button>
      <button type="button" class="btn btn-primary" data-testid="wallet-send" on:click={openSend}>
        Send ↑
      </button>
    </div>
  </section>

  {#if notice}
    <div class={`notice ${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'} data-testid="wallet-notice">
      <span>{notice.text}</span>
      <button type="button" class="btn btn-secondary btn-sm" aria-label="Dismiss" on:click={() => notice = null}>×</button>
    </div>
  {/if}

  {#if !isNwcActive}
    <nav class="tabs" aria-label="Wallet sections">
      <button type="button" class="tab" class:active={activeTab === 'activity'} data-testid="wallet-tab-activity" on:click={() => activeTab = 'activity'}>
        Activity
      </button>
      <button type="button" class="tab" class:active={activeTab === 'mints'} data-testid="wallet-tab-mints" on:click={() => activeTab = 'mints'}>
        Mints
      </button>
    </nav>
  {/if}

  {#if activeTab === 'activity' || isNwcActive}
    {#if snapshot.history.length === 0}
      <div class="empty">
        {#if isNwcActive}
          No Lightning activity yet. Use Receive or Send to pay Lightning invoices.
        {:else}
          Nothing here yet. Choose Receive to add money.
        {/if}
      </div>
    {:else}
      <div class="list" data-testid="wallet-history-list">
        {#each snapshot.history as item (item.id)}
          <div class="row">
            <div class="row-main">
              <span class="row-title">
                {item.kind === 'mint' ? 'Added from Lightning' : item.kind === 'melt' ? 'Lightning payment' : item.kind === 'receive' ? 'Received' : 'Sent'}
              </span>
              <span class="row-sub">
                {mintHost(item.mintUrl)} · {item.state} · {formatTime(item.createdAt)}
              </span>
            </div>
            <div class="row-end">
              <span class={item.kind === 'mint' || item.kind === 'receive' ? 'amount-pos' : 'amount-neg'}>
                {item.kind === 'mint' || item.kind === 'receive' ? '+' : '−'}{formatSats(item.amountBits)}
              </span>
              {#if item.operationId && item.kind === 'send' && (item.state === 'pending' || item.state === 'prepared')}
                <button type="button" class="btn btn-secondary btn-sm" on:click={() => void reclaimOrCancel(item.operationId!, 'send')}>Take back</button>
              {:else if item.operationId && (item.kind === 'mint' || item.kind === 'melt') && (item.state === 'pending' || item.state === 'prepared')}
                <button type="button" class="btn btn-secondary btn-sm" on:click={() => void refreshOperation(item.operationId!, item.kind === 'mint' ? 'mint' : 'melt')}>Refresh</button>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  {:else if activeTab === 'mints'}
    <div class="card">
      <h2 class="card-title">Add Cashu mint</h2>
      <form class="inline-form" on:submit|preventDefault={() => void addMint()}>
        <input
          class="input"
          type="url"
          placeholder="https://mint.example.com"
          data-testid="mint-url-input"
          bind:value={newMintUrl}
          required
        />
        <button type="submit" class="btn btn-primary" data-testid="mint-add-submit" disabled={mintBusy}>
          {mintBusy ? 'Adding…' : 'Add'}
        </button>
      </form>
    </div>

    {#if snapshot.mints.length > 0}
      <div class="list" data-testid="wallet-mints-list">
        {#each snapshot.mints as mint (mint.url)}
          {@const bal = snapshot.balances.find((b) => b.mintUrl === mint.url)}
          {@const totalBits = bal?.totalBits ?? 0}
          {@const isActiveMint = mint.trusted && activeMintUrl === mint.url}
          <div class="row row-stack" class:mint-row-active={isActiveMint} data-testid="wallet-mint-row" data-mint-url={mint.url}>
            <div class="row-top">
              <button
                type="button"
                class="mint-select-btn"
                data-testid="mint-select-active"
                aria-pressed={isActiveMint}
                disabled={!mint.trusted}
                title={mint.trusted ? (isActiveMint ? 'Active mint' : 'Set as active mint') : 'Trust this mint to set it active'}
                on:click={() => selectActiveMint(mint.url)}
              >
                <span class="mint-dot" class:active={isActiveMint} class:muted={!mint.trusted} aria-hidden="true"></span>
                <span class="row-main">
                  <span class="mint-title-line">
                    <span class="row-title">{mint.name}</span>
                    {#if isActiveMint}
                      <span class="badge routing" data-testid="wallet-mint-active">Active</span>
                    {/if}
                    {#if !mint.trusted}
                      <span class="badge warn" data-testid="wallet-mint-untrusted">Untrusted</span>
                    {/if}
                    {#if mint.depositsDisabled}
                      <span class="badge danger" data-testid="wallet-mint-disabled">Deposits off</span>
                    {/if}
                  </span>
                  <span class="row-sub">{mintHost(mint.url)} · {formatSats(bal?.spendableBits ?? 0)} sats</span>
                </span>
              </button>
              <div class="row-end">
                {#if !mint.trusted}
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-testid="mint-trust-btn"
                    disabled={mintBusy}
                    on:click={() => void toggleMintTrust(mint.url, true)}
                  >
                    Trust
                  </button>
                {/if}
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  on:click={() => { reviewRequest = { url: mint.url, name: mint.name, nonce: ++reviewNonce }; }}
                >
                  Review
                </button>
                <button
                  type="button"
                  class="btn btn-danger btn-sm"
                  data-testid="mint-remove-btn"
                  disabled={mintBusy}
                  on:click={() => requestRemoveMint(mint, totalBits)}
                >
                  Remove
                </button>
              </div>
            </div>
            {#if mint.depositsDisabled && mint.motd}
              <span class="mint-motd" data-testid="wallet-mint-motd">{mint.motd}</span>
            {/if}
          </div>
        {/each}
      </div>
    {/if}

    <DiscoverMints
      existingMintUrls={snapshot.mints.map((m) => m.url)}
      onAddMint={(url) => addMint(url)}
      onNotice={(kind, text) => setNotice(kind, text)}
      {reviewRequest}
    />
  {/if}
</main>

{#if !isFramed && settingsOpen}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="modal-backdrop" on:click|self={() => !manageBusy && !backupBusy && !restoringMintUrl && (settingsOpen = false)}>
    <div class="modal" role="dialog" aria-label="Wallet settings and backup" data-testid="wallet-settings-modal">
      <div class="modal-header">
        <h2>Settings &amp; Backup</h2>
        <button type="button" class="icon-btn" aria-label="Close" disabled={manageBusy || backupBusy || Boolean(restoringMintUrl)} on:click={() => settingsOpen = false}>×</button>
      </div>

      {#if settingsNotice}
        <div
          class={`notice ${settingsNotice.tone}`}
          role={settingsNotice.tone === 'error' ? 'alert' : 'status'}
          data-testid="settings-notice"
        >
          <span>{settingsNotice.text}</span>
        </div>
      {/if}

      {#if isNwcActive}
        <div class="modal-section" data-testid="nwc-connected-section">
          <h3>Connected NWC wallet — {snapshot.walletName}</h3>
          <p class="card-copy">
            Connected via Nostr Wallet Connect ({nwcRelayHost}). Funds and recovery keys stay on your Lightning wallet provider; the connection secret stays isolated on <code>wallet.iris.to</code>.
          </p>
          {#if nwcLud16}
            <p class="card-copy">Lightning address: <code>{nwcLud16}</code></p>
          {/if}
          {#if nwcMethods.length > 0}
            <div class="mint-meta">
              {#each nwcMethods as method (method)}
                <span class="badge">{method}</span>
              {/each}
            </div>
          {/if}
        </div>
      {:else}
        <div class="modal-section" data-testid="backup-section">
          <h3>Recovery phrase — {snapshot.walletName}</h3>
          <p class="card-copy">
            Cashu keys stay in this browser on <code>wallet.iris.to</code> and are shared securely with Iris apps without exposing seeds. Save this phrase to restore proofs from your mints (NUT-13).
          </p>
          <div class="actions" style="justify-content: flex-start; margin-top: 0;">
            {#if !backupSecret}
              <button type="button" class="btn btn-secondary btn-sm" data-testid="backup-reveal" disabled={backupBusy} on:click={() => void revealBackup()}>
                {backupBusy ? 'Loading…' : 'Reveal recovery phrase'}
              </button>
            {:else}
              <button type="button" class="btn btn-secondary btn-sm" on:click={() => backupSecret = null}>Hide secret</button>
            {/if}
            {#if persistedStorage !== true}
              <button type="button" class="btn btn-secondary btn-sm" on:click={() => void requestPersistence()}>
                Request persistent storage
              </button>
            {/if}
          </div>

          {#if backupSecret}
            {#if backupSecret.mnemonic}
              <div class="field">
                <label for="backup-mnemonic">12-word recovery phrase</label>
                <textarea id="backup-mnemonic" class="textarea" data-testid="backup-mnemonic" readonly value={backupSecret.mnemonic}></textarea>
                <div>
                  <button type="button" class="btn btn-primary btn-sm" on:click={() => void copyText('mnemonic', backupSecret?.mnemonic ?? '')}>
                    {copiedField === 'mnemonic' ? 'Copied phrase' : 'Copy phrase'}
                  </button>
                </div>
              </div>
            {/if}
            <div class="field">
              <label for="backup-seed-hex">Hex seed (64 bytes)</label>
              <textarea id="backup-seed-hex" class="textarea" data-testid="backup-seed-hex" readonly value={backupSecret.seedHex}></textarea>
              <div>
                <button type="button" class="btn btn-secondary btn-sm" on:click={() => void copyText('seed', backupSecret?.seedHex ?? '')}>
                  {copiedField === 'seed' ? 'Copied hex' : 'Copy hex seed'}
                </button>
              </div>
            </div>
          {/if}
        </div>

        <div class="modal-divider"></div>

        <div class="modal-section" data-testid="settings-restore-section">
          <h3>Restore ecash (NUT-13)</h3>
          <p class="card-copy">
            Scan a mint with your recovery phrase to recover unspent ecash after restoring a backup on a new device.
          </p>
          {#if snapshot.mints.length > 0}
            <div class="inline-form">
              <select
                class="select"
                aria-label="Mint to restore from"
                data-testid="settings-restore-mint"
                bind:value={restoreMintSelectUrl}
                disabled={Boolean(restoringMintUrl)}
              >
                {#each snapshot.mints as mint (mint.url)}
                  <option value={mint.url}>{mint.name} ({mintHost(mint.url)})</option>
                {/each}
              </select>
              <button
                type="button"
                class="btn btn-secondary"
                data-testid="settings-restore-submit"
                disabled={Boolean(restoringMintUrl) || !restoreMintSelectUrl}
                on:click={() => void restoreMint(restoreMintSelectUrl)}
              >
                {restoringMintUrl ? 'Scanning…' : 'Restore'}
              </button>
            </div>
          {:else}
            <p class="card-copy">Add a mint in the Mints tab first to scan it with your recovery phrase.</p>
          {/if}
        </div>
      {/if}

      <div class="modal-divider"></div>

      <div class="modal-section">
        <h3>Display currency</h3>
        <select
          class="select"
          aria-label="Fiat display currency"
          data-testid="fiat-currency-select"
          value={fiatCurrency}
          on:change={(e) => selectFiatCurrency(e.currentTarget.value as WalletFiatDisplay)}
        >
          {#each FIAT_CURRENCIES as code (code)}
            <option value={code}>{CURRENCY_LABELS[code]}</option>
          {/each}
          <option value="OFF">Hidden (sats only)</option>
        </select>
      </div>

      <div class="modal-divider"></div>

      <div class="modal-section">
        <h3>Manage active wallet</h3>
        <form class="inline-form" on:submit|preventDefault={() => void renameActiveWallet()}>
          <input class="input" type="text" bind:value={renameInput} aria-label="Wallet name" />
          <button type="submit" class="btn btn-secondary" disabled={manageBusy}>Rename</button>
        </form>
        {#if selectedWalletId !== DEFAULT_SHARED_WALLET_ID}
          <div>
            <button
              type="button"
              class="btn btn-danger btn-sm"
              data-testid={isNwcActive ? 'nwc-disconnect' : 'wallet-delete'}
              disabled={manageBusy || (!isNwcActive && snapshot.totalBits > 0)}
              on:click={() => void deleteActiveWallet()}
            >
              {isNwcActive ? 'Disconnect NWC wallet' : 'Delete empty wallet'}
            </button>
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

{#if !isFramed && addWalletOpen}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="modal-backdrop" on:click|self={() => !manageBusy && (addWalletOpen = false)}>
    <div class="modal" role="dialog" aria-label="Add wallet" data-testid="add-wallet-modal">
      <div class="modal-header">
        <h2>Add wallet</h2>
        <button type="button" class="icon-btn" aria-label="Close" disabled={manageBusy} on:click={() => addWalletOpen = false}>×</button>
      </div>

      <div class="seg seg-3">
        <button type="button" class:active={addWalletMode === 'cashu'} data-testid="add-wallet-tab-cashu" on:click={() => { addWalletMode = 'cashu'; addWalletError = ''; }}>
          New Cashu
        </button>
        <button type="button" class:active={addWalletMode === 'nwc'} data-testid="add-wallet-tab-nwc" on:click={() => { addWalletMode = 'nwc'; addWalletError = ''; }}>
          Connect NWC
        </button>
        <button type="button" class:active={addWalletMode === 'import'} data-testid="add-wallet-tab-import" on:click={() => { addWalletMode = 'import'; addWalletError = ''; }}>
          Restore seed
        </button>
      </div>

      {#if addWalletError}
        <div class="notice error" role="alert" data-testid="add-wallet-error">{addWalletError}</div>
      {/if}

      {#if addWalletMode === 'cashu'}
        <p class="card-copy">
          Keep separate Cashu wallets side by side — for example a capped Routing Pocket for future FIPS, Hashtree, or Nostr paid routing.
        </p>
        <form class="list" on:submit|preventDefault={() => void createNewWallet()}>
          <div class="inline-form">
            <input class="input" type="text" placeholder="Wallet name (e.g. Routing Pocket)" data-testid="create-wallet-name" bind:value={newWalletName} />
            <select class="select" style="width: auto;" data-testid="create-wallet-kind" bind:value={newWalletKind}>
              <option value="custom">Custom</option>
              <option value="routing">Routing pocket</option>
              <option value="main">Savings</option>
            </select>
          </div>
          <button type="submit" class="btn btn-primary" data-testid="create-wallet-submit" disabled={manageBusy}>
            {manageBusy ? 'Creating…' : 'Create Cashu wallet'}
          </button>
        </form>
      {:else if addWalletMode === 'nwc'}
        <div class="list" data-testid="connect-nwc-section">
          <p class="card-copy">
            Paste a Nostr Wallet Connect URI (Alby Hub, Coinos, Primal, self-hosted node) to pay and receive Lightning across Iris apps without moving funds into Cashu.
          </p>
          <form class="list" on:submit|preventDefault={() => void connectNwcWallet()}>
            <input class="input" type="text" placeholder="Wallet name (optional, e.g. Alby Hub)" data-testid="nwc-wallet-name" bind:value={nwcWalletName} />
            <input
              class="input"
              type="password"
              autocomplete="off"
              placeholder="nostr+walletconnect://..."
              data-testid="nwc-wallet-uri"
              bind:value={nwcUriInput}
              required
            />
            <button type="submit" class="btn btn-primary" data-testid="nwc-wallet-submit" disabled={manageBusy || !nwcUriInput.trim()}>
              {manageBusy ? 'Connecting…' : 'Connect NWC wallet'}
            </button>
          </form>
        </div>
      {:else}
        <p class="card-copy">
          Import an existing 12/24-word recovery phrase or 64-byte hex seed, then restore proofs from your mints (NUT-13).
        </p>
        <form class="list" on:submit|preventDefault={() => void importExistingWallet()}>
          <input class="input" type="text" placeholder="Wallet label" data-testid="import-wallet-name" bind:value={importWalletName} />
          <textarea
            class="textarea"
            placeholder="Paste 12/24-word recovery phrase or 128-character hex seed"
            data-testid="import-wallet-secret"
            bind:value={importSecret}
          ></textarea>
          <button type="submit" class="btn btn-primary" data-testid="import-wallet-submit" disabled={manageBusy || !importSecret.trim()}>
            {manageBusy ? 'Importing…' : 'Import wallet'}
          </button>
        </form>
      {/if}
    </div>
  </div>
{/if}

{#if removeMintTarget}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="modal-backdrop" on:click|self={() => !mintBusy && (removeMintTarget = null)}>
    <div class="modal" role="dialog" aria-label="Remove mint" data-testid="remove-mint-modal">
      <div class="modal-header">
        <h2>Remove {removeMintTarget.name}?</h2>
        <button type="button" class="icon-btn" aria-label="Close" disabled={mintBusy} on:click={() => removeMintTarget = null}>×</button>
      </div>
      <p class="card-copy">
        This mint still holds <strong>{formatSats(removeMintTarget.totalBits)} sats</strong>.
        {#if removeMintTarget.trusted}
          Untrusting removes it from deposits and auto-payments while keeping your ecash so you can cash out.
        {/if}
        Removing it deletes its local proofs from this browser (you can restore later with your recovery phrase if the mint is online).
      </p>
      <div class="list">
        {#if removeMintTarget.trusted}
          <button
            type="button"
            class="btn btn-primary"
            data-testid="remove-mint-untrust"
            disabled={mintBusy}
            on:click={() => removeMintTarget && void toggleMintTrust(removeMintTarget.url, false)}
          >
            Untrust mint (keep {formatSats(removeMintTarget.totalBits)} sats)
          </button>
        {/if}
        <button
          type="button"
          class="btn btn-danger"
          data-testid="remove-mint-discard"
          disabled={mintBusy}
          on:click={() => removeMintTarget && void removeMint(removeMintTarget.url, true)}
        >
          Remove &amp; discard proofs
        </button>
        <button
          type="button"
          class="btn btn-secondary"
          disabled={mintBusy}
          on:click={() => removeMintTarget = null}
        >
          Cancel
        </button>
      </div>
    </div>
  </div>
{/if}

{#if receiveOpen}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="modal-backdrop" on:click|self={() => receiveOpen = false}>
    <div class="modal" role="dialog" aria-label="Receive sats" data-testid="receive-modal">
      <div class="modal-header">
        <h2>Receive</h2>
        <button type="button" class="icon-btn" aria-label="Close" on:click={() => receiveOpen = false}>×</button>
      </div>

      {#if !isNwcActive}
        <div class="seg">
          <button type="button" class:active={receiveMode === 'ecash'} data-testid="receive-ecash-tab" on:click={() => { receiveMode = 'ecash'; receiveNotice = null; }}>
            Payment code
          </button>
          <button type="button" class:active={receiveMode === 'lightning'} data-testid="receive-lightning-tab" on:click={() => { receiveMode = 'lightning'; receiveNotice = null; }}>
            Lightning
          </button>
        </div>
      {/if}

      {#if receiveMode === 'ecash'}
        {#if receivePreview}
          <div class="notice info" data-testid="receive-preview">
            <div>
              <strong>{mintHost(receivePreview.mintUrl)}</strong>
              {#if receivePreview.amountBits !== undefined}
                · {formatSats(receivePreview.amountBits)} sats
              {/if}
              {#if receivePreview.memo}
                <div class="row-sub">“{receivePreview.memo}”</div>
              {/if}
              {#if !receivePreview.trusted}
                <div class="row-sub" style="color: var(--warn);">You haven’t used this mint before. Receiving the money adds it to your mints.</div>
              {/if}
            </div>
          </div>
          {#if receivePreviewError}
            <div class="notice error" role="alert" data-testid="receive-error">{receivePreviewError}</div>
          {/if}
          {#if receiveBusy}
            <p class="row-sub" role="status">Adding the money to your wallet…</p>
          {:else}
            {#if receivePreviewError !== USED_CODE && receivePreviewError !== HERE_CODE}
              <button type="button" class="btn btn-primary" data-testid="receive-ecash-submit" on:click={() => void submitReceiveToken(true)}>
                {receivePreview.trusted ? 'Try again' : 'Add mint and receive'}
              </button>
            {/if}
            <button type="button" class="btn btn-secondary" data-testid="receive-ecash-other" on:click={() => void inspectReceiveToken('')}>Use another code</button>
          {/if}
        {:else}
          <div class="field">
            <label for="receive-token-input">Payment code (Cashu token)</label>
            <textarea
              id="receive-token-input"
              class="textarea"
              data-testid="receive-ecash-input"
              placeholder="Paste it here"
              value={receiveTokenInput}
              on:input={(e) => void inspectReceiveToken(e.currentTarget.value)}
            ></textarea>
          </div>

          <div class="actions" style="justify-content: flex-start; margin-top: 0;">
            <button type="button" class="btn btn-secondary btn-sm" data-testid="receive-ecash-paste" on:click={() => void pasteReceiveToken()}>
              Paste
            </button>
          </div>
          {#if receivePreviewError}
            <div class="notice error" role="alert" data-testid="receive-error">{receivePreviewError}</div>
          {:else}
            <p class="row-sub">The money goes straight into your wallet.</p>
          {/if}
        {/if}
      {:else if receiveInvoice}
        {#if receiveQr}
          <div class="qr-box"><img src={receiveQr} alt="Lightning invoice QR code" /></div>
        {/if}
        <details>
          <summary>Show as text</summary>
          <textarea class="textarea" data-testid="receive-lightning-invoice" readonly value={receiveInvoice.invoice}></textarea>
        </details>
        {#if receiveNotice}
          <div
            class={`notice ${receiveNotice.tone}`}
            role={receiveNotice.tone === 'error' ? 'alert' : 'status'}
            data-testid={receiveNotice.tone === 'error' ? 'receive-error' : 'receive-status'}
          >
            {receiveNotice.text}
          </div>
        {/if}
        <div class="actions" style="justify-content: space-between;">
          <button type="button" class="btn btn-secondary" on:click={() => void copyText('invoice', receiveInvoice?.invoice ?? '')}>
            {copiedField === 'invoice' ? 'Copied' : 'Copy invoice'}
          </button>
          <button type="button" class="btn btn-primary" data-testid="receive-lightning-check" disabled={receiveBusy} on:click={() => void refreshReceiveInvoice()}>
            {receiveBusy ? 'Checking…' : 'Check payment'}
          </button>
        </div>
      {:else}
        {#if !isNwcActive && trustedMints.length === 0}
          <div class="notice info" data-testid="receive-needs-mint">First choose a mint, the service that keeps the money until you spend it.</div>
          <button type="button" class="btn btn-primary" data-testid="receive-choose-mint" on:click={() => { receiveOpen = false; activeTab = 'mints'; }}>Choose a mint</button>
        {:else if isNwcActive && !nwcCanMakeInvoice}
          <div class="notice info">This NWC connection does not permit creating invoices (<code>make_invoice</code>).</div>
        {:else}
          {#if !isNwcActive}
            <div class="field">
              <label for="receive-mint">Mint</label>
              <select
                id="receive-mint"
                class="select"
                data-testid="receive-lightning-mint"
                bind:value={receiveMintUrl}
                on:change={() => {
                  receiveNotice = null;
                  const picked = trustedMints.find((m) => m.url === receiveMintUrl);
                  if (picked && !picked.depositsDisabled) selectActiveMint(picked.url);
                }}
              >
                {#each trustedMints as mint (mint.url)}
                  <option value={mint.url}>
                    {mint.name} ({mintHost(mint.url)}){mint.depositsDisabled ? ' — deposits off' : ''}
                  </option>
                {/each}
              </select>
            </div>
          {/if}
          <div class="field">
            <label for="receive-amount">Amount (sats)</label>
            <input
              id="receive-amount"
              class="input"
              data-testid="receive-lightning-amount"
              type="number"
              min="1"
              step="1"
              bind:value={receiveAmount}
              on:input={() => { receiveNotice = null; }}
            />
          </div>
          {#if receiveNotice}
            <div
              class={`notice ${receiveNotice.tone}`}
              role={receiveNotice.tone === 'error' ? 'alert' : 'status'}
              data-testid={receiveNotice.tone === 'error' ? 'receive-error' : 'receive-status'}
            >
              {receiveNotice.text}
            </div>
          {:else if !isNwcActive && selectedReceiveMint?.depositsDisabled}
            <div class="notice error" role="alert" data-testid="receive-mint-disabled-warning">
              {selectedReceiveMint.motd
                ? `Lightning deposits are disabled on this mint: ${selectedReceiveMint.motd}`
                : 'Lightning deposits are disabled on this mint.'}
            </div>
          {/if}
          <button type="button" class="btn btn-primary" data-testid="receive-lightning-submit" disabled={receiveBusy} on:click={() => void createLightningReceive()}>
            {receiveBusy ? 'Creating…' : 'Create invoice'}
          </button>
        {/if}
      {/if}
    </div>
  </div>
{/if}

{#if sendOpen}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="modal-backdrop" on:click|self={closeSend}>
    <div class="modal" role="dialog" aria-label="Send sats" data-testid="send-modal">
      <div class="modal-header">
        <h2>Send</h2>
        <button type="button" class="icon-btn" aria-label="Close" on:click={closeSend}>×</button>
      </div>

      {#if !isNwcActive}
        <div class="seg">
          <button type="button" class:active={sendMode === 'ecash'} data-testid="send-ecash-tab" on:click={() => { sendMode = 'ecash'; sendError = ''; }}>
            Payment code
          </button>
          <button type="button" class:active={sendMode === 'lightning'} data-testid="send-lightning-tab" on:click={() => { sendMode = 'lightning'; sendError = ''; }}>
            Lightning
          </button>
        </div>
      {/if}

      {#if sendMode === 'ecash'}
        {#if sentToken}
          {#if sentTokenQr}
            <div class="qr-box"><img src={sentTokenQr} alt="Payment code" /></div>
          {/if}
          <details>
            <summary>Show as text</summary>
            <textarea class="textarea" data-testid="send-ecash-token" readonly value={sentToken.token}></textarea>
          </details>
          {#if sendError}
            <div class="notice error" role="alert" data-testid="send-error">{sendError}</div>
          {/if}
          <div class="actions" style="justify-content: space-between;">
            <button type="button" class="btn btn-primary" on:click={() => void copyText('token', sentToken?.token ?? '')}>
              {copiedField === 'token' ? 'Copied' : 'Copy code'}
            </button>
            <button type="button" class="btn btn-secondary" on:click={closeSend}>Done</button>
          </div>
        {:else}
          <div class="field">
            <label for="send-mint">Take it from</label>
            <select id="send-mint" class="select" bind:value={sendMintUrl}>
              <option value="">Automatic ({formatSats(snapshot.spendableBits)} sats available)</option>
              {#each snapshot.balances.filter((b) => b.spendableBits > 0) as bal (bal.mintUrl)}
                <option value={bal.mintUrl}>{mintHost(bal.mintUrl)} ({formatSats(bal.spendableBits)} sats)</option>
              {/each}
            </select>
          </div>
          <div class="field">
            <label for="send-amount">Amount (sats)</label>
            <input id="send-amount" class="input" data-testid="send-ecash-amount" type="number" min="1" step="1" bind:value={sendAmount} on:input={() => { sendError = ''; }} />
          </div>
          <div class="field">
            <label for="send-memo">Memo (optional)</label>
            <input id="send-memo" class="input" type="text" placeholder="Note" bind:value={sendMemo} />
          </div>
          {#if sendError}
            <div class="notice error" role="alert" data-testid="send-error">{sendError}</div>
          {/if}
          <button type="button" class="btn btn-primary" data-testid="send-ecash-submit" disabled={sendBusy || snapshot.spendableBits <= 0} on:click={() => void submitSendToken()}>
            {sendBusy ? 'Creating code…' : 'Create payment code'}
          </button>
        {/if}
      {:else}
        {#if sendInvoiceBits === null}
          <div class="field">
            <label for="send-invoice">Lightning invoice</label>
            <textarea
              id="send-invoice"
              class="textarea"
              data-testid="send-lightning-input"
              placeholder="Paste it here"
              value={sendInvoiceInput}
              on:input={(e) => handleInvoiceInput(e.currentTarget.value)}
            ></textarea>
          </div>
          <p class="row-sub" role={sendInvoiceInput.trim() ? 'alert' : undefined}>
            {sendInvoiceInput.trim() ? 'This is not a whole Lightning invoice with an amount in sats. Check that you copied all of it.' : 'You see the amount and the fee before you pay.'}
          </p>
        {/if}

        {#if sendInvoiceBits !== null}
          <div class="notice info">Invoice amount: <strong>{formatSats(sendInvoiceBits)} sats</strong></div>
        {/if}

        {#if sendQuote}
          <div class="notice info" data-testid="send-lightning-quote">
            {#if isNwcActive}
              NWC: <strong>{nwcRelayHost || mintHost(sendQuote.mintUrl)}</strong> · Amount: <strong>{formatSats(sendQuote.amountBits)} sats</strong>
            {:else}
              Mint: <strong>{mintHost(sendQuote.mintUrl)}</strong> · Fee reserve: <strong>{formatSats(sendQuote.feeBits)} sats</strong> · Total: <strong>{formatSats(sendQuote.totalBits)} sats</strong>
            {/if}
          </div>
          {#if sendError}
            <div class="notice error" role="alert" data-testid="send-error">{sendError}</div>
          {/if}
          <button type="button" class="btn btn-accent" data-testid="send-lightning-pay" disabled={sendBusy} on:click={() => void executeLightningSend()}>
            {sendBusy ? 'Paying…' : `Pay ${formatSats(sendQuote.totalBits)} sats`}
          </button>
        {:else}
          {#if sendError}
            <div class="notice error" role="alert" data-testid="send-error">{sendError}</div>
          {/if}
          {#if sendBusy}
            <p class="row-sub" role="status">Looking up the fee…</p>
          {:else if sendInvoiceBits !== null}
            <button type="button" class="btn btn-primary" data-testid="send-lightning-prepare" on:click={() => void prepareLightningSend()}>Try again</button>
          {/if}
        {/if}
        {#if sendInvoiceBits !== null && !sendBusy}
          <button type="button" class="btn btn-secondary" data-testid="send-lightning-other" on:click={() => handleInvoiceInput('')}>Use another invoice</button>
        {/if}
      {/if}
    </div>
  </div>
{/if}
