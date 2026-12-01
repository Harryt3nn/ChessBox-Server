-- Emails are now trimmed and lowercased on sign-up. Bring existing rows in line so the
-- duplicate check (an exact match on the stored value) also catches accounts made before.
-- A row is skipped if lowercasing it would collide with another account; those pairs need a
-- manual decision and are left as they are.
UPDATE "User" AS u
SET email = lower(trim(u.email))
WHERE u.email <> lower(trim(u.email))
  AND NOT EXISTS (
    SELECT 1 FROM "User" AS o
    WHERE o.id <> u.id AND lower(trim(o.email)) = lower(trim(u.email))
  );
