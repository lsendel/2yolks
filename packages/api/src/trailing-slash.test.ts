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

describe('trailing slash on the worker', () => {
  const env = { ASSETS: { fetch: async () => new Response('', { status: 404 }) } } as never;
  it('301s an unmatched slash path to the slashless path and keeps the query', async () => {
    const res = await app.request('http://x.test/nope-page/?a=1&b=2', {}, env);
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('/nope-page?a=1&b=2');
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
