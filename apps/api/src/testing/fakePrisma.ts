/* apps/api/src/testing/fakePrisma.ts */

import { Prisma } from '../generated/prisma/client';
import type { Context } from '../trpc';

// just enough of prisma.user for the routers, backed by an array, so router tests run without Postgres

interface UserRow {
  id: string;
  username: string;
  email: string;
  passwordHash: string;
  createdAt: Date;
  lichessName: string | null;
  chesscomName: string | null;
  tokenVersion: number;
  emailVerifiedAt: Date | null;
}

type Where = Partial<Pick<UserRow, 'id' | 'username' | 'email'>>;

const matches = (row: UserRow, where: Where) =>
  Object.entries(where).every(([key, value]) => row[key as keyof UserRow] === value);

function pick(row: UserRow, select?: Record<string, boolean>) {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).filter(k => select[k]).map(k => [k, row[k as keyof UserRow]]));
}

export function fakePrisma(seed: Partial<UserRow>[] = []) {
  const rows: UserRow[] = seed.map((r, i) => ({
    id: `user-${i}`,
    username: `user${i}`,
    email: `user${i}@example.com`,
    passwordHash: '',
    createdAt: new Date(0),
    lichessName: null,
    chesscomName: null,
    tokenVersion: 0,
    // seeded accounts are verified, like every account from before R7 (D67)
    emailVerifiedAt: new Date(0),
    ...r,
  }));

  // the field whose unique index `data` would break, if any
  const uniqueClash = (data: Partial<UserRow>, self?: UserRow) =>
    (['username', 'email'] as const).find(field => data[field] && rows.some(r => r !== self && r[field] === data[field]));
  // shaped like the error @prisma/adapter-pg gives on Postgres: the index name, no meta.target
  const p2002 = (field: string) => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { modelName: 'User', driverAdapterError: { cause: { kind: 'UniqueConstraintViolation', constraint: { index: `User_${field}_key` } } } },
  });

  const user = {
    findUnique: async ({ where, select }: { where: Where; select?: Record<string, boolean> }) => {
      const row = rows.find(r => matches(r, where));
      return row ? pick(row, select) : null;
    },
    findFirst: async ({ where }: { where: { OR: Where[] } }) => rows.find(r => where.OR.some(w => matches(r, w))) ?? null,
    create: async ({ data }: { data: Pick<UserRow, 'username' | 'email' | 'passwordHash'> }) => {
      const clash = uniqueClash(data);
      if (clash) throw p2002(clash);
      const row = { id: `user-${rows.length}`, createdAt: new Date(), lichessName: null, chesscomName: null, tokenVersion: 0, emailVerifiedAt: null, ...data };
      rows.push(row);
      return row;
    },
    update: async ({ where, data, select }: { where: Where; data: Partial<Omit<UserRow, 'tokenVersion'>> & { tokenVersion?: { increment: number } }; select?: Record<string, boolean> }) => {
      const row = rows.find(r => matches(r, where));
      if (!row) throw new Error('Record to update not found');
      const { tokenVersion, ...fields } = data;
      const clash = uniqueClash(fields, row);
      if (clash) throw p2002(clash);
      Object.assign(row, fields);
      if (tokenVersion) row.tokenVersion += tokenVersion.increment;
      return pick(row, select);
    },
    delete: async ({ where }: { where: Where }) => {
      const index = rows.findIndex(r => matches(r, where));
      if (index === -1) throw new Prisma.PrismaClientKnownRequestError('Record to delete does not exist', { code: 'P2025', clientVersion: 'test' });
      return rows.splice(index, 1)[0];
    },
  };

  return { rows, prisma: { user } as unknown as Context['prisma'] };
}
