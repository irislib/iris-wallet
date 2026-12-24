import { describe, expect, it } from 'vitest';
import { createMintRefusalFetch } from '../src/workers/mintRefusals';

const mint = 'https://mint.example/Bitcoin/v1/keysets';
function setup(answers: (() => Response | Error)[], options: Parameters<typeof createMintRefusalFetch>[1] = {}) {
  let time = 1_000_000;
  const sent: string[] = [];
  const ask = createMintRefusalFetch((async (input: RequestInfo | URL) => {
    sent.push(String(input));
    const answer = (answers.length > 1 ? answers.shift()! : answers[0])();
    if (answer instanceof Error) throw answer;
    return answer;
  }) as typeof fetch, { now: () => time, ...options });
  return { ask, sent, pass: (ms: number) => { time += ms; }, at: () => time };
}
const ok = () => new Response('{}', { headers: { 'Content-Type': 'application/json' } });
const refused = (headers: Record<string, string> = {}) => () => new Response('<html>', { status: 429, headers });

describe('a mint that refuses requests', () => {
  it('gets a rest that grows, and starts over once it answers', async () => {
    const { ask, sent, pass } = setup([refused(), refused(), ok, refused(), ok]);
    expect((await ask(mint)).status).toBe(429);
    const local = await ask('https://mint.example/Bitcoin/v1/swap', { method: 'POST' });
    expect(local.status).toBe(429);
    expect((await local.json()).detail).toMatch(/Trying again in 1 min/);
    expect(sent).toHaveLength(1);
    pass(60_000);
    await ask(mint);
    pass(60_000);
    await ask(mint);
    expect(sent).toHaveLength(2);
    pass(60_000);
    expect((await ask(mint)).status).toBe(200);
    await ask(mint);
    pass(60_000);
    expect((await ask(mint)).status).toBe(200);
    expect(sent).toHaveLength(5);
  });

  it('is left alone for as long as it asks, within reason', async () => {
    const { ask, sent, pass } = setup([refused({ 'Retry-After': '300' }), refused({ 'Retry-After': '86400' }), ok]);
    await ask(mint);
    pass(299_000);
    await ask(mint);
    expect(sent).toHaveLength(1);
    pass(1_000);
    await ask(mint);
    pass(15 * 60_000);
    expect((await ask(mint)).status).toBe(200);
  });

  it('counts requests sent together as one refusal, and other mints go on', async () => {
    const { ask, sent, pass } = setup([refused()]);
    await Promise.all([ask(mint), ask(mint), ask(mint)]);
    await ask('https://other.example/v1/info');
    expect(sent).toHaveLength(4);
    pass(60_000);
    await ask(mint);
    expect(sent).toHaveLength(5);
  });

  it('may hide its refusal from the browser, but no connection is not a refusal', async () => {
    const blocked = setup([() => new TypeError('Failed to fetch')], { online: () => true });
    for (let i = 0; i < 4; i += 1) await expect(blocked.ask(mint)).rejects.toThrow('Failed to fetch');
    expect((await blocked.ask(mint)).status).toBe(429);
    const offline = setup([() => new TypeError('Failed to fetch')], { online: () => false });
    for (let i = 0; i < 9; i += 1) await expect(offline.ask(mint)).rejects.toThrow('Failed to fetch');
    expect(offline.sent).toHaveLength(9);
  });

  it('may answer 403 itself without being left alone', async () => {
    const own = setup([() => new Response('{"code":30001}', { status: 403, headers: { 'Content-Type': 'application/json' } })]);
    await own.ask(mint);
    await own.ask(mint);
    expect(own.sent).toHaveLength(2);
    const front = setup([() => new Response('<html>', { status: 403, headers: { 'Content-Type': 'text/html' } })]);
    await front.ask(mint);
    await front.ask(mint);
    expect(front.sent).toHaveLength(1);
  });

  it('is left alone by every tab', async () => {
    let tell: (origin: string, until: number) => void = () => {};
    const posted: [string, number][] = [];
    const other = setup([ok], { share: { post: () => {}, listen: (heard) => { tell = heard; } } });
    const first = setup([refused()], { share: { post: (...said) => { posted.push(said); tell(...said); }, listen: () => {} } });
    await first.ask(mint);
    expect(posted).toEqual([['https://mint.example', first.at() + 60_000]]);
    expect((await other.ask(mint)).status).toBe(429);
    tell('https://mint.example', Infinity);
    other.pass(60_000);
    expect((await other.ask(mint)).status).toBe(200);
  });

  it('does not touch requests that are not for a mint', async () => {
    const { ask, sent } = setup([refused()]);
    await ask('https://rates.example/v2/rates');
    await ask('https://rates.example/v2/rates');
    expect(sent).toHaveLength(2);
  });
});
