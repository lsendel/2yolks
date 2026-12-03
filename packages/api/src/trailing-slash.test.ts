import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import app, { trailingSlashRedirectPath } from './index';

describe('trailingSlashRedirectPath', () => {
  it('strips one or more trailing slashes on GET and HEAD', () => {
    expect(trailingSlashRedirectPath('GET', '/about/')).toBe('/about');
    expect(trailingSlashRedirectPath('HEAD', '/us/recipes/chimichangas/')).toBe('/us/recipes/chimichangas');
    expect(trailingSlashRedirectPath('GET', '/about//')).toBe('/about');
  });
  it('never redirects the root, other methods, /api or file-like paths', () => {
    expect(trailingSlashRedirectPath('GET', '/')).toBeNull();
    expect(trailingSlashRedirectPath('GET', '/about')).toBeNull();
    expect(trailingSlashRedirectPath('POST', '/about/')).toBeNull();
    expect(trailingSlashRedirectPath('GET', '/api/x/')).toBeNull();
    expect(trailingSlashRedirectPath('GET', '/api/')).toBeNull();
    expect(trailingSlashRedirectPath('GET', '/sitemap.xml/')).toBeNull();
    expect(trailingSlashRedirectPath('GET', '/img/a.webp/')).toBeNull();
  });
  it('cannot produce a protocol-relative redirect target', () => {
    expect(trailingSlashRedirectPath('GET', '//evil/')).toBe('/evil');
    expect(trailingSlashRedirectPath('GET', '//evil.com/')).toBeNull();
    expect(trailingSlashRedirectPath('GET', '///')).toBeNull();
  });
});

// Same in-memory D1 harness as slug-urls.test.ts.
let SQLITE: DatabaseSync;

function makeD1(sqlite: DatabaseSync): D1Database {
  const prepare = (sql: string) => {
    let bound: unknown[] = [];
    const stmt = () => sqlite.prepare(sql);
    return {
      bind(...values: unknown[]) {
        bound = values;
        return this;
      },
      async run() {
        const info = stmt().run(...(bound as never[]));
        return {
          success: true,
          meta: {
            changes: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes),
            changed_db: Number(info.changes) > 0,
            served_by: 'test',
          },
        };
      },
      async all() {
        return { results: stmt().all(...(bound as never[])), success: true, meta: { duration: 0, size_after: 0, rows_read: 0, rows_written: 0, changed_db: false, served_by: 'test' } };
      },
      async first(col?: string) {
        const row = stmt().get(...(bound as never[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (col) return row[col] ?? null;
        return row;
      },
      async raw() {
        const rows = stmt().all(...(bound as never[])) as Record<string, unknown>[];
        return rows.map((r) => Object.values(r));
      },
    };
  };
  const d1 = {
    prepare,
    async batch(statements: { run: () => Promise<unknown> }[]) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
    exec(sql: string) {
      sqlite.exec(sql);
      return Promise.resolve({ count: 0, duration: 0 });
    },
    dump() {
      throw new Error('not implemented');
    },
    withSession() {
      return d1;
    },
  };
  return d1 as unknown as D1Database;
}

function migratedD1(): D1Database {
  SQLITE = new DatabaseSync(':memory:');
  for (const file of ['0001_init.sql', '0002_mcp_blog.sql', '0003_quality_translation.sql', '0004_recipe_times_images.sql', '0005_recipe_slug_aliases.sql', '0006_user_accounts.sql', '0012_draft_photos.sql', '0013_review_feedback.sql', '0014_saved_recipes.sql']) {
    const sql = readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    SQLITE.exec(sql);
  }
  return makeD1(SQLITE);
}

describe('trailing slash on the worker', () => {
  const env = { ASSETS: { fetch: async () => new Response('', { status: 404 }) }, DB: migratedD1() } as never;
  it('301s a slash path whose slashless page exists and keeps the query', async () => {
    const res = await app.request('http://x.test/privacy/?a=1&b=2', {}, env);
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('/privacy?a=1&b=2');
  });
  it('keeps a direct 404 when the slashless path is not a page', async () => {
    const res = await app.request('http://x.test/nope-page/', {}, env);
    expect(res.status).toBe(404);
  });
  it('does not redirect a POST', async () => {
    const res = await app.request('http://x.test/nope-page/', { method: 'POST' }, env);
    expect(res.status).toBe(404);
  });
  it('leaves an unknown slashless path as a 404', async () => {
    const res = await app.request('http://x.test/nope-page', {}, env);
    expect(res.status).toBe(404);
  });
});
