import { describe, expect, it } from 'vitest';
import { GA_CONSENT_KEY, GA_MEASUREMENT_ID, GA_PROD_HOSTS, analyticsConsentHtml } from './analyticsConsent';

describe('GA4 consent snippet', () => {
  const html = analyticsConsentHtml('en');

  it('uses the 2yolks measurement id', () => {
    expect(GA_MEASUREMENT_ID).toBe('G-RGD7H0T6V3');
    expect(html).toContain('G-RGD7H0T6V3');
  });

  it('does not reference gtag.js outside the consent-gated loader', () => {
    const before = html.split('function load()')[0];
    expect(before).not.toContain('googletagmanager.com');
    expect(html).toContain("localStorage.getItem(C.key)");
    expect(html).toContain(GA_CONSENT_KEY);
  });

  it('only runs on production hosts and skips /admin', () => {
    expect(GA_PROD_HOSTS).toEqual(['2yolks.com', 'www.2yolks.com']);
    expect(html).toContain('C.hosts.indexOf(location.hostname)<0');
    expect(html).toContain('admin');
  });

  it('denies ad storage and signals', () => {
    expect(html).toContain("ad_storage:'denied'");
    expect(html).toContain('allow_google_signals:false');
  });

  it('localizes the banner', () => {
    expect(analyticsConsentHtml('es')).toContain('Aceptar');
    expect(analyticsConsentHtml('fr')).toContain('Refuser');
    expect(analyticsConsentHtml('xx')).toContain('Accept');
  });
});
