import { getTokenMetadata, type ReceiveOperation, type SendOperation } from '@cashu/coco-core';

type Receives = {
  /** Every receive this wallet started at a mint. */
  all: (mintUrl: string) => Promise<ReceiveOperation[]>;
  /** Asks the mint what became of one whose answer got lost. */
  refresh: (id: string) => Promise<ReceiveOperation>;
};

const secretsOf = (token: string) => new Set(getTokenMetadata(token).incompleteProofs.map((proof) => proof.secret));

/** Whether this wallet sent the token itself and took its money back since. */
export function tookBack(sent: SendOperation[], token: string): boolean {
  const secrets = secretsOf(token);
  return sent.some((operation) => operation.state === 'rolled_back' && 'token' in operation && operation.token?.proofs.some((proof) => secrets.has(proof.secret)));
}

/** How this wallet took a token in, or null if it never did. A receive can still be `executing`: the mint has not told yet. */
export async function findReceived(receives: Receives, mintUrl: string, token: string): Promise<ReceiveOperation | null> {
  const secrets = secretsOf(token);
  const mine = (await receives.all(mintUrl)).filter((operation) => operation.inputProofs.some((proof) => secrets.has(proof.secret)));
  const finalized = mine.find((operation) => operation.state === 'finalized');
  if (finalized) return finalized;
  let open: ReceiveOperation | null = null;
  for (const operation of mine) {
    if (operation.state !== 'executing') continue;
    const now = await receives.refresh(operation.id);
    if (now.state === 'finalized') return now;
    if (now.state === 'executing') open = now;
  }
  return open;
}
