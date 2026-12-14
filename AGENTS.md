# AGENTS.md

- Never expose wallet seeds, recovery phrases, or destructive wallet deletion over `/bridge`.
- Keep all Cashu proof mutations serialized per wallet with Web Locks (`iris-wallet:<walletId>`).
- Keep Worker frame-ancestors allowlist imported from `@iris/wallet` (`DEFAULT_SHARED_WALLET_ALLOWED_ORIGINS`) and covered by `tests/worker.test.mjs`.
- Keep relative asset paths (`base: './'`) so builds work on both `https://wallet.iris.to/` and `htree://.../wallet`.
