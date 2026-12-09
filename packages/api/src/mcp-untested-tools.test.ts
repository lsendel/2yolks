// Direct MCP call tests for tools that had no positive-path test elsewhere:
// blog.get, blog.update_draft, search.gap_logs, sources.list, sources.update.
// Tests only: in-memory D1, no network, no production data. Helpers copied from mcp.test.ts.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { COUNTRIES, LOCALES, contributorSlug } from '@2yolks/contracts';
import app from './index';

const ADMIN_KEY = 'test-admin-key-0000000000';
const READ_KEY = 'test-read-key-00000000000';
const EDITOR_KEY = 'test-editor-key-000000000';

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
        return {
          results: stmt().all(...(bound as never[])),
          success: true,
          meta: { duration: 0, size_after: 0, rows_read: 0, rows_written: 0, changed_db: false, served_by: 'test' },
        };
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
  const sqlite = new DatabaseSync(':memory:');
  for (const file of ['0001_init.sql', '0002_mcp_blog.sql', '0003_quality_translation.sql', '0004_recipe_times_images.sql', '0005_recipe_slug_aliases.sql', '0006_user_accounts.sql', '0007_search_gap_logs.sql', '0008_recipe_test_reports.sql', '0009_ai_capture_budget.sql', '0010_test_report_photos.sql', '0012_draft_photos.sql', '0013_review_feedback.sql', '0014_saved_recipes.sql']) {
    const sql = readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    sqlite.exec(sql);
  }
  return makeD1(sqlite);
}

function makeR2() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  return {
    objects,
    async put(key: string, value: Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) {
      objects.set(key, { bytes: value, contentType: opts?.httpMetadata?.contentType });
      return { key };
    },
    async get(key: string) {
      const o = objects.get(key);
      if (!o) return null;
      return { body: new Response(o.bytes.slice().buffer as ArrayBuffer).body, httpMetadata: { contentType: o.contentType } };
    },
  };
}

let R2 = makeR2();

function env(db: D1Database, extra: Record<string, unknown> = {}) {
  return {
    DB: db,
    IMAGES: R2,
    ADMIN_MCP_API_KEY: ADMIN_KEY,
    MCP_READ_KEY: READ_KEY,
    MCP_NAMED_KEYS: JSON.stringify([{ name: 'harvester-1', key: EDITOR_KEY, role: 'editor' }]),
    ALLOW_DEMO_SEED: 'false',
    CANONICAL_ORIGIN: 'https://2yolks.com',
    ...extra,
  };
}

function rpc(method: string, params?: unknown, id = 1) {
  return { jsonrpc: '2.0', id, method, params };
}

function call(token: string | null, method: string, params?: unknown, extra: Record<string, unknown> = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  return app.request(
    'https://2yolks.com/api/admin/mcp',
    { method: 'POST', headers, body: JSON.stringify(rpc(method, params)) },
    env(DB, extra),
  );
}

// Per-test database, swapped via closure.
let DB: D1Database;

async function toolCall(token: string, name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const res = await call(token, 'tools/call', { name, arguments: args }, extra);
  const body = (await res.json()) as {
    result?: { content?: { text: string }[]; isError?: boolean };
    error?: { code: number; message: string };
  };
  const text = body.result?.content?.[0]?.text;
  return {
    status: res.status,
    rpcError: body.error,
    isError: body.result?.isError === true,
    data: text ? (JSON.parse(text) as Record<string, unknown>) : undefined,
  };
}

const RECIPE = {
  source: { name: 'Test Kitchen', url: 'https://example.com/r', license: 'CC0-1.0' },
  originCountry: 'us',
  locales: [
    {
      country: 'us',
      lang: 'en',
      title: 'Test Pancakes',
      intro: 'Draft: not yet tested in a kitchen.',
      ingredients: ['2 cups flour', '2 eggs', '1 cup milk', '1 tsp salt'],
      steps: ['Mix.', 'Cook 2 minutes per side.', 'Serve.'],
    },
  ],
};

