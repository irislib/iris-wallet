import { createSharedWalletBridgeHost } from '@iris/wallet';
import { createBridgeEngine } from './lib/walletWorkerTransport';

const host = createSharedWalletBridgeHost({
  engine: createBridgeEngine(),
});
host.start();
