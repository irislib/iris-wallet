import { MintOperationError, type OutputData, type Proof } from '@cashu/cashu-ts';
import {
  Amount,
  type initializeCoco,
  type Manager,
  type MintOperation,
} from '@cashu/coco-core';
import type { Plugin, ServiceMap } from '@cashu/coco-core/plugin';
import type {
  WalletLockedMintQuote,
  WalletPreparedLockedMintClaim,
  WalletPreparedOperation,
} from '../lib/walletTypes';
import type { SettledExternalQuoteStore } from './walletExternalMintClaim';
import { safePaidMintQuoteExpiry } from './walletExternalMintClaim';
import { bytesToHex } from './walletRegistryStore';
import { normalizeWalletMintUrl } from './walletValidation';

const MAX_BITS = 100_000_000;
const PENDING_CLAIM_TTL_MS = 5 * 60_000;
const MAX_PENDING_CLAIMS = 64;

type MintOperationRepository = Parameters<typeof initializeCoco>[0]['repo']['mintOperationRepository'];

type SerializeMutation = <T>(task: () => Promise<T>) => Promise<T>;

type CapturedServices = Pick<
  ServiceMap,
  'mintService' | 'walletService' | 'proofService' | 'eventBus'
>;

type PendingLockedClaim = {
  claimId: string;
  mintUrl: string;
  quoteId: string;
  request: string;
  amountBits: number;
  pubkey: string | null;
  keysetId: string;
  outputData: OutputData[];
  createdAt: number;
};

function assertPositiveBits(value: number): number {
  const bits = Math.floor(value);
  if (!Number.isSafeInteger(bits) || bits <= 0 || bits > MAX_BITS) {
    throw new Error('Locked mint quote amount is out of range.');
  }
  return bits;
}

function serializeOutputDataList(items: readonly OutputData[]) {
  return items.map((item) => ({
    blindedMessage: {
      amount: Amount.from(item.blindedMessage.amount).toNumber(),
      id: item.blindedMessage.id,
      B_: item.blindedMessage.B_,
    },
    blindingFactor: item.blindingFactor.toString(16),
    secret: bytesToHex(item.secret),
  }));
}

export class LockedMintClaimController {
  private services: CapturedServices | null = null;
  private readonly pending = new Map<string, PendingLockedClaim>();

  createPlugin(): Plugin<readonly ['mintService', 'walletService', 'proofService', 'eventBus']> {
    return {
      name: 'iris-locked-mint-claim',
      required: ['mintService', 'walletService', 'proofService', 'eventBus'] as const,
      onInit: ({ services }) => {
        this.services = services;
      },
    };
  }

  private prunePending(now = Date.now()): void {
    for (const [id, entry] of this.pending.entries()) {
      if (now - entry.createdAt > PENDING_CLAIM_TTL_MS) {
        this.pending.delete(id);
      }
    }
    while (this.pending.size >= MAX_PENDING_CLAIMS) {
      const oldestKey = this.pending.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.pending.delete(oldestKey);
    }
  }

  private requireServices(): CapturedServices {
    if (!this.services) {
      throw new Error('Wallet locked-claim plugin is not initialized.');
    }
    return this.services;
  }

  async prepare(
    manager: Manager,
    quote: WalletLockedMintQuote,
    serializeMutation: SerializeMutation,
  ): Promise<WalletPreparedLockedMintClaim> {
    const services = this.requireServices();
    const mintUrl = normalizeWalletMintUrl(quote.mintUrl);
    const quoteId = quote.quoteId.trim();
    const request = quote.request.trim();
    const amountBits = assertPositiveBits(quote.amountBits);
    const pubkey = quote.pubkey?.trim() || null;
    if (!quoteId || !request) {
      throw new Error('Locked mint quote is missing required fields.');
    }

    const existingOps = await manager.ops.mint.listByQuote({ mintUrl, quoteId });
    if (existingOps.some((operation) => operation.state === 'finalized')) {
      throw new Error('Mint quote was already claimed.');
    }

    const known = (await manager.mint.getAllMints()).find((mint) => mint.mintUrl === mintUrl);
    if (!known) {
      await serializeMutation(() => manager.mint.addMint(mintUrl, { trusted: true }));
    } else if (!known.trusted) {
      throw new Error('Trust this mint before claiming.');
    }

    const prepared = await serializeMutation(async () => {
      const { keysetId } = await services.walletService.getWalletWithActiveKeysetId(mintUrl, 'sat');
      const outputData = await services.proofService.createOutputsAndIncrementCounters(
        mintUrl,
        {
          keep: { amount: Amount.from(amountBits), unit: 'sat' },
          send: { amount: Amount.zero(), unit: 'sat' },
        },
        {},
      );
      if (outputData.keep.length === 0) {
        throw new Error('Failed to create deterministic outputs for locked mint claim.');
      }
      return { keysetId, keep: outputData.keep };
    });

    this.prunePending();
    const claimId = `locked-mint-${Date.now().toString(36)}-${crypto.randomUUID()}`;
    const entry: PendingLockedClaim = {
      claimId,
      mintUrl,
      quoteId,
      request,
      amountBits,
      pubkey,
      keysetId: prepared.keysetId,
      outputData: prepared.keep,
      createdAt: Date.now(),
    };
    this.pending.set(claimId, entry);

    return {
      claimId,
      mintUrl,
      quoteId,
      amountBits,
      pubkey,
      outputs: prepared.keep.map((item) => ({
        amount: Amount.from(item.blindedMessage.amount).toNumber(),
        id: item.blindedMessage.id,
        B_: item.blindedMessage.B_,
      })),
    };
  }

