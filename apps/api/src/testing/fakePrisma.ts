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

interface CodeRow {
  id: string;
  userId: string;
  purpose: 'verify' | 'reset';
  codeHash: string;
  expiresAt: Date;
  tries: number;
  usedAt: Date | null;
  createdAt: Date;
}

// the bits of Prisma's filter syntax the code queries use: equals (incl. null), lt and gt
type Filter = Record<string, unknown>;
const passes = (value: unknown, cond: unknown) => {
  if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
    const { lt, gt } = cond as { lt?: number | Date; gt?: number | Date };
    return (lt === undefined || (value as number) < (lt as number)) && (gt === undefined || (value as number) > (gt as number));
  }
  return value instanceof Date && cond instanceof Date ? value.getTime() === cond.getTime() : value === cond;
};
const codeMatches = (row: CodeRow, where: Filter) => Object.entries(where).every(([key, cond]) => passes(row[key as keyof CodeRow], cond));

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
      // EmailCode rows go with their user (onDelete: Cascade)
      codes.splice(0, codes.length, ...codes.filter(c => c.userId !== rows[index].id));
      return rows.splice(index, 1)[0];
    },
  };

  const codes: CodeRow[] = [];
  let codeIds = 0;
  const emailCode = {
    findFirst: async ({ where }: { where: Filter }) => {
      const found = codes.filter(c => codeMatches(c, where)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
      return found ? { ...found } : null;
    },
    create: async ({ data }: { data: Pick<CodeRow, 'userId' | 'purpose' | 'codeHash' | 'expiresAt'> }) => {
      if (!rows.some(r => r.id === data.userId)) throw new Error('Foreign key constraint violated');
      const row = { id: `code-${++codeIds}`, tries: 0, usedAt: null, createdAt: new Date(), ...data };
      codes.push(row);
      return { ...row };
    },
    updateMany: async ({ where, data }: { where: Filter; data: { tries?: { increment: number }; usedAt?: Date } }) => {
      const hit = codes.filter(c => codeMatches(c, where));
      for (const c of hit) {
        if (data.tries) c.tries += data.tries.increment;
        if (data.usedAt) c.usedAt = data.usedAt;
      }
      return { count: hit.length };
    },
    deleteMany: async ({ where }: { where: Filter }) => {
      const before = codes.length;
      codes.splice(0, codes.length, ...codes.filter(c => !codeMatches(c, where)));
      return { count: before - codes.length };
    },
    delete: async ({ where }: { where: { id: string } }) => {
      const index = codes.findIndex(c => c.id === where.id);
      if (index === -1) throw new Prisma.PrismaClientKnownRequestError('Record to delete does not exist', { code: 'P2025', clientVersion: 'test' });
      return codes.splice(index, 1)[0];
    },
  };

  return { rows, codes, prisma: { user, emailCode } as unknown as Context['prisma'] };
}
