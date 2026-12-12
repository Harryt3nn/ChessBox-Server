/* apps/api/src/email/mailer.ts */

import { Resend } from 'resend';
import { env } from '../env';

// R7: the only email the server sends -- a 6-digit code for verifying an address or resetting a password
const FROM = 'ChessBox <noreply@harrytennant.dev>';

const resend = new Resend(env.resendApiKey);

/** emails `code` to `to`; throws if Resend refuses or can't be reached */
export async function sendCodeEmail(to: string, code: string) {
  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: 'Your ChessBox code',
    text: `Your ChessBox code is ${code}. It expires in 15 minutes. If you didn't ask for it, ignore this email.`,
  });
  if (error) throw new Error(`Resend refused the email: ${error.message}`);
}
