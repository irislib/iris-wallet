# Iris Wallet

Standalone Cashu ecash wallet and cross-origin wallet bridge for Iris apps (`https://wallet.iris.to/` and `htree://.../wallet`).

- **Multi-wallet from day 1:** One default `Main Wallet` plus separately switchable wallets (including dedicated `Routing Pocket` wallets for future FIPS, Hashtree, and Nostr paid routing).
- **Serialized Coco 2.0.1 + Cashu engine:** Per-wallet IndexedDB storage, Web Locks (`navigator.locks`), `BroadcastChannel` snapshot sync, NUT-13 recovery phrase backup & restore, and persistent storage requests.
- **Origin-isolated `/bridge`:** Serves `iris-wallet-v1` (via `@iris/wallet`) to allowlisted `*.iris.to` apps without ever exposing seeds or recovery phrases over `/bridge`.
- **Portable:** Works on `https://wallet.iris.to/` and offline/locally on `htree://`.

## Commands

```bash
pnpm install
pnpm run dev
pnpm run test
pnpm run test:e2e
pnpm run test:mint-integration
pnpm run release:site
```
