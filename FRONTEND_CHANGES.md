# ChessBox API: changes the frontend needs to know about

This covers the server's pre-deployment hardening pass (2026-11-30). Procedure names, the `Authorization: Bearer <token>` scheme, token lifetime (3 days) and the response shapes of `auth.*` and `connections.*` are **unchanged**. Existing tokens remain valid.

## Action required

### 1. New API base URL in production
The API is now served over HTTPS behind a reverse proxy, at the root of its own domain, with no port:

```
dev:   http://localhost:3001/trpc         (unchanged)
prod:  https://<API_DOMAIN>/trpc          (was http://<host>:3001/trpc)
```

Make the tRPC client URL configurable per environment. Port 3001 is no longer reachable from outside the server.

### 2. CORS is restricted to known origins
In production the API only answers browsers from origins listed in its `CORS_ORIGIN` setting. **Send the backend the exact origin(s) the web client is served from** (scheme + host + port, e.g. `https://chessbox.app`). Native mobile apps don't send `Origin` and aren't affected. In development any origin is still allowed.

### 3. Batches are capped at 10 calls
A batched request with more than 10 procedure calls is rejected with `BAD_REQUEST` ("Batch call exceeds maximum size"). Set the batch link's limit to match:

```ts
httpBatchLink({ url, maxItems: 10, headers: () => ({ authorization: `Bearer ${token}` }) })
```

### 4. Handle rate limiting on login and register
`auth.login` and `auth.register` **share** a limit of **10 attempts per IP per 15 minutes**. Over the limit, they fail with:

- tRPC code `TOO_MANY_REQUESTS` (HTTP 429)
- message: `Too many attempts. Try again in N seconds.`

Show that message to the user (it's safe to display as-is) and don't auto-retry.

There is also a coarse limit of **300 HTTP requests per minute per IP** across the whole API. Hitting it returns a plain HTTP 429 that is *not* in tRPC's error format, so the client sees a generic `TRPCClientError`. Normal use shouldn't get near it. If it happens, treat it as "try again shortly" and don't retry in a tight loop (for example, from a polling query or a retry link).

### 5. Mirror the shared schema changes
If the client keeps its own copy of `@chessbox/shared` (it was split out of the monorepo), update it to match. The changes:

```ts
// packages/shared/src/schemas/auth.ts

// Emails are trimmed and lowercased before validation.
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email());

// Login only checks shape now. It no longer applies the sign-up rules
// (username format/blacklist, password min 8), so tightening those later
// can't lock existing users out.
export const loginInputSchema = z.object({
  username: z.string().min(1, 'Username is required').max(64),
  password: z.string().min(1, 'Password is required').max(128),
});
```

```ts
// packages/shared/src/schemas/connections.ts
export const connectPlatformUsernameSchema = z
  .string()
  .min(1, 'Username is required')
  .max(50, 'Username must be at most 50 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'Username can only contain letters, numbers, _ and -');
```

`registerInputSchema`, `usernameSchema`, `passwordSchema` and all output schemas are unchanged.

## Behaviour changes (check, probably no code change)

| Area | Before | After |
|---|---|---|
| `user.me` response | Entire DB row, **including `passwordHash`** | `{ id, username, email, createdAt, lichessName, chesscomName }`. Remove any reference to `passwordHash`. `auth.me` is unchanged and is the better endpoint to use. |
| Register: email | Stored as typed; `A@x.com` and `a@x.com` could be two accounts | Trimmed and lowercased. The `user.email` in the register response comes back lowercased. Duplicate check is case-insensitive. |
| Register: simultaneous duplicate sign-ups | Occasionally `INTERNAL_SERVER_ERROR` | Always `CONFLICT` with `Email already in use` / `Username already taken` |
| Login: bad input format | Zod field errors (e.g. "Username must be at least 3 characters") | Any non-empty username and password pass validation; wrong credentials still give `UNAUTHORIZED` "Invalid credentials" |
| Connect Lichess / Chess.com | Any string; could hang if the provider was slow | Usernames must be `[A-Za-z0-9_-]` (`BAD_REQUEST` otherwise). Provider lookup times out after 5s and returns `INTERNAL_SERVER_ERROR` "Failed to reach Lichess" / "Failed to reach Chess.com" |
| Error payloads | Included `error.data.stack` | In production, `data.stack` is gone. Use `error.message` and `error.data.code` |
| `GET /` | `{ hello: 'world' }` | Removed. Use `GET /health` (200 `{status:'ok'}`, or 503 when the database is down) for connectivity checks |

## Error codes the client may now see

| `error.data.code` | HTTP | When |
|---|---|---|
| `TOO_MANY_REQUESTS` | 429 | Login/register rate limit (see §4) |
| `BAD_REQUEST` | 400 | Invalid input (incl. new connect-username rule), or batch > 10 calls |
| `CONFLICT` | 409 | Register with a taken email/username |
| `UNAUTHORIZED` | 401 | Bad credentials, or missing/expired/invalid token |
| `NOT_FOUND` | 404 | `auth.me` user gone; Lichess/Chess.com account doesn't exist |
| `INTERNAL_SERVER_ERROR` | 500 | Provider unreachable/timeout, or a server fault |
