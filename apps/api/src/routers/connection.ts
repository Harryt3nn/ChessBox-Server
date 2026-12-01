/*apps/api/src/routers/connection.ts*/

import { TRPCError } from '@trpc/server';
import { connectLichessInputSchema, connectChesscomInputSchema } from '@chessbox/shared';
import { router, protectedProcedure } from '../trpc';

const LOOKUP_TIMEOUT_MS = 5000;

async function lookupAccount(url: string, platform: string): Promise<void> {
  let response: Response;

  try {
    response = await fetch(url, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
  } catch (err) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: `Failed to reach ${platform}`,
    });
  }

  if (!response.ok) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: `${platform} account not found`,
    });
  }
}

export const connectionsRouter = router({
  connectLichess: protectedProcedure
    .input(connectLichessInputSchema)
    .mutation(async ({ input, ctx }) => {
      await lookupAccount(
        `https://lichess.org/api/user/${encodeURIComponent(input.username)}`,
        'Lichess',
      );

      try {
        await ctx.prisma.user.update({
          where: { id: ctx.userId },
          data: { lichessName: input.username },
        });
      } catch (err) {
        console.error('Failed to save lichessName:', err);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to save username',
        });
      }

      return { success: true as const, username: input.username };
    }),

  connectChesscom: protectedProcedure
    .input(connectChesscomInputSchema)
    .mutation(async ({ input, ctx }) => {
      await lookupAccount(
        `https://api.chess.com/pub/player/${encodeURIComponent(input.username)}`,
        'Chess.com',
      );

      try {
        await ctx.prisma.user.update({
          where: { id: ctx.userId },
          data: { chesscomName: input.username },
        });
      } catch (err) {
        console.error('Failed to save chesscomName:', err);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to save username',
        });
      }

      return { success: true as const, username: input.username };
    }),
});
