/* apps/api/src/auth/codes.ts */

import { createHash, randomInt } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import type { CodePurpose } from '@chessbox/shared';
import { sendCodeEmail } from '../email/mailer';
import { limits } from '../security/rateLimit';
import type { Context } from '../trpc';

// R7: 6-digit codes emailed to verify an address or reset a password. 15 minutes, 5 tries and one use
// make a slow hash unnecessary: only the SHA-256 is stored, compared in constant time
const CODE_LIFETIME_MS = 15 * 60_000;

const hashCode = (code: string) => createHash('sha256').update(code).digest('hex');

/**
 * counts a code request for `email` + `purpose` against the cooldown (60 s apart, 5 an hour), or throws
 * TOO_MANY_REQUESTS. Applies to addresses with no account too, so the answer never shows which have one.
 * Returns a function that takes the request back, for when the email could not be sent
 */
export function claimCodeSlot(email: string, purpose: CodePurpose) {
  const key = `${purpose}|${email}`;
  const waitMs = Math.max(limits.codeCooldown.retryIn(key), limits.codeHourly.retryIn(key));
  if (waitMs > 0) {
    throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: `Too many codes requested. Try again in ${Math.ceil(waitMs / 1000)} seconds.` });
  }
  limits.codeCooldown.hit(key);
  limits.codeHourly.hit(key);
  return () => {
    limits.codeCooldown.undo(key);
    limits.codeHourly.undo(key);
  };
}

/**
 * makes a new code for the user + purpose (any earlier unused one dies) and emails it. If the email
 * can't be sent the code is deleted, `release` gives the cooldown back, and the caller gets a message to retry
 */
export async function issueCode(prisma: Context['prisma'], user: { id: string; email: string }, purpose: CodePurpose, release: () => void) {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await prisma.emailCode.deleteMany({ where: { userId: user.id, purpose, usedAt: null } });
  const { id } = await prisma.emailCode.create({
    data: { userId: user.id, purpose, codeHash: hashCode(code), expiresAt: new Date(Date.now() + CODE_LIFETIME_MS) },
    select: { id: true },
  });

  try {
    await sendCodeEmail(user.email, code);
  } catch (err) {
    console.error('Failed to send code email:', err);
    await prisma.emailCode.delete({ where: { id } });
    release();
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: "Couldn't send the email. Try again in a minute." });
  }
}
