/*apps/api/src/routers/auth.ts*/

import { TRPCError } from '@trpc/server';
import {
  loginInputSchema, registerInputSchema, registerOutputSchema, sendCodeInputSchema, sendCodeOutputSchema,
  verifyEmailInputSchema, verifyEmailOutputSchema, resetPasswordInputSchema, resetPasswordOutputSchema,
} from '@chessbox/shared';
import { Prisma } from '../generated/prisma/client';
import { hashPassword, verifyPassword } from '../auth/password';
import { signToken } from '../auth/token';
import { claimCodeSlot, consumeCode, issueCode, CODE_REJECTED } from '../auth/codes';
import { router, publicProcedure, protectedProcedure, enforceLimit } from '../trpc';
import { limits, loginKey } from '../security/rateLimit';

// Constant-format hash used to verify against when no user is found, so
// login takes the same ~300ms whether or not the username exists. Any
// valid-format hash works here — the password inside doesn't matter.
const DUMMY_HASH =
  '$argon2id$v=19$m=65536,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

// which unique index a P2002 broke. The classic engine names the fields in meta.target; through
// @prisma/adapter-pg it comes as the index name ("User_email_key") or the field list instead
function clashedOnEmail(err: Prisma.PrismaClientKnownRequestError) {
  const meta = err.meta as { target?: unknown; driverAdapterError?: { cause?: { constraint?: unknown } } } | undefined;
  return JSON.stringify(meta?.target ?? meta?.driverAdapterError?.cause?.constraint ?? null).includes('email');
}

export const authRouter = router({
  register: publicProcedure.input(registerInputSchema).output(registerOutputSchema).mutation(async ({ input, ctx }) => {
      enforceLimit(limits.register, ctx.ip);
      const existing = await ctx.prisma.user.findFirst({
        where: { OR: [{ email: input.email }, { username: input.username }] },
      });

      if (existing) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: existing.email === input.email ? 'Email already in use' : 'Username already taken',
        });
      }

      const passwordHash = await hashPassword(input.password);

      let user;
      try {
        user = await ctx.prisma.user.create({
          data: { email: input.email, username: input.username, passwordHash },
        });
      } catch (err) {
        // two sign-ups racing for one name / email both pass the check above; the unique index stops the second
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new TRPCError({ code: 'CONFLICT', message: clashedOnEmail(err) ? 'Email already in use' : 'Username already taken' });
        }
        throw err;
      }

      // R7: the account starts unverified and signs in through the emailed code. If the email can't go out
      // now (Resend down, or a code for this address was asked for in the last minute), the account still
      // exists and the code screen's "send again" covers it
      try {
        await issueCode(ctx.prisma, user, 'verify', claimCodeSlot(user.email, 'verify'));
      } catch (err) {
        if (!(err instanceof TRPCError)) throw err;
      }

      return { needsVerification: true as const, email: user.email };
    }),

  login: publicProcedure.input(loginInputSchema).mutation(async ({ input, ctx }) => {
    const limitKey = loginKey(ctx.ip, input.username);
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

      // only after the password, so this never tells a stranger anything
      if (!user.emailVerifiedAt) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Verify your email first' });
      }

      return {
        token: signToken(user.id, user.tokenVersion),
        user: { id: user.id, username: user.username },
      };
    }),

  // R7: 'verify' only reaches an existing unverified account, 'reset' any existing account. Every other
  // address gets the same answer (and the same cooldown) with no email, so this never shows who has an account
  sendCode: publicProcedure.input(sendCodeInputSchema).output(sendCodeOutputSchema).mutation(async ({ input, ctx }) => {
    enforceLimit(limits.codeRequests, ctx.ip);
    const release = claimCodeSlot(input.email, input.purpose);

    const user = await ctx.prisma.user.findUnique({ where: { email: input.email } });
    if (user && (input.purpose === 'reset' || !user.emailVerifiedAt)) {
      await issueCode(ctx.prisma, user, input.purpose, release);
    }
    return { ok: true as const };
  }),

  // R7: the emailed 'verify' code marks the address verified and signs in
  verifyEmail: publicProcedure.input(verifyEmailInputSchema).output(verifyEmailOutputSchema).mutation(async ({ input, ctx }) => {
    enforceLimit(limits.login, loginKey(ctx.ip, input.email));
    const user = await ctx.prisma.user.findUnique({ where: { email: input.email } });
    if (!user || !(await consumeCode(ctx.prisma, user.id, 'verify', input.code))) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: CODE_REJECTED });
    }

    await ctx.prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: user.emailVerifiedAt ?? new Date() } });
    return {
      token: signToken(user.id, user.tokenVersion),
      user: { id: user.id, username: user.username },
    };
  }),

  // R7: forgot password. A right 'reset' code sets the new password and signs every device out (D43);
  // it also proves the address, so an unverified account counts as verified from here
  resetPassword: publicProcedure.input(resetPasswordInputSchema).output(resetPasswordOutputSchema).mutation(async ({ input, ctx }) => {
    enforceLimit(limits.login, loginKey(ctx.ip, input.email));
    const user = await ctx.prisma.user.findUnique({ where: { email: input.email } });
    if (!user || !(await consumeCode(ctx.prisma, user.id, 'reset', input.code))) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: CODE_REJECTED });
    }

    await ctx.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await hashPassword(input.newPassword),
        tokenVersion: { increment: 1 },
        emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
      },
    });
    return { ok: true as const };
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