  async complete(
    manager: Manager,
    mintOperationRepository: MintOperationRepository,
    input: { claimId: string; signature: string; legacySignature?: string },
    serializeMutation: SerializeMutation,
    settledStore?: SettledExternalQuoteStore,
  ): Promise<WalletPreparedOperation> {
    const services = this.requireServices();
    const entry = this.pending.get(input.claimId);
    if (!entry) {
      throw new Error('Locked mint claim session expired. Refresh to try again.');
    }
    const signature = input.signature.trim();
    if (!signature) {
      throw new Error('Missing NUT-20 signature for locked mint claim.');
    }

    return serializeMutation(async () => {
      const { wallet } = await services.walletService.getWalletWithActiveKeysetId(entry.mintUrl, 'sat');
      const operationId = `mint-nut20-${crypto.randomUUID()}`;
      const serializedOutputs: {
        keep: ReturnType<typeof serializeOutputDataList>;
        send: [];
      } = {
        keep: serializeOutputDataList(entry.outputData),
        send: [],
      };
      const blindedMessages = entry.outputData.map((item) => item.blindedMessage);
      const quotePayload = {
        quote: entry.quoteId,
        request: entry.request,
        amount: entry.amountBits,
        unit: 'sat',
        state: 'PAID' as const,
        expiry: safePaidMintQuoteExpiry(null, 0),
        ...(entry.pubkey ? { pubkey: entry.pubkey } : {}),
      };

      let proofs;
      try {
        proofs = await wallet.completeMint({
          method: 'bolt11',
          payload: {
            quote: entry.quoteId,
            outputs: blindedMessages,
            signature,
          },
          outputData: entry.outputData,
          keysetId: entry.keysetId,
          quote: quotePayload,
          legacySignature: input.legacySignature?.trim() || undefined,
        });
      } catch (error) {
        if (error instanceof MintOperationError && error.code === 20002) {
          const recovered = await services.proofService.recoverProofsFromOutputData(
            entry.mintUrl,
            serializedOutputs,
            { unit: 'sat', createdByOperationId: operationId },
          );
          this.pending.delete(input.claimId);
          await markSettledQuote(settledStore, entry.mintUrl, entry.quoteId, 'issued');
          if (recovered.length === 0) {
            return {
              operationId,
              amountBits: 0,
              feeBits: 0,
              mintUrl: entry.mintUrl,
              state: 'already_issued',
            };
          }
          await recordFinalizedLockedOperation(
            manager,
            mintOperationRepository,
            services,
            entry,
            operationId,
            serializedOutputs,
          );
          return {
            operationId,
            amountBits: entry.amountBits,
            feeBits: 0,
            mintUrl: entry.mintUrl,
            state: 'finalized',
          };
        }
        if (error instanceof MintOperationError && error.code === 20007) {
          this.pending.delete(input.claimId);
          await markSettledQuote(settledStore, entry.mintUrl, entry.quoteId, 'expired');
        }
        throw error;
      }

      await services.proofService.saveProofs(
        entry.mintUrl,
        proofs.map((proof: Proof) => ({
          ...proof,
          mintUrl: entry.mintUrl,
          state: 'ready' as const,
          unit: 'sat',
          createdByOperationId: operationId,
        })),
      );

      await recordFinalizedLockedOperation(
        manager,
        mintOperationRepository,
        services,
        entry,
        operationId,
        serializedOutputs,
      );
      this.pending.delete(input.claimId);
      await markSettledQuote(settledStore, entry.mintUrl, entry.quoteId, 'issued');

      return {
        operationId,
        amountBits: entry.amountBits,
        feeBits: 0,
        mintUrl: entry.mintUrl,
        state: 'finalized',
      };
    });
  }
}

async function markSettledQuote(
  settledStore: SettledExternalQuoteStore | undefined,
  mintUrl: string,
  quoteId: string,
  status: 'issued' | 'expired',
): Promise<void> {
  if (!settledStore) {
    return;
  }
  const existing = await settledStore.read().catch(
    () => ({} as Record<string, { status: 'issued' | 'expired' | 'not_found'; updatedAt: number }>),
  );
  existing[`${mintUrl}\0${quoteId}`] = { status, updatedAt: Date.now() };
  await settledStore.write(existing).catch(() => undefined);
}

async function recordFinalizedLockedOperation(
  manager: Manager,
  mintOperationRepository: MintOperationRepository,
  services: CapturedServices,
  entry: PendingLockedClaim,
  operationId: string,
  serializedOutputs: { keep: ReturnType<typeof serializeOutputDataList>; send: [] },
): Promise<void> {
  const now = Date.now();
  const safeExpiry = safePaidMintQuoteExpiry(null, 0, now);

  await manager.quotes.mint.import({
    mintUrl: entry.mintUrl,
    method: 'bolt11',
    quote: {
      quote: entry.quoteId,
      request: entry.request,
      amount: Amount.from(entry.amountBits),
      unit: 'sat',
      state: 'ISSUED',
      expiry: safeExpiry,
      ...(entry.pubkey ? { pubkey: entry.pubkey } : {}),
    },
  }).catch(() => undefined);

  const finalizedOp = {
    id: operationId,
    mintUrl: entry.mintUrl,
    quoteId: entry.quoteId,
    method: 'bolt11',
    methodData: {},
    amount: Amount.from(entry.amountBits),
    unit: 'sat',
    request: entry.request,
    expiry: safeExpiry,
    pubkey: entry.pubkey ?? undefined,
    outputData: serializedOutputs,
    state: 'finalized',
    createdAt: now,
    updatedAt: now,
  } as unknown as MintOperation;

  await mintOperationRepository.create(finalizedOp);
  await services.eventBus.emit('mint-op:finalized', {
    mintUrl: entry.mintUrl,
    operationId,
    operation: finalizedOp as Extract<MintOperation, { state: 'finalized' }>,
  });
}
