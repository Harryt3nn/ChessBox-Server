import { afterEach, describe, expect, it, vi } from 'vitest';
import { appRouter } from './appRouter';
import { fakePrisma } from '../testing/fakePrisma';

// the Lichess / Chess.com account check, with fetch stubbed so no test reaches the real sites

let counter = 0;

function setup(respond: (url: string) => Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return respond(url);
  });
  // each test is its own user, so the per-user connect limit never carries over
  const id = `user-${++counter}`;
  const db = fakePrisma([{ id, username: `player${counter}` }]);
  const asUser = appRouter.createCaller({ prisma: db.prisma, userId: id, ip: `10.40.0.${counter}` });
  return { calls, db, id, asUser };
}

const userAgent = (init?: RequestInit) => new Headers(init?.headers).get('user-agent');
const UA = 'ChessBox (+https://github.com/Harryt3nn/ChessBox)';

afterEach(() => vi.unstubAllGlobals());

describe('account check User-Agent', () => {
  it('identifies ChessBox to Lichess and saves the name', async () => {
    const { calls, db, id, asUser } = setup(async () => new Response('{}', { status: 200 }));
    await expect(asUser.connections.connectLichess({ username: 'DrNykterstein' })).resolves.toEqual({ success: true, username: 'DrNykterstein' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://lichess.org/api/user/DrNykterstein');
    expect(userAgent(calls[0].init)).toBe(UA);
    expect(db.rows.find(r => r.id === id)!.lichessName).toBe('DrNykterstein');
  });

  it('identifies ChessBox to Chess.com too, and still sets the timeout', async () => {
    const { calls, asUser } = setup(async () => new Response('{}', { status: 200 }));
    await asUser.connections.connectChesscom({ username: 'hikaru' });
    expect(calls[0].url).toBe('https://api.chess.com/pub/player/hikaru');
    expect(userAgent(calls[0].init)).toBe(UA);
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends it even when the account turns out not to exist, and saves nothing', async () => {
    const { calls, db, id, asUser } = setup(async () => new Response('', { status: 404 }));
    await expect(asUser.connections.connectLichess({ username: 'nobody_here' })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Lichess account not found' });
    expect(userAgent(calls[0].init)).toBe(UA);
    expect(db.rows.find(r => r.id === id)!.lichessName).toBeNull();
  });

  it('answers BAD_GATEWAY when the site cannot be reached', async () => {
    const { asUser } = setup(async () => { throw new TypeError('fetch failed'); });
    await expect(asUser.connections.connectChesscom({ username: 'hikaru' })).rejects.toMatchObject({ code: 'BAD_GATEWAY', message: 'Failed to reach Chess.com' });
  });
});
