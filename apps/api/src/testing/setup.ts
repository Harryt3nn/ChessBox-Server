/* apps/api/src/testing/setup.ts */

import { vi } from 'vitest';
import { fakeSendCodeEmail } from './outbox';

// every test file gets the in-memory mailer; mailer.test.ts tests the real module against a mocked Resend
vi.mock('../email/mailer', () => ({ sendCodeEmail: fakeSendCodeEmail }));
