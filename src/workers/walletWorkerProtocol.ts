import type {
  WalletBackupSecret,
  WalletClaimExternalQuotesResult,
  WalletConnectNwcInput,
  WalletCreateInput,
  WalletExternalMintQuote,
  WalletImportInput,
  WalletListResult,
  WalletLockedMintQuote,
  WalletMintInvoice,
  WalletPaymentQuote,
  WalletPaymentResult,
  WalletPreparedLockedMintClaim,
  WalletPreparedOperation,
  WalletPurpose,
  WalletRestoreMintResult,
  WalletSnapshot,
  WalletSummary,
  WalletTokenPreview,
  WalletTokenResult,
} from '../lib/walletTypes';

export type WalletWorkerCommand =
  | { type: 'wallet:listWallets' }
  | { type: 'wallet:createWallet'; input?: WalletCreateInput }
  | { type: 'wallet:renameWallet'; walletId: string; name: string }
  | { type: 'wallet:initialize'; walletId?: string }
  | { type: 'wallet:getSnapshot'; walletId?: string }
  | { type: 'wallet:setActive'; walletId?: string; active: boolean }
  | { type: 'wallet:addMint'; walletId?: string; mintUrl: string }
  | { type: 'wallet:setMintTrusted'; walletId?: string; mintUrl: string; trusted: boolean }
  | { type: 'wallet:createMintInvoice'; walletId?: string; mintUrl: string; amountBits: number }
  | { type: 'wallet:refreshMint'; walletId?: string; operationId: string }
  | { type: 'wallet:claimExternalMintQuotes'; walletId?: string; quotes: WalletExternalMintQuote[]; skipMints?: string[] }
  | { type: 'wallet:prepareLockedMintClaim'; walletId?: string; quote: WalletLockedMintQuote }
  | { type: 'wallet:completeLockedMintClaim'; walletId?: string; claimId: string; signature: string; legacySignature?: string }
  | { type: 'wallet:sendToken'; walletId?: string; mintUrl?: string; amountBits: number; memo?: string; purpose?: WalletPurpose }
  | { type: 'wallet:inspectToken'; walletId?: string; token: string }
  | { type: 'wallet:receiveToken'; walletId?: string; token: string; trustMint?: boolean }
  | {
    type: 'wallet:preparePayment';
    walletId?: string;
    invoice: string;
    expectedBits: number;
    intentId: string;
    preferredMintUrl?: string;
    purpose?: WalletPurpose;
  }
  | { type: 'wallet:executePayment'; walletId?: string; intentId: string; purpose?: WalletPurpose }
  | {
    type: 'wallet:payInvoice';
    walletId?: string;
    invoice: string;
    expectedBits: number;
    intentId: string;
    maxFeeBits: number;
    preferredMintUrl?: string;
    purpose?: WalletPurpose;
  }
  | { type: 'wallet:refreshPayment'; walletId?: string; operationId: string }
  | { type: 'wallet:cancelOperation'; walletId?: string; operationId: string; kind: 'send' | 'receive' | 'melt' }
  // Top-level-only management commands (never exposed over /bridge):
  | { type: 'wallet:exportBackup'; walletId?: string }
  | { type: 'wallet:importWallet'; input: WalletImportInput }
  | { type: 'wallet:connectNwcWallet'; input: WalletConnectNwcInput }
  | { type: 'wallet:deleteWallet'; walletId: string }
  | { type: 'wallet:removeMint'; walletId?: string; mintUrl: string; discardProofs?: boolean }
  | { type: 'wallet:restoreMint'; walletId?: string; mintUrl: string };

export type WalletWorkerRequest = WalletWorkerCommand & {
  requestId: string;
};

export type WalletWorkerResult =
  | WalletListResult
  | WalletSummary
  | WalletSnapshot
  | WalletMintInvoice
  | WalletPreparedOperation
  | WalletClaimExternalQuotesResult
  | WalletPreparedLockedMintClaim
  | WalletTokenResult
  | WalletTokenPreview
  | WalletPaymentQuote
  | WalletPaymentResult
  | WalletBackupSecret
  | WalletRestoreMintResult
  | { ok: true };

export type WalletWorkerResponse =
  | { type: 'wallet:result'; requestId: string; result: WalletWorkerResult }
  | { type: 'wallet:error'; requestId: string; message: string; code?: string; paymentStarted: boolean }
  | { type: 'wallet:snapshot'; snapshot: WalletSnapshot };
