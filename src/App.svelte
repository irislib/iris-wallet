<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { parseBolt11Millisats } from '@iris/nostr-content/bolt11';
  import {
    DEFAULT_SHARED_WALLET_ALLOWED_ORIGINS,
    DEFAULT_SHARED_WALLET_ID,
    getSharedWalletBackupUrl,
    normalizeSharedWalletId,
    normalizeSharedWalletOrigin,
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
  import DiscoverMints from './components/DiscoverMints.svelte';

  export let embedded = false;

  const isFramed = embedded || (typeof window !== 'undefined' && window.top !== window.self);
  const allowedParentOrigins = new Set(DEFAULT_SHARED_WALLET_ALLOWED_ORIGINS.map(normalizeSharedWalletOrigin));

  function resolveParentOrigin(): string | null {
    if (!isFramed || typeof document === 'undefined' || !document.referrer) return null;
    try {
      const origin = normalizeSharedWalletOrigin(document.referrer);
      return allowedParentOrigins.has(origin) ? origin : null;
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
  let activeTab: 'activity' | 'mints' | 'backup' = 'activity';
  let loading = true;
  let refreshing = false;
  let notice: { tone: 'info' | 'ok' | 'error'; text: string } | null = null;
  let persistedStorage: boolean | null = null;

  // Receive modal state
  let receiveOpen = false;
  let receiveMode: 'ecash' | 'lightning' = 'ecash';
  let receiveTokenInput = '';
  let receivePreview: WalletTokenPreview | null = null;
  let receivePreviewError = '';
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
  let sentToken: WalletTokenResult | null = null;
  let sentTokenQr = '';
  let sendInvoiceInput = '';
  let sendInvoiceBits: number | null = null;
  let sendQuote: WalletPaymentQuote | null = null;
  let sendIntentId = '';

  // Mints state
  let newMintUrl = '';
  let mintBusy = false;
  let restoringMintUrl = '';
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
  $: if (!receiveMintUrl && trustedMints.length > 0) receiveMintUrl = trustedMints[0].url;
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
      setNotice('error', 'Clipboard write failed. Select and copy manually.');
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
        setNotice(
          persistedStorage ? 'ok' : 'info',
          persistedStorage
            ? 'Browser granted persistent storage for your wallets.'
            : 'Browser declined automatic persistence — keep your recovery phrase backed up.',
        );
      }
    } catch {
      setNotice('error', 'Unable to request persistent storage.');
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
    const prevId = selectedWalletId;
    backupSecret = null;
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
    receiveTokenInput = '';
    receivePreview = null;
    receivePreviewError = '';
    receiveInvoice = null;
    receiveQr = '';
  }

  function openSend(): void {
    sendOpen = true;
    sendMode = isNwcActive ? 'lightning' : 'ecash';
    sentToken = null;
    sentTokenQr = '';
    sendInvoiceInput = '';
    sendInvoiceBits = null;
    sendQuote = null;
    sendIntentId = '';
  }

  async function inspectReceiveToken(raw: string): Promise<void> {
    receiveTokenInput = raw;
    receivePreview = null;
    receivePreviewError = '';
    const trimmed = raw.trim();
    if (!trimmed.startsWith('cashu')) return;
    try {
      receivePreview = await walletTopLevelApi.inspectToken(selectedWalletId, trimmed);
    } catch (error) {
      receivePreviewError = errorText(error);
    }
  }

  async function pasteReceiveToken(): Promise<void> {
    try {
      const text = await navigator.clipboard.readText();
      await inspectReceiveToken(text);
    } catch {
      setNotice('error', 'Clipboard read was denied. Paste the token into the box.');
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
      receivePreviewError = errorText(error);
    } finally {
      receiveBusy = false;
    }
  }

  async function createLightningReceive(): Promise<void> {
    const bits = Math.floor(Number(receiveAmount));
    const targetMint = isNwcActive ? `nwc://${nwcRelayHost || 'nwc'}` : receiveMintUrl;
    if (!targetMint) {
      setNotice('error', 'Add and trust a mint first.');
      return;
    }
    if (!Number.isSafeInteger(bits) || bits <= 0) {
      setNotice('error', 'Enter a positive sat amount.');
      return;
    }
    receiveBusy = true;
    try {
      receiveInvoice = await walletTopLevelApi.createMintInvoice(selectedWalletId, targetMint, bits);
      receiveQr = await renderQrDataUrl(receiveInvoice.invoice.toUpperCase());
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      receiveBusy = false;
    }
  }

  async function refreshReceiveInvoice(): Promise<void> {
    if (!receiveInvoice) return;
    receiveBusy = true;
    try {
      const op = await walletTopLevelApi.refreshMint(selectedWalletId, receiveInvoice.operationId);
      snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId);
      if (op.state === 'finalized') {
        receiveOpen = false;
        setNotice('ok', `Received ${formatSats(op.amountBits)} sats via Lightning.`);
      } else {
        setNotice('info', `Invoice status: ${op.state}.`);
      }
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      receiveBusy = false;
    }
  }

  async function submitSendToken(): Promise<void> {
    const bits = Math.floor(Number(sendAmount));
    if (!Number.isSafeInteger(bits) || bits <= 0) {
      setNotice('error', 'Enter a positive sat amount.');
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
      setNotice('error', errorText(error));
    } finally {
      sendBusy = false;
    }
  }

  function handleInvoiceInput(value: string): void {
    sendInvoiceInput = value;
    sendQuote = null;
    sendIntentId = '';
    const trimmed = value.trim().replace(/^lightning:/i, '');
    const msat = trimmed ? parseBolt11Millisats(trimmed) : null;
    sendInvoiceBits = msat && msat > 0 && msat % 1000 === 0 ? msat / 1000 : null;
  }

  async function prepareLightningSend(): Promise<void> {
    const invoice = sendInvoiceInput.trim().replace(/^lightning:/i, '');
    if (!invoice || !sendInvoiceBits) {
      setNotice('error', 'Paste a valid BOLT-11 Lightning invoice with a sat amount.');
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
      } else {
        snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId);
        sendOpen = false;
        setNotice('ok', `Payment ${res.status}: ${formatSats(res.amountBits)} sats.`);
      }
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      sendBusy = false;
    }
  }

  async function executeLightningSend(): Promise<void> {
    if (!sendIntentId) return;
    sendBusy = true;
    try {
      const res = await walletTopLevelApi.executePayment(selectedWalletId, sendIntentId, 'interactive');
      snapshot = await walletTopLevelApi.getSnapshot(selectedWalletId);
      sendOpen = false;
      setNotice('ok', `Payment ${res.status}: ${formatSats(res.amountBits)} sats (fee ${res.feeBits} sats).`);
    } catch (error) {
      setNotice('error', errorText(error));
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
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      mintBusy = false;
    }
  }

  async function restoreMint(url: string): Promise<void> {
    restoringMintUrl = url;
    try {
      const res = await walletTopLevelApi.restoreMint(selectedWalletId, url);
      snapshot = res.snapshot;
      setNotice('ok', `Restored proofs from ${mintHost(url)}.`);
    } catch (error) {
      setNotice('error', errorText(error));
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
    backupBusy = true;
    try {
      backupSecret = await walletTopLevelApi.exportBackup(selectedWalletId);
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      backupBusy = false;
    }
  }

  async function createNewWallet(): Promise<void> {
    manageBusy = true;
    try {
      const created = await walletTopLevelApi.createWallet({
        name: newWalletName.trim() || undefined,
        kind: newWalletKind,
      });
      newWalletName = '';
      await switchWallet(created.id);
      setNotice('ok', `Created wallet "${created.name}".`);
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      manageBusy = false;
    }
  }

  async function connectNwcWallet(): Promise<void> {
    if (!nwcUriInput.trim()) return;
    manageBusy = true;
    try {
      const connected = await walletTopLevelApi.connectNwcWallet({
        name: nwcWalletName.trim() || undefined,
        uri: nwcUriInput.trim(),
      });
      nwcWalletName = '';
      nwcUriInput = '';
      await switchWallet(connected.id);
      activeTab = 'activity';
      setNotice('ok', `Connected NWC wallet "${connected.name}".`);
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      manageBusy = false;
    }
  }

  async function importExistingWallet(): Promise<void> {
    if (!importSecret.trim()) return;
    manageBusy = true;
    try {
      const imported = await walletTopLevelApi.importWallet({
        name: importWalletName.trim() || 'Restored Wallet',
        kind: importWalletKind,
        secret: importSecret.trim(),
      });
      importWalletName = '';
      importSecret = '';
      await switchWallet(imported.id);
      activeTab = 'mints';
      setNotice('ok', `Imported "${imported.name}". Add your mints and click Restore to recover proofs.`);
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      manageBusy = false;
    }
  }

  async function renameActiveWallet(): Promise<void> {
    if (!renameInput.trim()) return;
    manageBusy = true;
    try {
      await walletTopLevelApi.renameWallet(selectedWalletId, renameInput.trim());
      await loadWalletListAndSnapshot(selectedWalletId);
      setNotice('ok', 'Wallet renamed.');
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      manageBusy = false;
    }
  }

  async function deleteActiveWallet(): Promise<void> {
    if (selectedWalletId === DEFAULT_SHARED_WALLET_ID) return;
    manageBusy = true;
    try {
      const toDelete = selectedWalletId;
      const wasNwc = isNwcActive;
      await walletTopLevelApi.deleteWallet(toDelete);
      backupSecret = null;
      await switchWallet(DEFAULT_SHARED_WALLET_ID);
      setNotice('ok', wasNwc ? 'NWC wallet disconnected.' : 'Wallet deleted.');
    } catch (error) {
      setNotice('error', errorText(error));
    } finally {
      manageBusy = false;
    }
  }

  function applyHashRoute(): void {
    const hash = window.location.hash.replace(/^#\/?/, '').toLowerCase();
    if (!isFramed && (hash === 'backup' || hash === 'wallets')) activeTab = 'backup';
    else if (hash === 'mints') activeTab = 'mints';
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
      if (!allowedParentOrigins.has(origin)) return;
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

<main class="shell">
  <header class="topbar">
    <div class="brand">
      <img src="./iris-wallet-icon.svg" alt="Iris Wallet" />
      <div class="wallet-select-wrap">
        <select
          class="pill-select"
          aria-label="Active wallet"
          data-testid="wallet-selector"
          value={selectedWalletId}
          on:change={(e) => void switchWallet(e.currentTarget.value)}
        >
          {#if wallets.length === 0}
            <option value={DEFAULT_SHARED_WALLET_ID}>Main Wallet</option>
          {:else}
            {#each wallets as w (w.id)}
              <option value={w.id}>
                {w.name}{w.backend === 'nwc' ? ' (NWC)' : w.kind === 'routing' ? ' (Routing)' : ''}
              </option>
            {/each}
          {/if}
        </select>
        <span class="select-caret" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 20 20" fill="currentColor">
            <path fill-rule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clip-rule="evenodd"/>
          </svg>
        </span>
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
          aria-label="Backup and wallets"
          data-testid="wallet-backup-shortcut"
          on:click={() => activeTab = 'backup'}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v9.8z"/>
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
        <span class="badge">{trustedMints.length} {trustedMints.length === 1 ? 'mint' : 'mints'}</span>
        {#if persistedStorage === true}
          <span class="badge ok">Persistent storage</span>
        {:else if persistedStorage === false}
          <span class="badge warn">Back up phrase</span>
        {/if}
      {/if}
    </div>

    <p class="balance-value" data-testid="wallet-balance" data-unit="sat">
      {loading ? '—' : formatSats(snapshot.spendableBits)}<span class="balance-unit">sats</span>
    </p>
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

  <nav class="tabs" aria-label="Wallet sections">
    <button type="button" class="tab" class:active={activeTab === 'activity'} data-testid="wallet-tab-activity" on:click={() => activeTab = 'activity'}>
      Activity
    </button>
    {#if !isNwcActive}
      <button type="button" class="tab" class:active={activeTab === 'mints'} data-testid="wallet-tab-mints" on:click={() => activeTab = 'mints'}>
        Mints
      </button>
    {/if}
    {#if !isFramed}
      <button type="button" class="tab" class:active={activeTab === 'backup'} data-testid="wallet-tab-backup" on:click={() => activeTab = 'backup'}>
        Wallets &amp; Backup
      </button>
    {/if}
  </nav>

  {#if activeTab === 'activity'}
    {#if snapshot.history.length === 0}
      <div class="empty">
        {#if isNwcActive}
          No Lightning activity yet. Use Receive or Send to pay Lightning invoices.
        {:else}
          No wallet activity yet. Add a mint or paste a Cashu token to get started.
        {/if}
      </div>
    {:else}
      <div class="list" data-testid="wallet-history-list">
        {#each snapshot.history as item (item.id)}
          <div class="row">
            <div class="row-main">
              <span class="row-title">
                {item.kind === 'mint' ? 'Lightning receive' : item.kind === 'melt' ? 'Lightning send' : item.kind === 'receive' ? 'Cashu receive' : 'Cashu send'}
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
                <button type="button" class="btn btn-secondary btn-sm" on:click={() => void reclaimOrCancel(item.operationId!, 'send')}>Reclaim</button>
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
          <div class="row">
            <div class="row-main">
              <span class="row-title">{mint.name}</span>
              <span class="row-sub">{mint.url} · {formatSats(bal?.spendableBits ?? 0)} sats</span>
            </div>
            <div class="row-end">
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                on:click={() => { reviewRequest = { url: mint.url, name: mint.name, nonce: ++reviewNonce }; }}
              >
                Review
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                disabled={restoringMintUrl === mint.url}
                on:click={() => void restoreMint(mint.url)}
              >
                {restoringMintUrl === mint.url ? 'Restoring…' : 'Restore'}
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                disabled={mintBusy}
                on:click={() => void toggleMintTrust(mint.url, !mint.trusted)}
              >
                {mint.trusted ? 'Trusted' : 'Trust'}
              </button>
            </div>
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
  {:else if !isFramed}
    {#if isNwcActive}
      <section class="card" data-testid="nwc-connected-section">
        <h2 class="card-title">Connected NWC wallet — {snapshot.walletName}</h2>
        <p class="card-copy">
          Connected via Nostr Wallet Connect ({nwcRelayHost}). Your funds and recovery keys stay on your Lightning wallet provider; the connection secret stays isolated on <code>wallet.iris.to</code>.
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
        <div>
          <button type="button" class="btn btn-danger btn-sm" data-testid="nwc-disconnect" disabled={manageBusy} on:click={() => void deleteActiveWallet()}>
            Disconnect NWC wallet
          </button>
        </div>
      </section>
    {:else}
      <section class="card" data-testid="backup-section">
        <h2 class="card-title">Recovery phrase — {snapshot.walletName}</h2>
        <p class="card-copy">
          Your Cashu wallet keys stay in this browser on <code>wallet.iris.to</code> and are shared securely with Iris apps without exposing seeds. Save this phrase to restore proofs from your mints (NUT-13) if site data is cleared.
        </p>

        <div class="actions" style="justify-content: flex-start;">
          {#if !backupSecret}
            <button type="button" class="btn btn-secondary" data-testid="backup-reveal" disabled={backupBusy} on:click={() => void revealBackup()}>
              {backupBusy ? 'Loading…' : 'Reveal recovery phrase'}
            </button>
          {:else}
            <button type="button" class="btn btn-secondary" on:click={() => backupSecret = null}>Hide secret</button>
          {/if}
          {#if persistedStorage !== true}
            <button type="button" class="btn btn-secondary" on:click={() => void requestPersistence()}>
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
      </section>
    {/if}

    <section class="card" data-testid="connect-nwc-section">
      <h2 class="card-title">Connect Lightning wallet (NWC)</h2>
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
        <div>
          <button type="submit" class="btn btn-primary" data-testid="nwc-wallet-submit" disabled={manageBusy || !nwcUriInput.trim()}>
            {manageBusy ? 'Connecting…' : 'Connect NWC wallet'}
          </button>
        </div>
      </form>
    </section>

    <section class="card">
      <h2 class="card-title">Create separate wallet</h2>
      <p class="card-copy">
        Keep multiple Cashu wallets side by side — for example a separate capped Routing Pocket for future FIPS, Hashtree, or Nostr paid routing.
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
        <div>
          <button type="submit" class="btn btn-accent" data-testid="create-wallet-submit" disabled={manageBusy}>
            Create wallet
          </button>
        </div>
      </form>
    </section>

    <section class="card">
      <h2 class="card-title">Restore or import wallet</h2>
      <form class="list" on:submit|preventDefault={() => void importExistingWallet()}>
        <input class="input" type="text" placeholder="Wallet label" data-testid="import-wallet-name" bind:value={importWalletName} />
        <textarea
          class="textarea"
          placeholder="Paste 12/24-word recovery phrase or 128-character hex seed"
          data-testid="import-wallet-secret"
          bind:value={importSecret}
        ></textarea>
        <div>
          <button type="submit" class="btn btn-secondary" data-testid="import-wallet-submit" disabled={manageBusy || !importSecret.trim()}>
            Import wallet
          </button>
        </div>
      </form>
    </section>

    <section class="card">
      <h2 class="card-title">Manage active wallet</h2>
      <form class="inline-form" on:submit|preventDefault={() => void renameActiveWallet()}>
        <input class="input" type="text" bind:value={renameInput} aria-label="Wallet name" />
        <button type="submit" class="btn btn-secondary" disabled={manageBusy}>Rename</button>
      </form>
      {#if selectedWalletId !== DEFAULT_SHARED_WALLET_ID}
        <div>
          <button
            type="button"
            class="btn btn-danger btn-sm"
            disabled={manageBusy || (!isNwcActive && snapshot.totalBits > 0)}
            on:click={() => void deleteActiveWallet()}
          >
            {isNwcActive ? 'Disconnect NWC wallet' : 'Delete empty wallet'}
          </button>
        </div>
      {/if}
    </section>
  {/if}
</main>

{#if receiveOpen}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="modal-backdrop" on:click|self={() => receiveOpen = false}>
    <div class="modal" role="dialog" aria-label="Receive sats">
      <div class="modal-header">
        <h2>Receive</h2>
        <button type="button" class="icon-btn" aria-label="Close" on:click={() => receiveOpen = false}>×</button>
      </div>

      {#if !isNwcActive}
        <div class="seg">
          <button type="button" class:active={receiveMode === 'ecash'} data-testid="receive-ecash-tab" on:click={() => receiveMode = 'ecash'}>
            Cashu token
          </button>
          <button type="button" class:active={receiveMode === 'lightning'} data-testid="receive-lightning-tab" on:click={() => receiveMode = 'lightning'}>
            Lightning
          </button>
        </div>
      {/if}

      {#if receiveMode === 'ecash'}
        <div class="field">
          <label for="receive-token-input">Paste Cashu token</label>
          <textarea
            id="receive-token-input"
            class="textarea"
            data-testid="receive-ecash-input"
            placeholder="cashuA... or cashuB..."
            value={receiveTokenInput}
            on:input={(e) => void inspectReceiveToken(e.currentTarget.value)}
          ></textarea>
        </div>

        <div class="actions" style="justify-content: flex-start; margin-top: 0;">
          <button type="button" class="btn btn-secondary btn-sm" data-testid="receive-ecash-paste" on:click={() => void pasteReceiveToken()}>
            Paste
          </button>
        </div>

        {#if receivePreview}
          <div class="notice info">
            <div>
              <strong>{mintHost(receivePreview.mintUrl)}</strong>
              {#if receivePreview.amountBits !== undefined}
                · {formatSats(receivePreview.amountBits)} sats
              {/if}
              {#if receivePreview.memo}
                <div class="row-sub">“{receivePreview.memo}”</div>
              {/if}
              {#if !receivePreview.trusted}
                <div class="row-sub" style="color: var(--warn);">New or untrusted mint — receiving will trust it.</div>
              {/if}
            </div>
          </div>
        {/if}

        {#if receivePreviewError}
          <div class="notice error">{receivePreviewError}</div>
        {/if}

        <button
          type="button"
          class="btn btn-primary"
          data-testid="receive-ecash-submit"
          disabled={receiveBusy || !receiveTokenInput.trim()}
          on:click={() => void submitReceiveToken(true)}
        >
          {receiveBusy ? 'Receiving…' : receivePreview && !receivePreview.trusted ? 'Trust mint & receive' : 'Receive token'}
        </button>
      {:else if receiveInvoice}
        {#if receiveQr}
          <div class="qr-box"><img src={receiveQr} alt="Lightning invoice QR code" /></div>
        {/if}
        <textarea class="textarea" data-testid="receive-lightning-invoice" readonly value={receiveInvoice.invoice}></textarea>
        <div class="actions" style="justify-content: space-between;">
          <button type="button" class="btn btn-secondary" on:click={() => void copyText('invoice', receiveInvoice?.invoice ?? '')}>
            {copiedField === 'invoice' ? 'Copied' : 'Copy invoice'}
          </button>
          <button type="button" class="btn btn-primary" disabled={receiveBusy} on:click={() => void refreshReceiveInvoice()}>
            {receiveBusy ? 'Checking…' : 'Check payment'}
          </button>
        </div>
      {:else}
        {#if !isNwcActive && trustedMints.length === 0}
          <div class="notice error">Add and trust a mint in the Mints tab before creating a Lightning invoice.</div>
        {:else if isNwcActive && !nwcCanMakeInvoice}
          <div class="notice info">This NWC connection does not permit creating invoices (<code>make_invoice</code>).</div>
        {:else}
          {#if !isNwcActive}
            <div class="field">
              <label for="receive-mint">Mint</label>
              <select id="receive-mint" class="select" bind:value={receiveMintUrl}>
                {#each trustedMints as mint (mint.url)}
                  <option value={mint.url}>{mint.name} ({mintHost(mint.url)})</option>
                {/each}
              </select>
            </div>
          {/if}
          <div class="field">
            <label for="receive-amount">Amount (sats)</label>
            <input id="receive-amount" class="input" data-testid="receive-lightning-amount" type="number" min="1" step="1" bind:value={receiveAmount} />
          </div>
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
  <div class="modal-backdrop" on:click|self={() => sendOpen = false}>
    <div class="modal" role="dialog" aria-label="Send sats">
      <div class="modal-header">
        <h2>Send</h2>
        <button type="button" class="icon-btn" aria-label="Close" on:click={() => sendOpen = false}>×</button>
      </div>

      {#if !isNwcActive}
        <div class="seg">
          <button type="button" class:active={sendMode === 'ecash'} data-testid="send-ecash-tab" on:click={() => sendMode = 'ecash'}>
            Cashu token
          </button>
          <button type="button" class:active={sendMode === 'lightning'} data-testid="send-lightning-tab" on:click={() => sendMode = 'lightning'}>
            Lightning
          </button>
        </div>
      {/if}

      {#if sendMode === 'ecash'}
        {#if sentToken}
          {#if sentTokenQr}
            <div class="qr-box"><img src={sentTokenQr} alt="Cashu token QR code" /></div>
          {/if}
          <textarea class="textarea" data-testid="send-ecash-token" readonly value={sentToken.token}></textarea>
          <div class="actions" style="justify-content: space-between;">
            <button type="button" class="btn btn-primary" on:click={() => void copyText('token', sentToken?.token ?? '')}>
              {copiedField === 'token' ? 'Copied' : 'Copy token'}
            </button>
            <button type="button" class="btn btn-secondary" on:click={() => sendOpen = false}>Done</button>
          </div>
        {:else}
          <div class="field">
            <label for="send-mint">Mint (optional — auto picks funded mint)</label>
            <select id="send-mint" class="select" bind:value={sendMintUrl}>
              <option value="">Auto ({formatSats(snapshot.spendableBits)} sats available)</option>
              {#each snapshot.balances.filter((b) => b.spendableBits > 0) as bal (bal.mintUrl)}
                <option value={bal.mintUrl}>{mintHost(bal.mintUrl)} ({formatSats(bal.spendableBits)} sats)</option>
              {/each}
            </select>
          </div>
          <div class="field">
            <label for="send-amount">Amount (sats)</label>
            <input id="send-amount" class="input" data-testid="send-ecash-amount" type="number" min="1" step="1" bind:value={sendAmount} />
          </div>
          <div class="field">
            <label for="send-memo">Memo (optional)</label>
            <input id="send-memo" class="input" type="text" placeholder="Note" bind:value={sendMemo} />
          </div>
          <button type="button" class="btn btn-primary" data-testid="send-ecash-submit" disabled={sendBusy || snapshot.spendableBits <= 0} on:click={() => void submitSendToken()}>
            {sendBusy ? 'Creating token…' : 'Create Cashu token'}
          </button>
        {/if}
      {:else}
        <div class="field">
          <label for="send-invoice">Lightning invoice (BOLT-11)</label>
          <textarea
            id="send-invoice"
            class="textarea"
            data-testid="send-lightning-input"
            placeholder="lnbc..."
            value={sendInvoiceInput}
            on:input={(e) => handleInvoiceInput(e.currentTarget.value)}
          ></textarea>
        </div>

        {#if sendInvoiceBits !== null}
          <div class="notice info">Invoice amount: <strong>{formatSats(sendInvoiceBits)} sats</strong></div>
        {/if}

        {#if sendQuote}
          <div class="notice info">
            {#if isNwcActive}
              NWC: <strong>{nwcRelayHost || mintHost(sendQuote.mintUrl)}</strong> · Amount: <strong>{formatSats(sendQuote.amountBits)} sats</strong>
            {:else}
              Mint: <strong>{mintHost(sendQuote.mintUrl)}</strong> · Fee reserve: <strong>{formatSats(sendQuote.feeBits)} sats</strong> · Total: <strong>{formatSats(sendQuote.totalBits)} sats</strong>
            {/if}
          </div>
          <button type="button" class="btn btn-accent" data-testid="send-lightning-pay" disabled={sendBusy} on:click={() => void executeLightningSend()}>
            {sendBusy ? 'Paying…' : `Pay ${formatSats(sendQuote.totalBits)} sats`}
          </button>
        {:else}
          <button type="button" class="btn btn-primary" data-testid="send-lightning-prepare" disabled={sendBusy || sendInvoiceBits === null} on:click={() => void prepareLightningSend()}>
            {sendBusy ? 'Quoting…' : isNwcActive ? 'Prepare payment' : 'Check fee & prepare'}
          </button>
        {/if}
      {/if}
    </div>
  </div>
{/if}
