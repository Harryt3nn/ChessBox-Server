/*apps/api/src/trpc.ts*/

import { initTRPC, TRPCError } from '@trpc/server';
import type { CreateFastifyContextOptions } from '@trpc/server/adapters/fastify';
import { PrismaClient } from './generated/prisma/client';
import jwt from 'jsonwebtoken';
import { PrismaPg } from '@prisma/adapter-pg';
import { env } from './env';
import { createLimiter } from './rateLimit';

const adapter = new PrismaPg({ connectionString: env.databaseUrl });
export const prisma = new PrismaClient({ adapter });
const t = initTRPC.context<Context>().create({ isDev: !env.isProduction });

export type Context = Awaited<ReturnType<typeof createContext>>;
export const router = t.router;
export const publicProcedure = t.procedure;

export const protectedProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.userId) {
    throw new TRPCError({ code: 'UNAUTHORIZED' });
  }
  return next({ ctx: { ...ctx, userId: ctx.userId } });
});

// 10 login/register attempts per IP per 15 minutes. Each attempt costs a
// 64 MB argon2 hash, so this also guards against memory exhaustion.
const authLimiter = createLimiter(10, 15 * 60 * 1000);

export const authRateLimitedProcedure = publicProcedure.use(({ ctx, next }) => {
  const { ok, retryAfterSec } = authLimiter(ctx.ip);
  if (!ok) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: `Too many attempts. Try again in ${retryAfterSec} seconds.`,
    });
  }
  return next();
});

export function createContext({ req }: CreateFastifyContextOptions) {
  const authHeader = req.headers.authorization;
  let userId: string | null = null;

  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    try {
      const payload = jwt.verify(token, env.jwtSecret, { algorithms: ['HS256'] }) as { sub: string };
      userId = payload.sub;
    } catch {
      // invalid/expired token -- leave userId null
    }
  }

  return { prisma, userId, ip: req.ip };
}
