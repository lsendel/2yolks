import { describe, it, expect } from 'vitest';
import { renderHubPage, renderSearchPage } from './server';
import type { RecipeRow } from './App';

const ROWS: RecipeRow[] = [
  { id: 'r1', country: 'us', lang: 'en', slug: 'one-pot-dumpling-soup', title: 'One-Pot Dumpling Soup', category: 'dumplings', totalMinutes: 30 },
  { id: 'r2', country: 'us', lang: 'en', slug: 'crispy-pork-potstickers', title: 'Crispy Pork Potstickers', category: 'dumplings', totalMinutes: 45 },
];

const HUB = {
  kind: 'category' as const,
  slug: 'dumplings',
  title: 'Dumplings',
  intro: 'Folded dough pockets.',
  recipes: ROWS,
  searchHref: '/search',
  relatedHubs: [],
};

describe('hub and search page titles (TITLE_LENGTH)', () => {
  it('hub titles carry the recipe count, localized', () => {
    expect(renderHubPage({ ...HUB, lang: 'en' }, { canonicalPath: '/recipes/dumplings' })).toContain('<title>Dumplings - 2 recipes - 2yolks</title>');
    expect(renderHubPage({ ...HUB, lang: 'es' }, { canonicalPath: '/recipes/dumplings' })).toContain('<title>Dumplings - 2 recetas - 2yolks</title>');
    expect(renderHubPage({ ...HUB, lang: 'fr', title: 'Raviolis' }, { canonicalPath: '/recipes/dumplings' })).toContain('<title>Raviolis - 2 recettes - 2yolks</title>');
  });
  it('singular recipe word for a one-recipe hub', () => {
    expect(renderHubPage({ ...HUB, lang: 'en', recipes: ROWS.slice(0, 1) }, { canonicalPath: '/recipes/x' })).toContain('<title>Dumplings - 1 recipe - 2yolks</title>');
    expect(renderHubPage({ ...HUB, kind: 'cook', slug: 'sam-t', title: 'Sam T', lang: 'en', recipes: ROWS.slice(0, 1) }, { canonicalPath: '/cooks/sam-t' })).toContain('<title>Sam T - 1 recipe - 2yolks</title>');
  });
  it('hub pages keep heading order: the result count is an h2 before the h3 cards', () => {
    const html = renderHubPage({ ...HUB, lang: 'en' }, { canonicalPath: '/recipes/dumplings' });
    const h2 = html.indexOf('<h2 class="search-count">');
    const h3 = html.indexOf('<h3');
    expect(h2).toBeGreaterThan(-1);
    expect(h3).toBeGreaterThan(h2);
  });
  it('cook hubs carry Person markup; category hubs do not (ENTITY_MARKUP)', () => {
    const cook = renderHubPage({ ...HUB, kind: 'cook', slug: 'sam-t', title: 'Sam T', lang: 'en' }, { canonicalPath: '/cooks/sam-t' });
    expect(cook).toContain('"@type":"ProfilePage"');
    expect(cook).toContain('"@type":"Person"');
    expect(cook).toContain('"name":"Sam T"');
    const cat = renderHubPage({ ...HUB, lang: 'en' }, { canonicalPath: '/recipes/dumplings' });
    expect(cat).not.toContain('"@type":"Person"');
    expect(cat).not.toContain('ProfilePage');
  });
  it('search titles are descriptive in en and es, fr unchanged', () => {
    const result = { items: [], allMatched: [], total: 0, page: 1, pageSize: 24, totalPages: 0, usedFuzzy: false, suggestions: [], unfilteredCount: 0, activeFilterCount: 0 };
    expect(renderSearchPage({ lang: 'en', query: {}, result, cuisines: [], categories: [] })).toContain('<title>Search and filter recipes - 2yolks</title>');
    expect(renderSearchPage({ lang: 'es', query: {}, result, cuisines: [], categories: [] })).toContain('<title>Buscar y filtrar recetas - 2yolks</title>');
    expect(renderSearchPage({ lang: 'fr', query: {}, result, cuisines: [], categories: [] })).toContain('<title>Rechercher une recette - 2yolks</title>');
  });
});
