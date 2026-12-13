# ChessBox API: changes the frontend needs to know about

This covers the server's pre-deployment hardening pass, corrected on 2026-12-01 after a pen test that checked every claim below against the server. `apps/api/src/security/frontendClaims*.test.ts` now checks each statement in this document, so it can't drift from the server again.

Procedure names, the `Authorization: Bearer <token>` scheme, token lifetime (3 days) and the response shapes of `auth.*` and `connections.*` are **unchanged**. Existing tokens remain valid.

## Action required

### 1. New API base URL in production
The API is now served over HTTPS through a Cloudflare Tunnel, at the root of its own domain, with no port:

```
dev:   http://localhost:3001/trpc         (unchanged)
prod:  https://<API_DOMAIN>/trpc          (was http://<host>:3001/trpc)
```

Make the tRPC client URL configurable per environment. Port 3001 is no longer reachable from outside the server.

### 2. CORS is restricted to known origins
The API only answers browsers from origins in its `CORS_ORIGINS` setting, **in development too**. The defaults:

- **Development:** `http://localhost:3000` (Electron dev server) and `null` (the packaged app, which loads from `file://` and sends `Origin: null`).
- **Production (compose):** the same two, `null,http://localhost:3000`.

If the client is ever served from another origin, send the backend the exact origin (scheme + host + port). Clients that send no `Origin` header (native apps, scripts) aren't affected.

### 3. Batches are capped at 10 calls
A batched request with more than 10 procedure calls is rejected with `BAD_REQUEST` ("Batch call exceeds maximum size"). Set the batch link's limit to match:

```ts
httpBatchLink({ url, maxItems: 10, headers: () => ({ authorization: `Bearer ${token}` }) })
```

### 4. Handle rate limiting on login and register
Login and register have **separate** limits:

| Action | Limit |
|---|---|
| `auth.login` | 10 attempts per IP **+ username** per 15 minutes; a successful login resets the count. **Also** 30 attempts per IP across all usernames per 15 minutes, which success does *not* reset. Password re-checks in `user.changePassword` / `user.changeUsername` count toward both limits |
| `auth.register` | 5 per IP per hour |

Over the limit, they fail with:

- tRPC code `TOO_MANY_REQUESTS` (HTTP 429)
- message: `Too many attempts. Please try again in N minutes.` (`minute` when N is 1)

