import {
  DEFAULT_SHARED_WALLET_ID,
  SharedWalletError,
  type SharedWalletBalance,
  type SharedWalletBlindedMessage,
  type SharedWalletClaimExternalQuotesResult,
  type SharedWalletCreateInput,
  type SharedWalletExternalMintQuote,
  type SharedWalletExternalMintQuoteState,
  type SharedWalletHistoryItem,
  type SharedWalletKind,
  type SharedWalletLockedMintQuote,
  type SharedWalletMint,
  type SharedWalletMintInvoice,
  type SharedWalletOperationKind,
  type SharedWalletPaymentQuote,
  type SharedWalletPaymentResult,
  type SharedWalletPreparedLockedMintClaim,
  type SharedWalletPreparedOperation,
  type SharedWalletPurpose,
  type SharedWalletSnapshot,
  type SharedWalletSummary,
  type SharedWalletTokenPreview,
  type SharedWalletTokenResult,
} from '@iris/wallet';

export const DEFAULT_WALLET_ID = DEFAULT_SHARED_WALLET_ID;
export const WALLET_COCO_DB_PREFIX = 'iris-wallet-coco-';

export type WalletBackend = 'cashu' | 'nwc';
export type WalletOperationKind = SharedWalletOperationKind;
export type WalletKind = SharedWalletKind;
export type WalletPurpose = SharedWalletPurpose;
export type WalletSummary = SharedWalletSummary & {
  backend?: WalletBackend;
  nwcRelayHost?: string;
  nwcMethods?: string[];
  nwcLud16?: string;
};
export type WalletListResult = {
  defaultWalletId: string;
  wallets: WalletSummary[];
};
export type WalletCreateInput = SharedWalletCreateInput;
export type WalletBalance = SharedWalletBalance;
export type WalletMint = SharedWalletMint & {
  depositsDisabled?: boolean;
  withdrawalsDisabled?: boolean;
  motd?: string;
};
export type WalletHistoryItem = SharedWalletHistoryItem;
export type WalletSnapshot = Omit<SharedWalletSnapshot, 'mints'> & {
  mints: WalletMint[];
  backend?: WalletBackend;
  nwcRelayHost?: string;
  nwcMethods?: string[];
  nwcLud16?: string;
};
export type WalletPreparedOperation = SharedWalletPreparedOperation;
export type WalletMintInvoice = SharedWalletMintInvoice;
export type WalletPaymentResult = SharedWalletPaymentResult;
export type WalletPaymentQuote = SharedWalletPaymentQuote;
export type WalletTokenResult = SharedWalletTokenResult;
export type WalletTokenPreview = SharedWalletTokenPreview;
export type WalletExternalMintQuoteState = SharedWalletExternalMintQuoteState;
export type WalletExternalMintQuote = SharedWalletExternalMintQuote;
export type WalletLockedMintQuote = SharedWalletLockedMintQuote;
export type WalletBlindedMessage = SharedWalletBlindedMessage;
export type WalletPreparedLockedMintClaim = SharedWalletPreparedLockedMintClaim;
export type WalletClaimExternalQuotesResult = SharedWalletClaimExternalQuotesResult;

export type WalletBackupSecret = {
  walletId: string;
  walletName: string;
  mnemonic: string | null;
  seedHex: string;
};

export type WalletImportInput = {
  name?: string;
  kind?: WalletKind;
  secret: string;
};

export type WalletConnectNwcInput = {
  name?: string;
  uri: string;
};

export type WalletRestoreMintResult = {
  walletId: string;
  mintUrl: string;
  snapshot: WalletSnapshot;
};

export class WalletPaymentError extends SharedWalletError {
  constructor(message: string, paymentStarted = false) {
    super('OPERATION_FAILED', message, paymentStarted);
    this.name = 'WalletPaymentError';
  }
}
