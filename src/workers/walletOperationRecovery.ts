type SendOperationState = { state: string };

type SendOperations = {
  recovery: { run(): Promise<void> };
  get(operationId: string): Promise<SendOperationState | null>;
  cancel(operationId: string): Promise<void>;
  reclaim(operationId: string): Promise<void>;
};

export async function reclaimSendOperation(
  send: SendOperations,
  operationId: string,
): Promise<void> {
  let operation = await send.get(operationId);
  if (operation?.state === 'executing') {
    await send.recovery.run();
    operation = await send.get(operationId);
  }
  if (!operation) {
    throw new Error('Cashu send operation was not found.');
  }
  if (operation.state === 'prepared') {
    await send.cancel(operationId);
    return;
  }
  if (operation.state === 'pending') {
    await send.reclaim(operationId);
    return;
  }
  if (operation.state === 'rolled_back') {
    return;
  }
  throw new Error(`Cashu send cannot be reclaimed while it is ${operation.state}.`);
}