Show that message to the user (it's safe to display as-is) and don't auto-retry.

There is also a coarse limit of **300 HTTP requests per minute per IP** across the whole API. Hitting it returns a plain HTTP 429 with body `{"error":"Too many requests"}` and a `Retry-After` header. That body is *not* in tRPC's error format, so the client sees a generic `TRPCClientError`. Normal use shouldn't get near this limit. If it happens, treat it as "try again shortly" and don't retry in a tight loop (for example, from a polling query or a retry link).

### 5. Mirror the shared schema changes
If the client keeps its own copy of `@chessbox/shared`, update it to match:

```ts
// packages/shared/src/schemas/auth.ts
// Emails are trimmed and lowercased before validation.
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email());
```

```ts
// packages/shared/src/schemas/connections.ts
export const connectPlatformUsernameSchema = z
  .string()
  .trim()
  .min(1, 'Username is required')
  .max(50, 'Username must be at most 50 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'Username can only contain letters, numbers, _ and -');
```

`loginInputSchema` is **unchanged**: it still applies the sign-up rules (`usernameSchema`: 3–20 chars of `[A-Za-z0-9_-]`, not blacklisted; `passwordSchema`: 8–64 chars). Input that breaks them gets `BAD_REQUEST` with the first readable message, not `UNAUTHORIZED`. `registerInputSchema`, `usernameSchema` and `passwordSchema` are also unchanged.

## Behaviour changes (check, probably no code change)

| Area | Before | After |
|---|---|---|
| `user.me` response | Entire DB row, **including `passwordHash`** | `{ id, username, email, lichessName, chesscomName }`, the same fields as `auth.me`. Remove any reference to `passwordHash` |
| Register: email | Stored as typed; `A@x.com` and `a@x.com` could be two accounts | Trimmed and lowercased. The `user.email` in the register response comes back lowercased. The duplicate check is effectively case-insensitive |
| Register: simultaneous duplicate sign-ups | Occasionally `INTERNAL_SERVER_ERROR` | Exactly one succeeds; the other gets `CONFLICT` with `Email already in use` / `Username already taken` |
| Connect Lichess / Chess.com | Any string; could hang if the provider was slow | Usernames must be `[A-Za-z0-9_-]`, max 50 (`BAD_REQUEST` otherwise). If the provider is unreachable or takes more than 8 s, the call fails with `BAD_GATEWAY` "Failed to reach Lichess" / "Failed to reach Chess.com" |
| Error payloads | Included `error.data.stack` | In production, `data.stack` is gone and internal errors say "Something went wrong. Please try again." Use `error.message` and `error.data.code` |
| Health check | `GET /` → `{ hello: 'world' }` | `GET /health` → `200 {"status":"ok"}`, or `503 {"status":"error"}` when the database is down. Use this for connectivity checks. `GET /` is gone (404) |
| Changing password | (new) | `user.changePassword` signs out every other device and returns a fresh token for this one. Store it, or this device gets signed out too |

## Error codes the client may now see

| `error.data.code` | HTTP | When |
|---|---|---|
| `TOO_MANY_REQUESTS` | 429 | Login/register rate limit (see §4) |
| `BAD_REQUEST` | 400 | Invalid input (incl. login input that breaks sign-up rules, and the connect-username rule), or batch > 10 calls |
| `CONFLICT` | 409 | Register with a taken email/username (including simultaneous sign-ups), or changing to a taken username |
| `UNAUTHORIZED` | 401 | Bad credentials, or a missing, expired, forged or revoked token (e.g. after a password change on another device) |
| `NOT_FOUND` | 404 | `auth.me` user gone; Lichess/Chess.com account doesn't exist |
| `BAD_GATEWAY` | 502 | Lichess/Chess.com unreachable or slower than 8 s |
| `INTERNAL_SERVER_ERROR` | 500 | A server fault |

## Pen test corrections (2026-12-01)

A pen test checked every claim in the earlier version of this document against the server. 17 of 31 held. Here's what happened to the rest.

**Fixed on the server, so the earlier claim is now true:**

1. **Email case (security).** `H@Example.com` could sign up while `h@example.com` existed, giving one person two accounts. Emails are now trimmed and lowercased before validation. Migration `20261201120000_normalize_emails` lowercases existing rows (it skips any row that would collide with another account; those need a manual decision).
2. **Simultaneous duplicate sign-ups (security/robustness).** Two sign-ups racing for the same email or username returned a raw `INTERNAL_SERVER_ERROR` from the database's unique constraint. That error is now caught and answered with the same `CONFLICT` as a normal duplicate.
3. **`GET /health` didn't exist.** Both this document and the compose healthcheck depended on it, so the proxy in front of the API (Caddy then, cloudflared now) would never have started. It now exists, checks the database with a 2 s cap, and is what the compose healthcheck calls.

**Corrected in this document to match the server, which was already reasonable:**

4. Login and register limits are separate (10 per IP + username per 15 min for login, 5 per IP per hour for register), not one shared 10 per IP.
5. The rate-limit message says "Please try again in N minutes.", not "Try again in N seconds."
6. Login validates with the sign-up rules; it doesn't only check shape.
7. CORS is an allow-list in development too, and the setting is `CORS_ORIGINS`, not `CORS_ORIGIN`.
8. `user.me` doesn't include `createdAt`.
9. An unreachable provider is `BAD_GATEWAY`, not `INTERNAL_SERVER_ERROR`, and the timeout is 8 s, not 5 s.
10. `GET /` wasn't removed.
