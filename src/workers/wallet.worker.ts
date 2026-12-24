/// <reference lib="webworker" />
import type { WalletWorkerRequest } from './walletWorkerProtocol';
import { createWalletWorkerRequestHandler } from './walletWorkerRuntime';
import { guardMintRequests } from './mintRefusals';

guardMintRequests();

const workerScope = self as unknown as DedicatedWorkerGlobalScope;
const handleRequest = createWalletWorkerRequestHandler({
  postMessage: (message) => workerScope.postMessage(message),
});

workerScope.addEventListener('message', (event: MessageEvent<WalletWorkerRequest>) => {
  void handleRequest(event.data);
});
