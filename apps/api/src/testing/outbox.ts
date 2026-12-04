/* apps/api/src/testing/outbox.ts */

// what the mocked mailer "sent" (see setup.ts); tests read codes from here and can make the next send fail
export const outbox: { to: string; code: string }[] = [];

export const mailerControl = { failNext: false };

export async function fakeSendCodeEmail(to: string, code: string) {
  if (mailerControl.failNext) {
    mailerControl.failNext = false;
    throw new Error('Resend is down');
  }
  outbox.push({ to, code });
}

/** the last code emailed to `to` */
export const lastCodeFor = (to: string) => [...outbox].reverse().find(m => m.to === to)?.code;
