import { getTokenMetadata, type ReceiveOperation } from '@cashu/coco-core';

type Receives = {
  /** Every receive this wallet started at a mint. */
  all: (mintUrl: string) => Promise<ReceiveOperation[]>;
  /** Asks the mint what became of one whose answer got lost. */
  refresh: (id: string) => Promise<ReceiveOperation>;
};

/** How this wallet took a token in, or null if it never did. A receive can still be `executing`: the mint has not told yet. */
export async function findReceived(receives: Receives, mintUrl: string, token: string): Promise<ReceiveOperation | null> {
  const secrets = new Set(getTokenMetadata(token).incompleteProofs.map((proof) => proof.secret));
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
