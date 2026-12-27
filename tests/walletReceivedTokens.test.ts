import { getEncodedToken, type ReceiveOperation, type SendOperation } from '@cashu/coco-core';
import { describe, expect, it } from 'vitest';
import { findReceived, tookBack } from '../src/workers/walletReceivedTokens';

const mint = 'https://mint.example.com';
const proof = (secret: string) => ({ amount: 8, id: '009a1f293253e41e', secret, C: `02${'11'.repeat(32)}` });
const token = (...secrets: string[]) => getEncodedToken({ mint, unit: 'sat', proofs: secrets.map(proof) } as never);
const receive = (id: string, state: string, ...secrets: string[]) => ({ id, state, mintUrl: mint, inputProofs: secrets.map(proof) }) as unknown as ReceiveOperation;

function wallet(operations: ReceiveOperation[], later: Record<string, string> = {}) {
  const asked: string[] = [];
  return {
    asked,
    all: async () => operations,
    refresh: async (id: string) => {
      asked.push(id);
      const operation = operations.find((item) => item.id === id)!;
      return { ...operation, state: later[id] ?? operation.state } as ReceiveOperation;
    },
  };
}

describe('findReceived', () => {
  it('knows only what this wallet took in', async () => {
    const receives = wallet([receive('other', 'finalized', 'x'), receive('undone', 'rolled_back', 'a')]);
    expect(await findReceived(receives, mint, token('a', 'b'))).toBeNull();
    expect(await findReceived(receives, mint, token('x'))).toMatchObject({ id: 'other', state: 'finalized' });
    expect(receives.asked).toEqual([]);
  });

  it('asks the mint about a receive whose answer got lost', async () => {
    const receives = wallet([receive('undone', 'rolled_back', 'a'), receive('lost', 'executing', 'a', 'b')], { lost: 'finalized' });
    expect(await findReceived(receives, mint, token('a', 'b'))).toMatchObject({ id: 'lost', state: 'finalized' });
    expect(receives.asked).toEqual(['lost']);
  });

  it('says that a receive is still open, and forgets one that never happened', async () => {
    expect(await findReceived(wallet([receive('lost', 'executing', 'a')]), mint, token('a'))).toMatchObject({ state: 'executing' });
    expect(await findReceived(wallet([receive('lost', 'executing', 'a')], { lost: 'rolled_back' }), mint, token('a'))).toBeNull();
  });
});

describe('tookBack', () => {
  const send = (state: string, ...secrets: string[]) => ({ id: state, state, token: { mint, proofs: secrets.map(proof) } }) as unknown as SendOperation;

  it('knows a token that came back from one that is still out', () => {
    const sent = [send('pending', 'a'), send('rolled_back', 'b'), { id: 'cancelled', state: 'rolled_back' } as unknown as SendOperation];
    expect(tookBack(sent, token('a'))).toBe(false);
    expect(tookBack(sent, token('b'))).toBe(true);
    expect(tookBack(sent, token('c'))).toBe(false);
  });
});
