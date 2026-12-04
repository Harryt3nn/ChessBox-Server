import { beforeEach, describe, expect, it, vi } from 'vitest';

// the real mailer, with the Resend client stubbed so nothing leaves the machine
vi.unmock('./mailer');
const calls: unknown[] = [];
let respond: () => Promise<unknown> = async () => ({ data: { id: 'email-1' }, error: null });
vi.mock('resend', () => ({ Resend: class { emails = { send: (payload: unknown) => { calls.push(payload); return respond(); } }; } }));
const { sendCodeEmail } = await import('./mailer');

beforeEach(() => {
  calls.length = 0;
  respond = async () => ({ data: { id: 'email-1' }, error: null });
});

describe('sendCodeEmail', () => {
  it('sends the code as plain text from the ChessBox address', async () => {
    await sendCodeEmail('h@example.com', '123456');
    expect(calls).toEqual([{
      from: 'ChessBox <noreply@harrytennant.dev>',
      to: 'h@example.com',
      subject: 'Your ChessBox code',
      text: "Your ChessBox code is 123456. It expires in 15 minutes. If you didn't ask for it, ignore this email.",
    }]);
  });

  it('throws when Resend answers with an error', async () => {
    respond = async () => ({ data: null, error: { message: 'domain not verified', statusCode: 403, name: 'validation_error' } });
    await expect(sendCodeEmail('h@example.com', '123456')).rejects.toThrow('domain not verified');
  });

  it('throws when Resend cannot be reached', async () => {
    respond = async () => { throw new TypeError('fetch failed'); };
    await expect(sendCodeEmail('h@example.com', '123456')).rejects.toThrow('fetch failed');
  });
});

describe('RESEND_API_KEY', () => {
  it('stops the server at startup when it is missing', async () => {
    vi.resetModules();
    vi.stubEnv('RESEND_API_KEY', '');
    await expect(import('../env')).rejects.toThrow('Missing required environment variable RESEND_API_KEY');
    vi.unstubAllEnvs();
  });
});
