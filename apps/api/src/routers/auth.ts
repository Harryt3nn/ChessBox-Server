/*apps/api/src/routers/auth.ts*/

import { TRPCError } from '@trpc/server';
import { loginInputSchema, registerInputSchema } from '@chessbox/shared';
import { Prisma } from '../generated/prisma/client';
import { hashPassword, verifyPassword } from '../auth/password';
import { signToken } from '../auth/token';
import { router, publicProcedure, protectedProcedure, enforceLimit } from '../trpc';
import { limits, loginKey } from '../security/rateLimit';

// Constant-format hash used to verify against when no user is found, so
// login takes the same ~300ms whether or not the username exists. Any
// valid-format hash works here — the password inside doesn't matter.
const DUMMY_HASH =
  '$argon2id$v=19$m=65536,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export const authRouter = router({
  register: publicProcedure.input(registerInputSchema).mutation(async ({ input, ctx }) => {
      enforceLimit(limits.register, ctx.ip);
      const findClash = () => ctx.prisma.user.findFirst({
        where: { OR: [{ email: input.email }, { username: input.username }] },
      });
      const conflict = (clash: { email: string }) => new TRPCError({
        code: 'CONFLICT',
        message: clash.email === input.email ? 'Email already in use' : 'Username already taken',
      });

      const existing = await findClash();
      if (existing) throw conflict(existing);

      const passwordHash = await hashPassword(input.password);

      let user;
      try {
        user = await ctx.prisma.user.create({
          data: { email: input.email, username: input.username, passwordHash },
        });
      } catch (err) {
        // two sign-ups for the same name/email can both pass the check above while hashing;
        // the unique index stops the second one, and it gets the same CONFLICT as a normal duplicate
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          const clash = await findClash();
          throw clash ? conflict(clash) : new TRPCError({ code: 'CONFLICT', message: 'Email or username already taken' });
        }
        throw err;
      }

      return {
        token: signToken(user.id, user.tokenVersion),
        user: { id: user.id, username: user.username, email: user.email },
      };
    }),

  login: publicProcedure.input(loginInputSchema).mutation(async ({ input, ctx }) => {
    const limitKey = loginKey(ctx.ip, input.username);
    enforceLimit(limits.loginByIp, ctx.ip);
    enforceLimit(limits.login, limitKey);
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
      limits.login.reset(limitKey);

      return {
        token: signToken(user.id, user.tokenVersion),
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