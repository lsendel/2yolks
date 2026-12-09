import { describe, it, expect } from 'vitest';
import { renderAbout } from './server';

// Q101: readers had nowhere to report issues; the site publishes no contact
// address. The about page and the site footer must always carry one.
describe('public contact address', () => {
  it('about page shows the contact address in every language', () => {
    for (const lang of ['en', 'es', 'fr']) {
      const html = renderAbout(undefined, 'https://2yolks.com', lang);
      expect(html).toContain('mailto:contact@2yolks.com');
      expect(html).toContain('>contact@2yolks.com</a>');
    }
  });

  it('footer carries a contact link in every language', () => {
    for (const lang of ['en', 'es', 'fr']) {
      const html = renderAbout(undefined, 'https://2yolks.com', lang);
      expect(html).toContain('<a href="mailto:contact@2yolks.com">');
    }
  });
});
