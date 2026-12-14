// @ts-nocheck
export const defaultWorkerCompatibilityDate = '2026-04-01';
export const wranglerVersion = '4.112.0';

export const releaseProfiles = {
  wallet: {
    name: 'wallet',
    appName: 'iris wallet',
    distDir: 'dist',
    treeName: 'wallet',
    nativeReleaseGate: true,
    defaultWorkerName: 'iris-wallet',
    defaultRoutes: [],
    defaultDomains: ['wallet.iris.to'],
    workerScript: 'scripts/https-static-assets-worker.mjs',
    workerNameEnv: 'CF_WORKER_NAME_WALLET',
    pagesProjectEnv: 'CF_PAGES_PROJECT_WALLET',
    buildCommand: ['pnpm', 'run', 'build'],
    testCommands: [
      ['pnpm', 'run', 'test'],
      ['pnpm', 'run', 'test:e2e:built'],
    ],
  },
};

export const releaseProfileNames = ['wallet'];
