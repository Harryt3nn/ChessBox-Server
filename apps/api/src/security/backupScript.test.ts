import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// D71: runs the real scripts/backup-db.sh with a fake `docker` first on PATH and a scratch HOME,
// so nothing touches a real database or the real ~/chessbox-backups

const slash = (p: string) => p.replace(/\\/g, '/');
const repo = slash(fileURLToPath(new URL('../../../../', import.meta.url))).replace(/\/$/, '');
const script = `${repo}/scripts/backup-db.sh`;
const hasBash = !spawnSync('bash', ['-c', 'true']).error;

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};

let dir: string;
let home: string;
let backups: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chessbox-backup-'));
  home = join(dir, 'home');
  backups = join(home, 'chessbox-backups');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  mkdirSync(home);
  // records where it ran and with what, then prints a dump or fails partway through one
  const docker = join(dir, 'bin', 'docker');
  writeFileSync(docker, [
    '#!/usr/bin/env bash',
    'pwd > "$FAKE_LOG"; echo "$@" >> "$FAKE_LOG"',
    'echo "-- PostgreSQL database dump"',
    'if [ -n "${FAKE_FAIL:-}" ]; then echo "pg_dump: error: connection failed" >&2; exit 1; fi',
    'echo "CREATE TABLE users ();"',
    '',
  ].join('\n'));
  chmodSync(docker, 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (extra: Record<string, string> = {}) => spawnSync('bash', [script], {
  cwd: dir, // like cron, which starts somewhere other than the repo
  encoding: 'utf8',
  env: { ...process.env, HOME: slash(home), PATH: `${slash(join(dir, 'bin'))}:${process.env.PATH}`, FAKE_LOG: slash(join(dir, 'log')), ...extra },
});

describe.skipIf(!hasBash)('scripts/backup-db.sh', () => {
  it('dumps through compose from the repo root into a dated .sql.gz', () => {
    const res = run();
    expect(res.status, res.stderr).toBe(0);

    const out = join(backups, `chessbox-${today()}.sql.gz`);
    expect(gunzipSync(readFileSync(out)).toString()).toContain('CREATE TABLE users ();');
    expect(readdirSync(backups)).toEqual([`chessbox-${today()}.sql.gz`]);

    const [cwd, args] = readFileSync(join(dir, 'log'), 'utf8').trim().split('\n');
    expect(slash(cwd).toLowerCase()).toMatch(new RegExp(`${repo.split(':').pop()!.toLowerCase()}$`));
    expect(args).toBe('compose --env-file ./apps/api/.env exec -T postgres pg_dump -U chessbox chessbox');
  });

  it('fails, and leaves neither a backup nor a .tmp, when pg_dump fails', () => {
    const res = run({ FAKE_FAIL: '1' });
    expect(res.status).not.toBe(0);
    expect(existsSync(backups) ? readdirSync(backups) : []).toEqual([]);
  });

  it('deletes backups older than 7 days and keeps newer ones', () => {
    mkdirSync(backups);
    const aged = (name: string, days: number) => {
      const file = join(backups, name);
      writeFileSync(file, '');
      const t = Date.now() / 1000 - days * 86_400;
      utimesSync(file, t, t);
    };
    aged('chessbox-20261201.sql.gz', 8);
    aged('chessbox-20261206.sql.gz', 6);
    aged('notes.txt', 30); // not a backup, so left alone

    expect(run().status).toBe(0);
    expect(readdirSync(backups).sort()).toEqual(['chessbox-20261206.sql.gz', `chessbox-${today()}.sql.gz`, 'notes.txt'].sort());
  });

  // the dump holds every email and password hash; Windows has no POSIX modes to check
  it.skipIf(process.platform === 'win32')('writes the backup owner-only', () => {
    expect(run().status).toBe(0);
    const { mode } = statSync(join(backups, `chessbox-${today()}.sql.gz`));
    expect(mode & 0o077).toBe(0);
  });
});
