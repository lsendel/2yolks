import { describe, expect, it } from 'vitest';
import { MIN_SEARCH_GAP_COUNT, loadTopSearchGaps } from './account';
import { migratedD1All } from './testd1';

async function log(DB: D1Database, query: string, locale: string, times: number) {
  for (let i = 0; i < times; i++) {
    await DB.prepare('INSERT INTO search_gap_logs (query, locale) VALUES (?, ?)').bind(query, locale).run();
  }
}

describe('loadTopSearchGaps threshold', () => {
  it('hides one-off and two-off queries, shows ones logged at least MIN_SEARCH_GAP_COUNT times', async () => {
    const DB = migratedD1All();
    expect(MIN_SEARCH_GAP_COUNT).toBe(3);
    await log(DB, 'zzzznonexistentdish', 'en', 1);
    await log(DB, 'xyznotfound', 'en', 2);
    await log(DB, 'chickpea curry', 'en', 3);
    await log(DB, 'Chickpea Curry ', 'en', 1); // grouped case-insensitively with the row above
    const gaps = await loadTopSearchGaps(DB, 'en', 5);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.toLowerCase()).toBe('chickpea curry');
  });

  it('applies the same threshold to the any-locale fallback', async () => {
    const DB = migratedD1All();
    await log(DB, 'poulet rôti', 'fr', 3);
    await log(DB, 'one off', 'fr', 1);
    const gaps = await loadTopSearchGaps(DB, 'en', 5);
    expect(gaps.map((g) => g.toLowerCase())).toEqual(['poulet rôti']);
  });

  it('returns nothing when no query reaches the threshold', async () => {
    const DB = migratedD1All();
    await log(DB, 'only twice', 'en', 2);
    expect(await loadTopSearchGaps(DB, 'en', 5)).toEqual([]);
  });
});
