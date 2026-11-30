/**
 * Consent-aware GA4 for the server-rendered shell.
 * Nothing loads and no cookie is set until the visitor accepts. The client
 * script only runs on the production hosts and never on /admin paths.
 */
export const GA_MEASUREMENT_ID = 'G-RGD7H0T6V3';
export const GA_CONSENT_KEY = '2y-analytics-consent';
export const GA_PROD_HOSTS = ['2yolks.com', 'www.2yolks.com'];

const COPY: Record<string, { text: string; accept: string; decline: string; privacy: string }> = {
  en: {
    text: 'Allow anonymous analytics (Google Analytics) to help us improve 2yolks? Reading recipes works the same either way.',
    accept: 'Accept',
    decline: 'Decline',
    privacy: 'Privacy',
  },
  es: {
    text: '¿Permites la analítica anónima (Google Analytics) para ayudarnos a mejorar 2yolks? Leer recetas funciona igual en ambos casos.',
    accept: 'Aceptar',
    decline: 'Rechazar',
    privacy: 'Privacidad',
  },
  fr: {
    text: 'Autoriser la mesure d’audience anonyme (Google Analytics) pour nous aider à améliorer 2yolks ? La lecture des recettes fonctionne de la même façon.',
    accept: 'Accepter',
    decline: 'Refuser',
    privacy: 'Confidentialité',
  },
};

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** HTML + inline script appended to the page shell. */
export function analyticsConsentHtml(lang: string): string {
  const c = COPY[lang] ?? COPY.en!;
  const cfg = JSON.stringify({ id: GA_MEASUREMENT_ID, key: GA_CONSENT_KEY, hosts: GA_PROD_HOSTS }).replace(/</g, '\\u003c');
  const privacyHref = lang === 'en' ? '/privacy' : `/${lang}/privacy`;
  return (
    `<div id="y-ga-consent" role="dialog" aria-label="Analytics consent" hidden style="position:fixed;left:0;right:0;bottom:0;z-index:60;padding:12px 16px;background:#111;color:#fff;font:14px/1.4 system-ui,sans-serif;display:none;gap:12px;align-items:center;flex-wrap:wrap">` +
    `<span style="flex:1;min-width:220px">${esc(c.text)} <a href="${privacyHref}" style="color:#fff;text-decoration:underline">${esc(c.privacy)}</a></span>` +
    `<button type="button" data-y-ga="denied" style="padding:8px 14px;border:1px solid #fff;background:transparent;color:#fff;border-radius:8px;cursor:pointer">${esc(c.decline)}</button>` +
    `<button type="button" data-y-ga="granted" style="padding:8px 14px;border:0;background:#fff;color:#000;border-radius:8px;cursor:pointer">${esc(c.accept)}</button></div>` +
    `<script>(function(){var C=${cfg};try{` +
    `if(C.hosts.indexOf(location.hostname)<0)return;` +
    `if(/^\\/(admin)(\\/|$)/.test(location.pathname))return;` +
    `var box=document.getElementById('y-ga-consent');` +
    `function load(){if(window.__yGa)return;window.__yGa=1;window.dataLayer=window.dataLayer||[];` +
    `window.gtag=function(){window.dataLayer.push(arguments)};` +
    `gtag('consent','default',{analytics_storage:'granted',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});` +
    `gtag('js',new Date());gtag('config',C.id,{allow_google_signals:false,allow_ad_personalization_signals:false});` +
    `var s=document.createElement('script');s.async=true;s.src='https://www.googletagmanager.com/gtag/js?id='+C.id;document.head.appendChild(s);}` +
    `var v=null;try{v=localStorage.getItem(C.key)}catch(e){}` +
    `if(v==='granted'){load();return}` +
    `if(v==='denied')return;` +
    `box.hidden=false;box.style.display='flex';` +
    `box.addEventListener('click',function(e){var b=e.target.closest&&e.target.closest('[data-y-ga]');if(!b)return;` +
    `var val=b.getAttribute('data-y-ga');try{localStorage.setItem(C.key,val)}catch(e){}` +
    `box.style.display='none';box.hidden=true;if(val==='granted')load();});` +
    `}catch(e){}})();</script>`
  );
}
