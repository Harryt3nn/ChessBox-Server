/*packages/shared/src/schemas/auth.ts*/


import { z } from 'zod';
import blacklist from '../data/blacklist.json';


const combinedBlacklist = [
  ...blacklist.system,
  ...blacklist.app,
  ...blacklist.chess,
].map((word) => word.toLowerCase());

export const usernameSchema = z
  .string()
  .min(3, 'Username must be at least 3 characters')
  .max(20, 'Username must be at most 20 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'Username can only contain letters, numbers, _ and -')
  .refine(
    (username) => !combinedBlacklist.includes(username.toLowerCase()),
    { message: 'This username is not allowed' }
  );



  export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(64, 'Password must be at most 64 characters');

  // login only checks the shape: the real check is against the database, and holding it to the
  // sign-up rules would lock out existing accounts if those rules are ever tightened
  export const loginInputSchema = z.object({
  username: z.string().min(1, 'Username is required').max(64),
  password: z.string().min(1, 'Password is required').max(128),
});
export type LoginInput = z.infer<typeof loginInputSchema>;


export const loginOutputSchema = z.object({
  user: z.object({
    id: z.string(),
    username: z.string(),
  }),
  token: z.string(),
});
export type LoginOutput = z.infer<typeof loginOutputSchema>;

// trimmed and lowercased before the format check, so the duplicate check on register is case-insensitive
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email());

export const registerInputSchema = z.object({
  email: emailSchema,
  username: usernameSchema,
  password: passwordSchema,
});


export type RegisterInput = z.infer<typeof registerInputSchema>;

// R7: sign-up no longer signs in; the emailed code does (auth.verifyEmail)
export const registerOutputSchema = z.object({
  needsVerification: z.literal(true),
  email: z.string(),
});
export type RegisterOutput = z.infer<typeof registerOutputSchema>;

// the current password is only checked against the stored hash, so it isn't held to today's
// password rules (an old password may predate them); the length cap still stops huge inputs
const currentPasswordSchema = z
  .string()
  .min(1, 'Enter your current password')
  .max(64, 'Password must be at most 64 characters');

export const changePasswordInputSchema = z.object({
  currentPassword: currentPasswordSchema,
  newPassword: passwordSchema,
});
export type ChangePasswordInput = z.infer<typeof changePasswordInputSchema>;

// D43: the password change revokes every token, so the caller must swap in this one
export const changePasswordOutputSchema = z.object({
  ok: z.literal(true),
  token: z.string(),
});
export type ChangePasswordOutput = z.infer<typeof changePasswordOutputSchema>;

export const changeUsernameInputSchema = z.object({
  password: currentPasswordSchema,
  newUsername: usernameSchema,
});
export type ChangeUsernameInput = z.infer<typeof changeUsernameInputSchema>;

// D62: deleting the account re-asks the password. Like the login form it only checks shape
export const deleteAccountInputSchema = z.object({
  password: z.string().min(1, 'Enter your password').max(128, 'Password must be at most 128 characters'),
});
export type DeleteAccountInput = z.infer<typeof deleteAccountInputSchema>;

export const deleteAccountOutputSchema = z.object({
  ok: z.literal(true),
});
export type DeleteAccountOutput = z.infer<typeof deleteAccountOutputSchema>;

// R7: emailed 6-digit codes, to verify an address after sign-up or to reset a forgotten password
export const codePurposeSchema = z.enum(['verify', 'reset']);
export type CodePurpose = z.infer<typeof codePurposeSchema>;

export const codeSchema = z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from the email');

export const sendCodeInputSchema = z.object({
  email: emailSchema,
  purpose: codePurposeSchema,
});
export type SendCodeInput = z.infer<typeof sendCodeInputSchema>;

// the same answer whether or not the address has an account, so nobody can find out which do
export const sendCodeOutputSchema = z.object({
  ok: z.literal(true),
});
export type SendCodeOutput = z.infer<typeof sendCodeOutputSchema>;

export const verifyEmailInputSchema = z.object({
  email: emailSchema,
  code: codeSchema,
});
export type VerifyEmailInput = z.infer<typeof verifyEmailInputSchema>;

// a right code signs in, so this is what login returns
export const verifyEmailOutputSchema = loginOutputSchema;
export type VerifyEmailOutput = z.infer<typeof verifyEmailOutputSchema>;

// forgot password: the emailed 'reset' code stands in for the old password; the new one meets the sign-up rules
export const resetPasswordInputSchema = z.object({
  email: emailSchema,
  code: codeSchema,
  newPassword: passwordSchema,
});
export type ResetPasswordInput = z.infer<typeof resetPasswordInputSchema>;

export const resetPasswordOutputSchema = z.object({
  ok: z.literal(true),
});
export type ResetPasswordOutput = z.infer<typeof resetPasswordOutputSchema>;
