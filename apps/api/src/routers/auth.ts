/*apps/api/src/routers/auth.ts*/

import { TRPCError } from '@trpc/server';
import jwt from 'jsonwebtoken';
import { loginInputSchema, registerInputSchema } from '@chessbox/shared';
import { hashPassword, verifyPassword } from '../auth/password';
import { router, authRateLimitedProcedure, protectedProcedure } from '../trpc';
import { env } from '../env';
import { Prisma } from '../generated/prisma/client';

function signToken(userId: string) {
  return jwt.sign({ sub: userId }, env.jwtSecret, { algorithm: 'HS256', expiresIn: '3d' });
}

// Constant-format hash used to verify against when no user is found, so
// login takes the same ~300ms whether or not the username exists. Any
// valid-format hash works here — the password inside doesn't matter.
const DUMMY_HASH =
  '$argon2id$v=19$m=65536,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function conflictError(target: 'email' | 'username') {
  return new TRPCError({
    code: 'CONFLICT',
    message: target === 'email' ? 'Email already in use' : 'Username already taken',
  });
}

export const authRouter = router({
  register: authRateLimitedProcedure.input(registerInputSchema).mutation(async ({ input, ctx }) => {
      const existing = await ctx.prisma.user.findFirst({
        where: {
          OR: [
            { email: { equals: input.email, mode: 'insensitive' } },
            { username: input.username },
          ],
        },
      });

      if (existing) {
        throw conflictError(existing.username === input.username ? 'username' : 'email');
      }

      const passwordHash = await hashPassword(input.password);

      let user;
      try {
        user = await ctx.prisma.user.create({
          data: { email: input.email, username: input.username, passwordHash },
        });
      } catch (err) {
        // Two simultaneous registrations can both pass the check above; the
        // unique constraint catches the loser.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          const fields = JSON.stringify(err.meta ?? {});
          throw conflictError(fields.includes('email') ? 'email' : 'username');
        }
        throw err;
      }

      return {
        token: signToken(user.id),
        user: { id: user.id, username: user.username, email: user.email },
      };
    }),

  login: authRateLimitedProcedure.input(loginInputSchema).mutation(async ({ input, ctx }) => {
    let user;
    try{
       user = await ctx.prisma.user.findUnique(
        {where: { username: input.username }});
    }
    catch(err){
      console.error('Login error:', err);
      throw err;
    }
      const valid = user
        ? await verifyPassword(input.password, user.passwordHash)
        : await verifyPassword(input.password, DUMMY_HASH);

      if (!user || !valid) {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid credentials' });
      }

      return {
        token: signToken(user.id),
        user: { id: user.id, username: user.username },
      };
    }),

   me: protectedProcedure
    .query(async ({ ctx }) => {
      const user = await ctx.prisma.user.findUnique({
        where: { id: ctx.userId },
        select: { id: true, username: true, email: true, lichessName: true, chesscomName: true },
      });

      if (!user) {
        throw new TRPCError({ code: 'NOT_FOUND' });
      }

      return user;
    }),
});
