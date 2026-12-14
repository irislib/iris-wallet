<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type {
    ActiveNostrIdentity,
    DiscoveredMint,
    RankedMintDiscoveryResult,
  } from '../lib/mintDiscovery';

  export let existingMintUrls: readonly string[] = [];
  export let onAddMint: (url: string) => Promise<void>;
  export let onNotice: (kind: 'ok' | 'error' | 'info', text: string) => void;
  export let reviewRequest: { url: string; name?: string; nonce: number } | null = null;

  let loading = false;
  let errorMessage = '';
  let result: RankedMintDiscoveryResult | null = null;
  let showAll = false;
  let addingUrl = '';
  let expandedReviewsUrl = '';
  let activeIdentity: ActiveNostrIdentity | null = null;
  let canReview = false;
  let formatShortPubkey: (pk: string) => string = (pk) => `${pk.slice(0, 8)}…${pk.slice(-4)}`;

  let reviewModalMint: { url: string; name: string; pubkey?: string } | null = null;
  let reviewRating = 5;
  let reviewComment = '';
  let reviewBusy = false;
  let lastReviewNonce = 0;

  let abortController: AbortController | null = null;

  $: existingNormalized = new Set(existingMintUrls.map((u) => u.replace(/\/+$/, '').toLowerCase()));
  $: allMints = result?.mints ?? [];
  $: healthyMints = allMints.filter((m) => !m.unreachable);
  $: displayPool = healthyMints.length > 0 ? healthyMints : allMints;
  $: visibleMints = showAll ? displayPool : displayPool.slice(0, 10);

  $: if (reviewRequest && reviewRequest.nonce !== lastReviewNonce) {
    lastReviewNonce = reviewRequest.nonce;
    const match = allMints.find((m) => m.url.toLowerCase() === reviewRequest!.url.replace(/\/+$/, '').toLowerCase());
    openReviewModal({
      url: reviewRequest.url,
      name: reviewRequest.name || match?.name || hostLabel(reviewRequest.url),
      pubkey: match?.pubkey,
    });
  }

  function hostLabel(url: string): string {
    try {
      const parsed = new URL(url);
      return parsed.pathname && parsed.pathname !== '/' ? `${parsed.host}${parsed.pathname}` : parsed.host;
    } catch {
      return url;
    }
  }

  function distanceLabel(distance: number): string {
    if (distance <= 0) return 'You';
    if (distance === 1) return 'Follow';
    if (distance === 2) return '2nd deg';
    return `${distance}th deg`;
  }

  function formatDate(unixSec: number): string {
    if (!unixSec) return '';
    try {
      return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(
        new Date(unixSec * 1000),
      );
    } catch {
      return '';
    }
  }

  function monogram(name: string): string {
    const clean = name.replace(/^https?:\/\//i, '').replace(/^mint\./i, '').trim();
    return (clean[0] || 'M').toUpperCase();
  }

  async function runDiscovery(forceRefresh = false): Promise<void> {
    abortController?.abort();
    const controller = new AbortController();
    abortController = controller;
    loading = true;
    errorMessage = '';

    try {
      const mod = await import('../lib/mintDiscovery');
      formatShortPubkey = mod.formatShortPubkey;
      activeIdentity = await mod.detectActiveNostrIdentity();
      canReview = mod.canSignMintReview(activeIdentity);

      const finalResult = await mod.discoverRecommendedMints({
        forceRefresh,
        signal: controller.signal,
        onUpdate: (next) => {
          if (!controller.signal.aborted) {
            result = next;
          }
        },
      });
      if (!controller.signal.aborted) {
        result = finalResult;
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        errorMessage = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (!controller.signal.aborted) {
        loading = false;
      }
    }
  }

  async function handleAdd(url: string): Promise<void> {
    addingUrl = url;
    try {
      await onAddMint(url);
    } finally {
      if (addingUrl === url) addingUrl = '';
    }
  }

  function openReviewModal(mint: { url: string; name: string; pubkey?: string }): void {
    reviewModalMint = mint;
    reviewRating = 5;
    reviewComment = '';
  }

  async function submitReview(): Promise<void> {
    if (!reviewModalMint) return;
    reviewBusy = true;
    try {
      const mod = await import('../lib/mintDiscovery');
      const res = await mod.publishMintReview({
        mintUrl: reviewModalMint.url,
        rating: reviewRating,
        comment: reviewComment,
        mintPubkey: reviewModalMint.pubkey,
      });
      if (res.ranked) {
        result = res.ranked;
      }
      onNotice('ok', `Published ${reviewRating}/5 review to ${res.publishedRelays} ${res.publishedRelays === 1 ? 'relay' : 'relays'}.`);
      reviewModalMint = null;
    } catch (error) {
      onNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
      reviewBusy = false;
    }
  }

  onMount(() => {
    void runDiscovery(false);
  });

  onDestroy(() => {
    abortController?.abort();
  });
</script>

<section class="card" data-testid="discover-mints-section">
  <div class="discover-head">
    <div>
      <h2 class="card-title">Recommended mints</h2>
      <p class="card-copy" data-testid="discover-mints-subtitle">
        {#if result?.rootedAtViewer}
          Ranked by your Nostr Web of Trust.
        {:else}
          Ranked by Nostr Web of Trust.
        {/if}
      </p>
    </div>
    <button
      type="button"
      class="icon-btn"
      aria-label="Refresh mint recommendations"
      data-testid="discover-mints-refresh"
      disabled={loading}
      on:click={() => void runDiscovery(true)}
    >
      <svg class:spin={loading} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>
      </svg>
    </button>
  </div>

  {#if errorMessage}
    <div class="notice error" data-testid="discover-mints-error">{errorMessage}</div>
  {:else if loading && visibleMints.length === 0}
    <div class="empty" data-testid="discover-mints-loading">Discovering mints from your Web of Trust…</div>
  {:else if visibleMints.length === 0}
    <div class="empty" data-testid="discover-mints-empty">No mint recommendations found in your Web of Trust yet.</div>
  {:else}
    <div class="list" data-testid="discover-mints-list">
      {#each visibleMints as mint (mint.url)}
        {@const added = existingNormalized.has(mint.url.replace(/\/+$/, '').toLowerCase())}
        {@const expanded = expandedReviewsUrl === mint.url}
        <div class="mint-rec" data-testid="discover-mint-item" data-mint-url={mint.url}>
          <div class="mint-rec-top">
            <div class="mint-avatar" aria-hidden="true">
              {#if mint.iconUrl}
                <img src={mint.iconUrl} alt="" />
              {:else}
                <span>{monogram(mint.name)}</span>
              {/if}
            </div>

            <div class="row-main">
              <div class="mint-title-line">
                <span class="row-title">{mint.name}</span>
                {#if mint.warning}
                  <span class="badge danger" data-testid="discover-mint-warning">Low rating</span>
                {/if}
              </div>
              <span class="row-sub">{hostLabel(mint.url)}</span>
              <div class="mint-meta">
                {#if mint.weightedRating !== null}
                  <span class="rating-pill" class:warn={mint.weightedRating < 3.5} class:danger={mint.weightedRating < 2.5}>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>
                    </svg>
                    {mint.weightedRating.toFixed(1)}
                  </span>
                {/if}
                {#if mint.reviewCount > 0}
                  <button
                    type="button"
                    class="link-pill"
                    data-testid="discover-mint-reviews-toggle"
                    on:click={() => expandedReviewsUrl = expanded ? '' : mint.url}
                  >
                    {mint.reviewCount} {mint.reviewCount === 1 ? 'review' : 'reviews'}
                  </button>
                {/if}
                {#if mint.nutzapUserCount > 0}
                  <span class="meta-text">{mint.nutzapUserCount} in network</span>
                {/if}
                {#if mint.unreachable}
                  <span class="badge warn">Offline</span>
                {/if}
              </div>
            </div>

            <div class="row-end">
              {#if canReview}
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  data-testid="discover-mint-review-btn"
                  on:click={() => openReviewModal({ url: mint.url, name: mint.name, pubkey: mint.pubkey })}
                >
                  Review
                </button>
              {/if}
              {#if added}
                <span class="badge ok" data-testid="discover-mint-added">Added</span>
              {:else}
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  data-testid="discover-mint-add"
                  disabled={addingUrl === mint.url || mint.unreachable}
                  on:click={() => void handleAdd(mint.url)}
                >
                  {addingUrl === mint.url ? 'Adding…' : 'Add'}
                </button>
              {/if}
            </div>
          </div>

          {#if expanded && mint.reviews.length > 0}
            <div class="review-list" data-testid="discover-mint-reviews-list">
              {#each mint.reviews as rev (rev.eventId)}
                <div class="review-item">
                  <div class="review-head">
                    <span class="review-author">{rev.authorName || formatShortPubkey(rev.pubkey)}</span>
                    <span class="badge">{distanceLabel(rev.distance)}</span>
                    {#if rev.rating !== null}
                      <span class="rating-pill" class:warn={rev.rating <= 3} class:danger={rev.rating <= 2}>
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                          <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>
                        </svg>
                        {rev.rating}/5
                      </span>
                    {/if}
                    <span class="review-date">{formatDate(rev.createdAt)}</span>
                  </div>
                  {#if rev.comment}
                    <p class="review-body">{rev.comment}</p>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}
        </div>
      {/each}
    </div>

    {#if !showAll && displayPool.length > visibleMints.length}
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        data-testid="discover-mints-show-all"
        on:click={() => showAll = true}
      >
        Show all ({displayPool.length})
      </button>
    {/if}
  {/if}
</section>

{#if reviewModalMint}
  <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
  <div class="modal-backdrop" on:click|self={() => !reviewBusy && (reviewModalMint = null)}>
    <div class="modal" role="dialog" aria-label="Review mint" data-testid="mint-review-modal">
      <div class="modal-header">
        <h2>Review {reviewModalMint.name}</h2>
        <button type="button" class="icon-btn" aria-label="Close" disabled={reviewBusy} on:click={() => reviewModalMint = null}>×</button>
      </div>

      <p class="card-copy">{reviewModalMint.url}</p>

      <div class="star-picker" role="radiogroup" aria-label="Star rating">
        {#each [1, 2, 3, 4, 5] as star (star)}
          <button
            type="button"
            class="star-btn"
            class:selected={star <= reviewRating}
            aria-label="{star} {star === 1 ? 'star' : 'stars'}"
            data-testid="review-star-{star}"
            on:click={() => reviewRating = star}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>
            </svg>
          </button>
        {/each}
      </div>

      <div class="field">
        <label for="mint-review-comment">Comment (optional)</label>
        <textarea
          id="mint-review-comment"
          class="textarea"
          placeholder="Fast withdrawals, reliable uptime…"
          data-testid="review-comment-input"
          bind:value={reviewComment}
        ></textarea>
      </div>

      <button
        type="button"
        class="btn btn-primary"
        data-testid="review-publish-submit"
        disabled={reviewBusy}
        on:click={() => void submitReview()}
      >
        {reviewBusy ? 'Publishing…' : 'Publish review'}
      </button>
    </div>
  </div>
{/if}