describe('MCP tools without a prior positive-path test', () => {
  beforeEach(() => {
    DB = migratedD1();
    R2 = makeR2();
  });

  it('sources.list returns the source with license and rights status, and is viewer-readable', async () => {
    const created = await toolCall(EDITOR_KEY, 'recipes.create_draft', { ...RECIPE, confirmed: true });
    const sourceId = created.data?.['source_id'] as string;
    const res = await toolCall(READ_KEY, 'sources.list', {});
    expect(res.isError).toBe(false);
    const sources = res.data?.['sources'] as { id: string; name: string; license: string; cleared_at: string | null }[];
    const mine = sources.find((s) => s.id === sourceId);
    expect(mine?.name).toBe('Test Kitchen');
    expect(mine?.license).toBe('CC0-1.0');
    expect(mine?.cleared_at).toBeNull();
  });

  it('sources.update changes fields, audits, honors dry run, and validates input', async () => {
    const created = await toolCall(EDITOR_KEY, 'recipes.create_draft', { ...RECIPE, confirmed: true });
    const sourceId = created.data?.['source_id'] as string;

    // editors and viewers cannot update
    expect((await toolCall(EDITOR_KEY, 'sources.update', { id: sourceId, name: 'X', confirmed: true })).isError).toBe(true);
    expect((await toolCall(READ_KEY, 'sources.update', { id: sourceId, name: 'X', confirmed: true })).isError).toBe(true);

    // dry run writes nothing
    const dry = await toolCall(ADMIN_KEY, 'sources.update', { id: sourceId, name: 'Dry Name' });
    expect(dry.data?.['dry_run']).toBe(true);
    const before = await toolCall(READ_KEY, 'sources.list', {});
    expect((before.data?.['sources'] as { id: string; name: string }[]).find((s) => s.id === sourceId)?.name).toBe('Test Kitchen');

    // confirmed update lands and is visible through sources.list
    const done = await toolCall(ADMIN_KEY, 'sources.update', { id: sourceId, name: 'Renamed Kitchen', notes: 'checked', confirmed: true });
    expect(done.isError).toBe(false);
    expect(done.data?.['updated']).toEqual(['name', 'notes']);
    const after = await toolCall(READ_KEY, 'sources.list', {});
    expect((after.data?.['sources'] as { id: string; name: string; notes: string }[]).find((s) => s.id === sourceId)).toMatchObject({
      name: 'Renamed Kitchen',
      notes: 'checked',
    });
    const audit = await DB.prepare("SELECT COUNT(*) AS n FROM mcp_audit WHERE tool = 'sources.update' AND entity_id = ?").bind(sourceId).first<{ n: number }>();
    expect(audit?.n).toBe(1);

    // validation
    const http = await toolCall(ADMIN_KEY, 'sources.update', { id: sourceId, url: 'http://insecure.example', confirmed: true });
    expect(http.isError).toBe(true);
    expect((http.data as { error: string }).error).toMatch(/https/);
    const none = await toolCall(ADMIN_KEY, 'sources.update', { id: sourceId, confirmed: true });
    expect((none.data as { error: string }).error).toMatch(/no fields/);
    const missing = await toolCall(ADMIN_KEY, 'sources.update', { id: 'nope', name: 'X', confirmed: true });
    expect((missing.data as { error: string }).error).toMatch(/not found/);
  });

  it('search.gap_logs lists newest first and clamps the limit', async () => {
    for (const q of ['alpha dish', 'beta dish', 'gamma dish']) {
      await DB.prepare('INSERT INTO search_gap_logs (query, locale) VALUES (?, ?)').bind(q, 'en').run();
    }
    const all = await toolCall(READ_KEY, 'search.gap_logs', {});
    expect(all.isError).toBe(false);
    const logs = all.data?.['logs'] as { query: string }[];
    expect(logs.map((l) => l.query)).toEqual(['gamma dish', 'beta dish', 'alpha dish']);
    const one = await toolCall(READ_KEY, 'search.gap_logs', { limit: 1 });
    expect((one.data?.['logs'] as unknown[]).length).toBe(1);
    const huge = await toolCall(READ_KEY, 'search.gap_logs', { limit: 100000 });
    expect((huge.data?.['logs'] as unknown[]).length).toBe(3);
    const empty = await toolCall(ADMIN_KEY, 'search.gap_logs', { limit: -5 });
    expect((empty.data?.['logs'] as unknown[]).length).toBe(1);
  });

  it('blog.get returns a post with all locales, 404s unknown ids, requires id', async () => {
    const created = await toolCall(EDITOR_KEY, 'blog.create_draft', {
      author: 'harvester-1',
      confirmed: true,
      locales: [
        { country: 'us', lang: 'en', title: 'Why Two Yolks', body: '# Hello\n\nFirst post.' },
        { country: 'mx', lang: 'es', title: 'Por Que Dos Yemas', body: '# Hola\n\nPrimer post.' },
      ],
    });
    const id = created.data?.['id'] as string;
    const got = await toolCall(READ_KEY, 'blog.get', { id });
    expect(got.isError).toBe(false);
    expect((got.data?.['post'] as { id: string; author: string }).id).toBe(id);
    expect((got.data?.['post'] as { author: string }).author).toBe('harvester-1');
    const locales = got.data?.['locales'] as { country: string; lang: string; status: string }[];
    expect(locales.map((l) => `${l.country}/${l.lang}/${l.status}`).sort()).toEqual(['mx/es/draft', 'us/en/draft']);
    const unknown = await toolCall(READ_KEY, 'blog.get', { id: 'missing' });
    expect((unknown.data as { error: string }).error).toMatch(/not found/);
    const noId = await toolCall(READ_KEY, 'blog.get', {});
    expect((noId.data as { error: string }).error).toMatch(/id required/);
  });

  it('blog.update_draft edits draft locales atomically, refuses published ones and unknown locales', async () => {
    const created = await toolCall(EDITOR_KEY, 'blog.create_draft', {
      author: 'harvester-1',
      confirmed: true,
      locales: [
        { country: 'us', lang: 'en', title: 'Why Two Yolks', body: '# Hello\n\nFirst post.' },
        { country: 'mx', lang: 'es', title: 'Por Que Dos Yemas', body: '# Hola\n\nPrimer post.' },
      ],
    });
    const id = created.data?.['id'] as string;

    // viewers cannot edit
    expect((await toolCall(READ_KEY, 'blog.update_draft', { id, locales: [{ country: 'us', lang: 'en', title: 'X' }], confirmed: true })).isError).toBe(true);

    // dry run writes nothing
    const dry = await toolCall(EDITOR_KEY, 'blog.update_draft', { id, locales: [{ country: 'us', lang: 'en', title: 'Dry' }] });
    expect(dry.data?.['dry_run']).toBe(true);
    expect(((await toolCall(READ_KEY, 'blog.get', { id })).data?.['locales'] as { title: string }[]).map((l) => l.title)).not.toContain('Dry');

    // confirmed edit lands
    const ok = await toolCall(EDITOR_KEY, 'blog.update_draft', {
      id,
      locales: [{ country: 'us', lang: 'en', title: 'Why Two Yolks, Revised', excerpt: 'New intro' }],
      confirmed: true,
    });
    expect(ok.isError).toBe(false);
    expect(ok.data?.['updated']).toEqual(['us/en']);
    const after = await toolCall(READ_KEY, 'blog.get', { id });
    const en = (after.data?.['locales'] as { country: string; title: string; excerpt: string }[]).find((l) => l.country === 'us');
    expect(en).toMatchObject({ title: 'Why Two Yolks, Revised', excerpt: 'New intro' });

    // a bad entry means nothing is applied (no partial write)
    const bad = await toolCall(EDITOR_KEY, 'blog.update_draft', {
      id,
      locales: [
        { country: 'mx', lang: 'es', title: 'Cambiado' },
        { country: 'us', lang: 'fr', title: 'Pas la' },
      ],
      confirmed: true,
    });
    expect(bad.isError).toBe(true);
    expect((bad.data as { error: string }).error).toMatch(/locale not found/);
    const mx = ((await toolCall(READ_KEY, 'blog.get', { id })).data?.['locales'] as { country: string; title: string }[]).find((l) => l.country === 'mx');
    expect(mx?.title).toBe('Por Que Dos Yemas');

    // published locales are not editable
    await toolCall(ADMIN_KEY, 'blog.publish', { id, country: 'us', lang: 'en', confirmed: true, review: 'Vetted by Luis, original text' });
    const locked = await toolCall(EDITOR_KEY, 'blog.update_draft', { id, locales: [{ country: 'us', lang: 'en', title: 'Nope' }], confirmed: true });
    expect(locked.isError).toBe(true);
    expect((locked.data as { error: string }).error).toMatch(/only draft/);

    // empty input
    const empty = await toolCall(EDITOR_KEY, 'blog.update_draft', { id, locales: [], confirmed: true });
    expect((empty.data as { error: string }).error).toMatch(/non-empty/);
  });
});
