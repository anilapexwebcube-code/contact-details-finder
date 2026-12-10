/* ==========================================================================
   CONTACT DETAILS FINDER PRO - EXTRACTION ENGINE (v3.8.24)
   Fetch crawler + extractors + background-tab renderer. No UI code lives here,
   so the same file runs in the extension page and in the Node benchmark (bench/).
   Needs globals: fetch, DOMParser, libphonenumber (vendor/), CDF_TLDS (tlds.js)
   ========================================================================== */

const CDF = (() => {
  const L = globalThis.libphonenumber || null;
  const TLDS = globalThis.CDF_TLDS || new Set();

  // ---- Mode budgets: pages = successful pages, attempts = every request incl. 404s ----
  const MODES = {
    fast:  { maxPages: 10, maxAttempts: 15, perDomain: 3, homeTimeout: 10000, pageTimeout: 6000, budgetMs: 25000, sitemaps: 'fallback', exhaustive: false, render: false,    renderPages: 0, guesses: 5 },
    smart: { maxPages: 12, maxAttempts: 18, perDomain: 3, homeTimeout: 12000, pageTimeout: 7000, budgetMs: 30000, sitemaps: 'fallback', exhaustive: false, render: 'auto',   renderPages: 2, guesses: 5 },
    deep:  { maxPages: 20, maxAttempts: 32, perDomain: 4, homeTimeout: 15000, pageTimeout: 9000, budgetMs: 60000, sitemaps: 'always',   exhaustive: true,  render: 'always', renderPages: 6, guesses: 8 }
  };
  const WORKERS = { fast: 20, smart: 12, deep: 8 }; // parallel domains per mode
  const MAX_BYTES = 2 * 1024 * 1024, RAW_MAX = 1500000;

  // ---- Small helpers ----
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const safeDec = s => { try { return decodeURIComponent(s); } catch (e) { return s; } };
  const cf = h => { const k = parseInt(h.substr(0, 2), 16); let s = ''; for (let i = 2; i < h.length; i += 2) s += String.fromCharCode(parseInt(h.substr(i, 2), 16) ^ k); return s; };
  // Page identity key. Query strings are dropped EXCEPT parameters that name a page (WordPress plain permalinks
  // "?page_id=13", Joomla "?option=..&view=..", OpenCart "?route=information/contact"), otherwise every such page
  // collapses into the homepage key and is never visited.
  const KEEP_Q = /^(?:page_id|p|pagename|post|post_id|id|nid|pid|article|articleid|option|view|itemid|route|sida|side|seite|pagina)$/i;
  const ukey = u => {
    let s = String(u).replace(/^https?:\/\/(www\.)?/i, '').replace(/#.*$/, '');
    const qi = s.indexOf('?');
    const q = qi < 0 ? '' : s.slice(qi + 1).split('&').filter(kv => KEEP_Q.test(kv.split('=')[0])).sort().join('&');
    if (qi >= 0) s = s.slice(0, qi);
    s = s.replace(/\/+$/, '').toLowerCase();
    return q ? s + '?' + q.toLowerCase() : s;
  };
  const SLD = /^(co|com|net|org|gov|edu|ac|or|ne|go|gob|nic|ltd|plc|sch|mil|info|biz|firm|gen|ind|res|web)$/;
  const regDomain = h => {
    const p = String(h).replace(/^www\./, '').split('.');
    return p.length > 2 && p[p.length - 1].length === 2 && SLD.test(p[p.length - 2]) ? p.slice(-3).join('.') : p.slice(-2).join('.');
  };
  const urlHost = url => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch (e) { return ''; } };
  const sameRegDomain = (url, host) => { const h = urlHost(url); return !!h && regDomain(h) === regDomain(host); };
  const sameBrandDomain = (url, host) => { const h = urlHost(url); return !!h && regDomain(h).split('.')[0] === regDomain(host).split('.')[0]; };
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  const top = m => [...m].sort((a, b) => b[1] - a[1]).map(x => x[0]).slice(0, 2);

  function timeoutSignal(ms) {
    if (AbortSignal.timeout) return AbortSignal.timeout(ms);
    const c = new AbortController(); setTimeout(() => c.abort(new DOMException('timeout', 'TimeoutError')), ms); return c.signal;
  }
  function anyOf(signals) {
    signals = signals.filter(Boolean);
    if (AbortSignal.any) return AbortSignal.any(signals);
    const c = new AbortController();
    for (const s of signals) { if (s.aborted) { c.abort(s.reason); break; } s.addEventListener('abort', () => c.abort(s.reason), { once: true }); }
    return c.signal;
  }

  // ==========================================================================
  // 1) NETWORK
  // ==========================================================================
  const ACCEPT_HTML = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

  function decodeBuf(buf, ct) {
    let cs = (/charset=([\w-]+)/i.exec(ct) || [])[1];
    if (!cs) {
      const head = new TextDecoder('latin1').decode(buf.slice(0, 2048));
      cs = (/<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1];
    }
    try { return new TextDecoder(cs || 'utf-8').decode(buf); } catch (e) { return new TextDecoder().decode(buf); }
  }

  // Streams the body and stops at maxBytes, so a 20MB page costs 2MB.
  async function readBody(r, maxBytes) {
    if (!r.body || !r.body.getReader) return new Uint8Array(await r.arrayBuffer()).slice(0, maxBytes);
    const reader = r.body.getReader(), chunks = [];
    let n = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxBytes - n;
        const chunk = value.subarray(0, remaining);
        chunks.push(chunk); n += chunk.length;
        if (chunk.length < value.length || n >= maxBytes) { reader.cancel().catch(() => {}); break; }
      }
    } catch (e) { if (!n) throw e; }
    const out = new Uint8Array(n);
    let o = 0;
    for (const c of chunks) { out.set(c.subarray(0, Math.min(c.length, n - o)), o); o += c.length; if (o >= n) break; }
    return out;
  }

  // Bot walls: trust Cloudflare's header and challenge-page signatures, NOT the word "captcha"
  // (reCAPTCHA sits on half the contact forms on the web).
  const CH_TITLE = /<title[^>]*>\s*(just a moment|attention required|access denied|security check|verify you are human|ddos-guard|one more step|checking your browser|please wait\.{0,3}\s*<|robot or human|are you a robot|human verification|pardon our interruption|request rejected|access to this page has been denied|robot challenge|azure waf\s*<)/i;
  // Azure Front Door's JS check ("One moment, we're checking you're not a bot" - www.properstar.in): a real browser
  // passes it by itself in a few seconds
  const CH_BODY = /cf-browser-verification|_cf_chl_opt|__cf_chl_|cf-challenge|_Incapsula_Resource|Incapsula incident ID|px-captcha|captcha-delivery\.com|geo\.captcha-delivery|ddos-guard\.net|sgcaptcha|Sucuri WebSite Firewall|perimeterx|Reference&#32;&#35;|errors\.edgesuite\.net|Azure WAF JS Challenge/i;
  const CH_200 = /_cf_chl_opt|cf-browser-verification|px-captcha|captcha-delivery\.com|_Incapsula_Resource|\/\.well-known\/sgcaptcha|Azure WAF JS Challenge/i;
  function isBlocked(status, headers, html) {
    if (headers && /challenge/i.test(headers.get('cf-mitigated') || '')) return true;
    const head = html.slice(0, 8000);
    if (status === 403 || status === 429 || status === 503) return CH_TITLE.test(head) || CH_BODY.test(html.slice(0, 30000));
    if (html.length < 60000 && CH_TITLE.test(head)) return true;
    // Imperva/Incapsula (and others) also put their script on ordinary pages: a page with a real title and
    // links is the site itself (www.jinsekigun.jp), a challenge page has neither.
    const realPage = /<title[^>]*>\s*[^<\s][^<]{2,}/i.test(head) && (html.match(/<a\s[^>]*href=/gi) || []).length >= 3;
    return html.length < 30000 && CH_200.test(html) && !realPage;
  }

  // Page requests. The extension fetches directly (host permissions); a website can't (CORS),
  // so it plugs in its own relay with CDF.setFetch(). DNS-over-HTTPS (MX check) always uses fetch.
  const directFetch = (url, init) => fetch(url, init);
  let net = directFetch;
  const setFetch = fn => { net = typeof fn === 'function' ? fn : directFetch; };

  function isSafePublicHost(host) {
    const h = String(host || '').toLowerCase().replace(/\.$/, '');
    return h.includes('.') && !h.includes(':') && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) &&
      !/(^|\.)(localhost|local|localdomain|internal|intranet|private|test|invalid|example|onion|home|lan|corp|arpa)$/i.test(h);
  }

  // Returns { ok, html, url, status } or { ok:false, err:'timeout'|'network'|'http'|'type'|'stopped'|'redirect'|'unsafe-url', blocked? }
  async function fetchPage(url, timeout, signal, opts = {}) {
    if (opts.safeRedirects) {
      let target;
      try { target = new URL(url); } catch (e) { return { ok: false, err: 'unsafe-url' }; }
      if (!/^https?:$/.test(target.protocol) || target.username || target.password || !isSafePublicHost(target.hostname)) {
        return { ok: false, err: 'unsafe-url' };
      }
    }
    const stop = signal, sig = anyOf([timeoutSignal(timeout), stop]);
    const kind = () => (stop && stop.aborted ? 'stopped' : sig.aborted ? 'timeout' : 'network');
    let r;
    const t0 = Date.now();
    try {
      r = await net(url, { signal: sig, credentials: 'omit', redirect: opts.safeRedirects ? 'manual' : 'follow', headers: { Accept: opts.accept || ACCEPT_HTML } });
    } catch (e) {
      // a connection that hangs and then fails ("connect timeout") is a site that does not answer, not a DNS / SSL error
      const k = kind();
      return { ok: false, err: k === 'network' && Date.now() - t0 >= Math.min(8000, timeout * 0.6) ? 'timeout' : k };
    }
    const drop = () => { try { r.body && r.body.cancel && r.body.cancel().catch(() => {}); } catch (e) {} };
    const status = r.status, ct = (r.headers.get('content-type') || '').toLowerCase();
    if (opts.safeRedirects && (r.type === 'opaqueredirect' || (status >= 300 && status < 400))) {
      drop();
      return { ok: false, err: 'redirect', status };
    }
    if (status === 404 || status === 410) { drop(); return { ok: false, err: 'http', status }; }
    if (ct && !opts.anyType && !/html|xml|text\/plain/.test(ct)) { drop(); return { ok: false, err: 'type', status }; }
    let html;
    try { html = decodeBuf(await readBody(r, opts.maxBytes || MAX_BYTES), ct); } catch (e) { return { ok: false, err: kind(), status }; }
    const finalUrl = r.url || url;
    if (!opts.anyType && isBlocked(status, r.headers, html)) return { ok: false, blocked: true, status, url: finalUrl, html };
    if (status >= 400 && html.length < 5000) return { ok: false, err: 'http', status };
    // Cloudflare's own error page for an origin that is down (522 "Connection timed out", 520-530): 7 KB of HTML
    // but not the site - www.startupstories.in answers this while startupstories.in works
    if (status >= 500 && (status >= 520 && status <= 530 || /id=["']cf-error-details|class=["']cf-error-/i.test(html.slice(0, 20000))))
      return { ok: false, err: 'http', status };
    return { ok: true, status, url: finalUrl, html };
  }

  // ==========================================================================
  // 2) SCORING: which links look like contact pages
  // ==========================================================================
  const KW_STRONG = {
    contact: 10, kontakt: 10, kontak: 10, contacto: 10, contactenos: 10, contacteznous: 10, contactez: 10, contatti: 10,
    contatto: 10, contato: 10, contacta: 10, iletisim: 10, kapcsolat: 10, yhteystiedot: 10, kontakty: 10, kontaktai: 10,
    lienhe: 10, hubungi: 9, yhteys: 9, enquir: 7, inquir: 7, atencion: 7, kundenservice: 7, kundendienst: 7, klantenservice: 7,
    impressum: 6, imprint: 6, about: 5, guest: 5, advertis: 5, ayuda: 5, hilfe: 5, aiuto: 5, ajuda: 5, assistenza: 5,
    contribu: 5, sponsor: 4, collab: 4, colabor: 4,
    // "contribute / guest post" in other languages (no/sv/da, de, nl, fr, es, it, pt)
    bidra: 5, gjesteinnlegg: 5, gjesteblogg: 5, gjesteskribent: 5, gastinlagg: 5, gastskribent: 5, gaesteindlaeg: 5,
    gastbeitrag: 5, gastartikel: 5, gastautor: 5, gastblog: 5, gastschrijver: 5, bijdrage: 5, bijdragen: 5,
    redacteur: 3, redactor: 3, redattore: 3,
    // Japanese romaji paths: /otoiawase/, /tokushoho/, /tokutei/, /gaiyou/
    toiawase: 10, tokusho: 7, tokutei: 7, gaiyo: 5
  };
  // Weak words only count as a whole word or a common compound ("getintouch", "reachus", "privacypolicy")
  const KW_WEAK = {
    touch: 6, reach: 6, write: 4, address: 4, office: 3, connect: 3, team: 3, support: 3, customer: 3, feedback: 3,
    partner: 3, press: 3, privacy: 3, terms: 3, legal: 3, location: 3, submit: 3, help: 2, faq: 2
  };
  const WEAK_PRE = /^(|get|getin|in|keepin|stayin|our|meetthe|the|customer)$/;
  const WEAK_POST = /^(|s|us|out|forus|tous|page|center|centre|policy|service|services|care|room|kit|notice|desk)$/;
  const NOTC = /^(content|context|contest|contract|control|contain|continu|contend|contour|contactless|contactlens)/;
  const KW_PHRASE = [
    ['lien-he', 10], ['lien he', 10], ['お問い合わせ', 10], ['問い合わせ', 10], ['お問合せ', 10], ['問合せ', 10], ['联系', 10], ['聯絡', 10], ['聯繫', 10],
    ['연락', 10], ['문의', 9], ['контакт', 10], ['связ', 8], ['اتصل', 10], ['تواصل', 10], ['اتصال', 9], ['संपर्क', 10], ['सम्पर्क', 10],
    ['επικοινων', 10], ['קשר', 9], ['ติดต่อ', 10], ['get in touch', 6], ['write for us', 5], ['about us', 5],
    ['service-client', 7], ['service client', 7], ['servicio-al-cliente', 7], ['servicio al cliente', 7],
    ['customer-service', 5], ['customer service', 5], ['customer-care', 5], ['customer care', 5],
    ['write for', 5], ['skriv for oss', 5], ['skriv for os', 5], ['skriv til oss', 5], ['schreib fur uns', 5], ['schreiben sie fur uns', 5],
    ['schrijf voor ons', 5], ['ecrivez pour nous', 5], ['ecrire pour nous', 5], ['article invite', 5], ['escribe para nosotros', 5],
    ['escriba para nosotros', 5], ['escreva para nos', 5], ['scrivi per noi', 5], ['articolo ospite', 5], ['guest article', 5],
    // Japanese: "お問合わせ" spelling, and the pages Japanese law makes a business publish its details on
    // (特定商取引法に基づく表記, 会社概要, 運営者情報) - they very often carry the email when the contact page is a form.
    // Japanese privacy pages name a contact desk (お客さま相談室 / 窓口) with the operator's email.
    ['問合わせ', 10], ['特定商取引', 7], ['特商法', 7], ['運営者情報', 7], ['運営会社', 6], ['会社概要', 6], ['会社情報', 5],
    ['企業情報', 5], ['サイト運営', 6], ['当サイトについて', 5], ['プライバシー', 5], ['個人情報', 5],
    // Legal notice pages: by law they name the site's publisher with address, phone and email
    // (lagrangebalneo.be: "Ce site est edite par : La Grange ... Mail : lagrangebalneo@gmail.com")
    ['mentions legales', 5], ['informations legales', 5], ['legal notice', 5], ['legal information', 5], ['site notice', 5],
    ['aviso legal', 5], ['nota legal', 5], ['note legali', 5], ['wettelijke vermelding', 5], ['juridische informatie', 5],
    ['colofon', 5], ['nota prawna', 5], ['informacje prawne', 5], ['pravni', 5]
  ];
  // Edit distance where swapping two neighbours counts as one typo ("conatct" = 1, "connect" = 2)
  const osa = (a, b) => {
    const m = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) m[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) m[i][j] = Math.min(m[i][j], m[i - 2][j - 2] + 1);
      }
    }
    return m[a.length][b.length];
  };

  function score(str) {
    if (!str) return 0;
    // "contact-lenses" is a product (opticians), not a contact page
    const s0 = safeDec(String(str)).toLowerCase().replace(/contact[\s_\-]*lens/g, 'lens'), s = s0.normalize('NFD').replace(/[̀-ͯ]/g, '');
    const sp = s.replace(/[-_+.\/]+/g, ' ');
    let best = 0;
    for (const [p, v] of KW_PHRASE) if (v > best && (s0.includes(p) || s.includes(p) || sp.includes(p))) best = v;
    const words = s.split(/[^a-z]+/);
    for (const w of words) {
      if (w.length < 3 || w.length > 30 || NOTC.test(w)) continue;
      for (const k in KW_STRONG) {
        if (KW_STRONG[k] <= best) continue;
        if (w.includes(k)) best = KW_STRONG[k];
        // one-typo tolerance ("conatct-us", "contct", "abuot") without matching "connect", "compact" or a 3-letter word
        else if (((k === 'contact' && w.startsWith('con') && w.length >= 6) || (k === 'about' && w.startsWith('ab') && w.length >= 4)) &&
          Math.abs(w.length - k.length) <= 1 && osa(w, k) <= 1) best = KW_STRONG[k];
      }
      for (const k in KW_WEAK) {
        if (KW_WEAK[k] <= best) continue;
        const i = w.indexOf(k);
        if (i >= 0 && WEAK_PRE.test(w.slice(0, i)) && WEAK_POST.test(w.slice(i + k.length))) best = KW_WEAK[k];
      }
    }
    // A long slug / sentence ("everything-you-need-to-know-about-sugar") is an article, not the About page.
    // Contact-strength words (>= 9) still count.
    if (best < 9 && words.filter(w => w.length > 1).length > 5) best = Math.min(best, 3);
    return best;
  }

  // ==========================================================================
  // 3) COUNTRY HINTS + PHONES (libphonenumber does the real validation)
  // ==========================================================================
  const GENERIC_CC = new Set(['io', 'co', 'ai', 'me', 'tv', 'ly', 'fm', 'gg', 'to', 'ws', 'cc', 'so', 'sh', 'la', 'gl', 'vc', 'is', 'am', 'im', 'ac', 'tk', 'nu', 'st']);
  const COUNTRY_NAMES = {
    india: 'IN', bharat: 'IN', 'united states': 'US', 'united states of america': 'US', usa: 'US', 'united kingdom': 'GB', uk: 'GB',
    'great britain': 'GB', england: 'GB', scotland: 'GB', australia: 'AU', canada: 'CA', germany: 'DE', deutschland: 'DE', france: 'FR',
    spain: 'ES', espana: 'ES', 'españa': 'ES', italy: 'IT', italia: 'IT', netherlands: 'NL', nederland: 'NL', singapore: 'SG',
    'united arab emirates': 'AE', uae: 'AE', 'new zealand': 'NZ', ireland: 'IE', 'south africa': 'ZA', pakistan: 'PK', bangladesh: 'BD',
    nepal: 'NP', 'sri lanka': 'LK', vietnam: 'VN', 'viet nam': 'VN', japan: 'JP', brazil: 'BR', brasil: 'BR', mexico: 'MX', 'méxico': 'MX'
  };
  const LANG_ONLY = { ja: 'JP', vi: 'VN', ko: 'KR', th: 'TH', tr: 'TR', pl: 'PL', cs: 'CZ', hu: 'HU', el: 'GR', he: 'IL', id: 'ID', nl: 'NL', it: 'IT', fi: 'FI', sv: 'SE', da: 'DK', nb: 'NO', no: 'NO', de: 'DE', fr: 'FR' };
  const FALLBACK = ['US', 'GB', 'IN', 'AU', 'CA'];
  const okCountry = c => !!(c && L && L.isSupportedCountry(c));

  function tldCountry(host) {
    const t = host.split('.').pop();
    if (t.length !== 2 || GENERIC_CC.has(t)) return null;
    const c = t === 'uk' ? 'GB' : t.toUpperCase();
    return okCountry(c) ? c : null;
  }
  function countryCode(v) {
    if (!v || typeof v !== 'string') return null;
    const s = v.trim();
    if (/^[A-Za-z]{2}$/.test(s)) { const c = s.toUpperCase() === 'UK' ? 'GB' : s.toUpperCase(); return okCountry(c) ? c : null; }
    return COUNTRY_NAMES[s.toLowerCase()] || null;
  }
  function langHint(S, lang) {
    const m = /^([a-z]{2})(?:[-_]([a-z]{2}))?/i.exec(lang || '');
    if (!m) return;
    const region = m[2] && m[2].toUpperCase();
    // WordPress ships lang="en-US" by default, so a US region tells us nothing
    if (region && region !== 'US' && okCountry(region)) bump(S.hint.lang, region);
    else if (!region && LANG_ONLY[m[1].toLowerCase()]) bump(S.hint.langOnly, LANG_ONLY[m[1].toLowerCase()]);
  }
  function countries(S) {
    const out = [];
    const add = c => { if (okCountry(c) && !out.includes(c)) out.push(c); };
    add(S.hint.tld); top(S.hint.ld).forEach(add); top(S.hint.cc).forEach(add); top(S.hint.lang).forEach(add); top(S.hint.langOnly).forEach(add);
    return out;
  }

  // sure=true when the country came from '+CC' or a site hint; then we can safely show +CC format
  function parsePhone(raw, hints, allowFallback) {
    if (!L) return null;
    const s = raw.trim();
    // "1800-102-6886 1": a lone trailing digit usually belongs to the next bit of text, so try without it first.
    // A 2-digit tail is normal grouping in FR/SE ("01 42 68 53 00"), so that is only a fallback.
    const tail = /^(.*\d.*?)\s+(\d{1,2})$/.exec(s), variants = [s];
    if (tail && tail[1].replace(/\D/g, '').length >= 7) tail[2].length === 1 ? variants.unshift(tail[1]) : variants.push(tail[1]);
    const valid = (v, c) => { const p = L.parsePhoneNumberFromString(v, c); return p && p.isValid() ? p : null; };
    try {
      if (/^(\+|00)/.test(s)) {
        for (let v of variants) {
          v = v.replace(/^00/, '+');
          // "+91 011 4700 6735", "+44 (0)20 7946 0018": drop the national trunk 0 after the country code
          const p = valid(v) || valid(v.replace(/^(\+\d{1,3})[\s.\-]*\(?0\)?[\s.\-]*/, '$1 '));
          if (p) return { p, sure: true };
        }
        return null;
      }
      for (const c of hints) for (const v of variants) { const p = valid(v, c); if (p) return { p, sure: true }; }
      if (allowFallback) for (const c of FALLBACK) {
        if (hints.includes(c)) continue;
        for (const v of variants) { const p = valid(v, c); if (p) return { p, sure: false }; }
      }
    } catch (e) {}
    return null;
  }

  // conf: 3 = structured (tel:, JSON-LD, microdata, data-attrs), 2 = labelled / near a phone icon, 1 = bare number in text
  // The compact source index is capped for ranking; emailEvidence below retains every page where an email was found.
  function noteSrc(S, id) {
    if (!S.srcs || !S.curUrl) return;
    let a = S.srcs.get(id);
    if (!a) S.srcs.set(id, a = new Set());
    if (a.size < 5) a.add(S.curUrl);
  }
  function noteEmailSrc(S, email) {
    if (!S.curUrl) return;
    const id = 'email|' + email;
    noteSrc(S, id);
    let pages = S.emailEvidence.get(email);
    if (!pages) S.emailEvidence.set(email, pages = new Map());
    let kinds = pages.get(S.curUrl);
    if (!kinds) pages.set(S.curUrl, kinds = new Set());
    kinds.add(S.emailSource || 'HTML source');
  }
  const srcOf = (S, id) => (S.srcs && S.srcs.get(id) ? [...S.srcs.get(id)] : []);
  function addrAdd(S, v) { S.addr.add(v); noteSrc(S, 'addr|' + v); }

  function addPhone(S, raw, conf) {
    raw = safeDec(String(raw)).replace(/^(tel|callto):/i, '').split(/[;,?]/)[0]
      .replace(/[ \s]+/g, ' ').replace(/^[^+\d(]+/, '').replace(/[^\d)]+$/, '').trim();
    const dg = raw.replace(/\D/g, '');
    if (dg.length < 6 || dg.length > 15 || /^(\d)\1+$/.test(dg) || /^0{4}/.test(dg) || /^(0123456789|1234567890)/.test(dg)) return;
    if (conf < 3 && dg.length < 7) return;
    const r = parsePhone(raw, countries(S), conf >= 2);
    let key, show;
    // Country known -> "+91 98765 43210"; only guessed -> local format, so we never show a made-up country code
    if (r) { key = r.p.number; show = r.sure ? r.p.formatInternational() : r.p.formatNational(); }
    else if (conf === 3 && dg.length >= 7) { key = 'raw:' + dg.replace(/^0+/, ''); show = raw; conf = 1; }
    else return;
    noteSrc(S, 'phone|' + key);
    const cur = S.phones.get(key);
    if (!cur) S.phones.set(key, { show, conf, n: S.phones.size });
    else {
      if (conf > cur.conf) cur.conf = conf;
      if (r && r.sure && !/^\+/.test(cur.show)) cur.show = show;
    }
  }

  function addWa(S, raw) {
    let dg = String(raw).replace(/\D/g, '').replace(/^00/, '');
    if (dg.length < 8 || dg.length > 15) return;
    let show = '+' + dg, key = show;
    if (L) {
      try {
        let p = L.parsePhoneNumberFromString('+' + dg);
        if (!(p && p.isValid())) for (const c of countries(S)) { const q = L.parsePhoneNumberFromString(dg, c); if (q && q.isValid()) { p = q; break; } }
        if (p && p.isValid()) { show = p.formatInternational(); key = p.number; }
      } catch (e) {}
    }
    noteSrc(S, 'wa|' + key);
    if (!S.wa.has(key)) S.wa.set(key, show);
  }
  function addWaGroup(S, href) {
    const m = /chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{10,})/.exec(href);
    if (m) { noteSrc(S, 'wa|g:' + m[1]); S.wa.set('g:' + m[1], 'https://chat.whatsapp.com/' + m[1]); }
  }

  const DATE_LIKE = /^(?:[0-3]?\d[.\/-][01]?\d[.\/-](?:19|20)\d{2}|(?:19|20)\d{2}[.\/-][01]?\d[.\/-][0-3]?\d)/;
  const YEAR_RANGE = /^(?:19|20)\d{2}\s*[-–]\s*(?:19|20)\d{2}(?!\d)/;
  const COORDS = /^-?\d{1,3}\.\d{3,}[\s,]+-?\d{1,3}\.\d{3,}$|^\d{1,3}\.\d{4,}$/;
  const ID_BEFORE = /(fax|gst(?:in)?|pan|cin|vat|tax|reg(?:istration)?|licen[cs]e|isbn|order|invoice|sku|ref|account|a\/c|ifsc|swift|iban|pin|zip|postal|post code|postcode|code|id)\s*(?:no\.?|number|#)?\s*[:.#-]?\s*$/i;
  const PH_CAND = /(?:\+|00)?\(?\d[\d (). \-–]{5,20}\d/g;
  const PH_LABEL = /(?<![\p{L}\d])(?:phone|ph|tel|telephone|call(?:\s+us)?(?:\s+(?:at|on|now))?|mobile|mob|cell|helpline|hotline|toll[\s-]*free|landline|contact(?:\s+(?:no|number|us))?|whats\s?app|telefon|telefono|teléfono|téléphone|tél|móvil|handy|dial|फोन|मोबाइल|संपर्क)\.?(?:\s*(?:no|number|nr|num)\.?)?\s*[:#\-–.]?\s*((?:\+|00)?\(?\d[\d (). \-–]{5,20}\d)/giu;

  function phonesInText(S, text, baseConf) {
    for (const m of text.matchAll(PH_LABEL)) addPhone(S, m[1], Math.max(2, baseConf));
    for (const m of text.matchAll(PH_CAND)) {
      const s = m[0].trim(), i = m.index, pc = text[i - 1] || ' ', nc = text[i + m[0].length] || ' ';
      if (/[\p{L}\d.,\/#@$€£₹¥=_%:-]/u.test(pc) || /[\p{L}\d%°€$₹]/u.test(nc)) continue;
      if (DATE_LIKE.test(s) || YEAR_RANGE.test(s) || COORDS.test(s) || ID_BEFORE.test(text.slice(Math.max(0, i - 24), i))) continue;
      const dg = s.replace(/\D/g, '');
      if (dg.length < 8) continue;
      const intl = /^(\+|00)/.test(s), formatted = /\d[\s.\-() –]+\d/.test(s);
      // A plain digit run ("1697040000") is only trusted with a country hint; "800-352-5267" style is phone-shaped
      if (!intl && !formatted && !countries(S).length) continue;
      addPhone(S, s, intl || formatted || S.onContact ? Math.max(2, baseConf) : baseConf);
    }
  }

  // ==========================================================================
  // 4) EMAILS
  // ==========================================================================
  const FREEMAIL = /^(gmail|googlemail|yahoo|ymail|rocketmail|outlook|hotmail|live|msn|icloud|me|mac|aol|proton|protonmail|pm|zoho|zohomail|gmx|yandex|rediffmail|rediff|qq|163|126|naver|daum|hanmail|libero|orange|free|t-online|seznam|wp|o2|interia|bigpond|optusnet|btinternet|sky|comcast|verizon|att|sbcglobal|cox|shaw|rogers|sympatico|web|mail)\./;
  const JUNK_EXT = /\.(png|jpe?g|gif|webp|avif|svg|css|js|mjs|json|woff2?|ttf|eot|ico|mp4|webm|pdf|php|html?)$/i;
  const JUNK_LOCAL = /^(example|test|user|username|name|email|your|yourname|youremail|you|john\.?doe|jane\.?doe|someone|xxx+|noreply|no-reply|donotreply|do-not-reply|mailer-daemon|nobody)$/;
  const JUNK_DOMAIN = /^(example|domain|email|yourdomain|yoursite|yourcompany|website|company|mysite|site|sample|test)\.(com|org|net|co|in|io)$|(^|\.)(sentry[\w.-]*|wixpress\.com|sentry\.io)$/;
  const ROLE = /^(info|contact|hello|hi|enquir|inquir|sales|support|office|admin|editor|team|care|help|mail|business|partnership|press|media|marketing|booking)/;
  const EMAIL_ROLE_LABELS = {
    info: 'General inquiries', contact: 'General inquiries', hello: 'General inquiries', hi: 'General inquiries',
    mail: 'General inquiries', enquiry: 'Enquiries', enquiries: 'Enquiries', inquiry: 'Enquiries',
    inquiries: 'Enquiries', sales: 'Sales inquiries',
    support: 'Customer support', help: 'Customer support', service: 'Customer service', billing: 'Billing inquiries',
    accounts: 'Accounts inquiries', finance: 'Finance inquiries', booking: 'Reservations', bookings: 'Reservations',
    reservation: 'Reservations', reservations: 'Reservations', press: 'Press and media inquiries', media: 'Press and media inquiries',
    marketing: 'Marketing inquiries', careers: 'Careers and job inquiries', career: 'Careers and job inquiries', jobs: 'Careers and job inquiries', hr: 'Human resources inquiries',
    admin: 'Administrative inquiries', office: 'Office inquiries', team: 'General team inquiries', webmaster: 'Website administration',
    business: 'Business inquiries', partnership: 'Partnership inquiries', care: 'Customer care',
    editor: 'Editorial inquiries', editorial: 'Editorial inquiries', editors: 'Editorial inquiries',
    pitch: 'Guest post / editorial submissions', pitches: 'Guest post / editorial submissions', submissions: 'Guest post / editorial submissions',
    submission: 'Guest post / editorial submissions', submit: 'Guest post / editorial submissions', guest: 'Guest post / editorial submissions',
    guestpost: 'Guest post / editorial submissions', writeforus: 'Guest post / editorial submissions', contribute: 'Guest post / editorial submissions',
    contributors: 'Guest post / editorial submissions', contributor: 'Guest post / editorial submissions', writers: 'Guest post / editorial submissions', feedback: 'Feedback', privacy: 'Privacy and data requests', legal: 'Legal inquiries', returns: 'Returns and refunds',
    policy: 'Policy inquiries'
  };
  const EMAIL_CONTEXT_LABELS = [
    // "submit your guest post idea, email us at ..." (before the general "contact us" check)
    [/\bguest[\s-]+(?:posts?|articles?|blogg?(?:ing|ers?)?|contribut\w*|authors?|writers?)\b|\bwrite\s+for\s+us\b|\bsubmit\s+(?:your|an?)\s+(?:\w+\s+)?(?:article|post|pitch|idea|story|draft)s?\b|\bpitch\s+(?:us|your)\b/, 'Guest post / editorial submissions'],
    [/\b(?:customer\s+)?support\b|\bhelp\s+(?:center|desk|with)\b/, 'Customer support'],
    [/\bcustomer\s+service\b|\bcustomer\s+care\b/, 'Customer service inquiries'],
    [/\bheadquarters\b|\bhq\b|\bcorporate\s+office\b/, 'Corporate office inquiries'],
    [/\bpress\b|\bmedia\s+(?:inquir|contact|relations)\b/, 'Press and media inquiries'],
    [/\bsales\b|\bpricing\b|\bproduct\s+demo\b/, 'Sales and product inquiries'],
    [/\bpartner(?:ship|ships|ing)?\b|\balliances?\b/, 'Partnership inquiries'],
    [/\bprivacy\b|\bpersonal\s+data\b|\bdata\s+protection\b/, 'Privacy and data requests'],
    [/\bpolicy\b|\bpolicies\b/, 'Policy inquiries'],
    [/\bbilling\b|\binvoices?\b|\bpayments?\b/, 'Billing and payment inquiries'],
    [/\bcareers?\b|\bjobs?\b|\brecruit(?:ment|ing)?\b/, 'Careers and job inquiries'],
    [/\breturns?\b|\brefunds?\b|\bexchanges?\b/, 'Returns and refunds'],
    [/\blegal\b|\bcompliance\b/, 'Legal and compliance inquiries'],
  ];
  const EMAIL_GENERAL_CONTEXT = /\b(?:get\s+in\s+touch|contact\s+us|email\s+us|drop\s+(?:a\s+)?mail|reach\s+us|write\s+to\s+us|contact)\b/;
  const EMAIL_EXAMPLE_CONTEXT = /(?:\be\.g\.\s*|\beg\.?\s+|\bfor example\b|\bas an example\b|\b(?:example|sample|placeholder|dummy|fake|fictional|illustrative|test)\s+(?:e-?mails?|addresses?|inboxes?)\b|\b(?:e-?mails?|addresses?|inboxes?)\s+(?:example|sample|placeholder|dummy|fake|fictional)\b|\bnot (?:a )?real (?:e-?mail|address|inbox)\b|\bmade[- ]up (?:e-?mail|address|inbox)\b)/i;
  function isExampleEmailContext(context) {
    return EMAIL_EXAMPLE_CONTEXT.test(String(context || ''));
  }
  function emailPurpose(context) {
    const text = String(context).toLowerCase();
    for (const [pattern, purpose] of EMAIL_CONTEXT_LABELS) if (pattern.test(text)) return purpose;
    return '';
  }
  function emailElementContext(el) {
    let node = el, context = '';
    for (let depth = 0; node && depth < 10; depth++, node = node.parentElement) {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (text && text.length <= 500) context = text;
      if (/^(p|li|td|th|address|label|section|article)$/.test(node.localName || '')) break;
    }
    return context;
  }
  function emailTextContext(text, start, end) {
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = text.indexOf('\n', end);
    return text.slice(Math.max(lineStart, start - 140), Math.min(lineEnd < 0 ? text.length : lineEnd, end + 140));
  }
  function emailContexts(root) {
    const contexts = new Map(), sizes = new Map();
    const walker = root.ownerDocument.createTreeWalker(root, 4);
    let node;
    while ((node = walker.nextNode())) {
      if (!node.data.includes('@')) continue;
      let el = node.parentElement;
      for (let depth = 0; el && depth < 6; depth++, el = el.parentElement) {
        if (el.closest('script,style,noscript,template')) break;
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text || text.length > 1500) continue;
        let found = false;
        emailsIn(text, raw => {
          const email = cleanEmail(raw);
          if (!email) return;
          found = true;
          if (text.length >= (sizes.get(email) || Infinity)) return;
          const context = emailElementContext(el);
          if (!context) return;
          contexts.set(email, context);
          sizes.set(email, text.length);
        });
        if (found) break;
      }
    }
    return contexts;
  }
  function personFromContext(context) {
    const match = /\b((?:Dr|Doctor|Prof|Professor)\.?\s+[A-Z][\p{L}'’-]+(?:\s+[A-Z][\p{L}'’-]+)?)\b/u.exec(context);
    return match ? match[1].replace(/\s+/g, ' ').trim() : '';
  }
  // A position written right before the person ("Secretary / Bjørn Einar Dahl / University of Oslo / b.e.dahl@...")
  // labels the email with that role - officers of a society, editors of a magazine, owners of a business.
  const EMAIL_POSITIONS = [
    [/^(?:vice[- ]?president|vice[- ]?chair\w*|nestleder|nestformann|vice ?ordf[oö]rande|n[aæ]stformand)\b/, 'Vice president'],
    [/^(?:president|chair(?:man|woman|person)?|styreleder|leder|ordf[oö]rande|formand|formann|puheenjohtaja|vorsitzende[rn]?|pr[eé]sident(?:e)?)\b/, 'President / chair'],
    [/^(?:general secretary|secretary[- ]general|secretary|sekret[aæä]r(?:are)?|sekreterare|sihteeri|schriftf[uü]hrer|secr[eé]taire|secretario)\b/, 'Secretary'],
    [/^(?:treasurer|kasserer|kass[oö]r|kasserer|rahastonhoitaja|schatzmeister|tr[eé]sorier|tesorero)\b/, 'Treasurer'],
    [/^(?:editor[- ]in[- ]chief|chief editor|managing editor|ansvarlig redakt[oøö]r|chefredakteur|r[eé]dacteur en chef)\b/, 'Editor-in-chief'],
    [/^(?:editor|redakt[oøö]r|redakteur|r[eé]dacteur|redactor|redattore)\b/, 'Editor'],
    [/^(?:co-?founder|founder|grunnlegger|grundare|gr[uü]nder)\b/, 'Founder'],
    [/^(?:owner|eier|[aä]gare|inhaber)\b/, 'Owner'],
    [/^(?:ceo|chief executive|managing director|general manager|daglig leder|vd|verkst[aä]llande direkt[oö]r|gesch[aä]ftsf[uü]hrer|administrerende direkt[oø]r|direkt[oø]r|director)\b/, 'CEO / director'],
    [/^(?:publisher|utgiver|utgivare|herausgeber)\b/, 'Publisher'],
    [/^(?:board member|styremedlem|styrelseledamot|bestyrelsesmedlem)\b/, 'Board member']
  ];
  function emailPosition(context) {
    const head = String(context).trim().toLowerCase().slice(0, 40);
    for (const [pattern, label] of EMAIL_POSITIONS) if (pattern.test(head)) return label;
    return '';
  }
  function emailLabel(email, context = '') {
    const position = emailPosition(context);
    if (position) return position;
    const purpose = emailPurpose(context);
    if (purpose) return purpose;
    const local = email.slice(0, email.indexOf('@'));
    const parts = local.split(/[._+-]+/).filter(Boolean);
    if (parts.includes('plus')) {
      const domain = email.slice(email.indexOf('@') + 1);
      return domain === 'shopify.com' || domain.endsWith('.shopify.com')
        ? 'Shopify Plus inquiries' : 'Product or service inquiries';
    }
    let genericRole = '';
    for (const part of parts) {
      const role = Object.keys(EMAIL_ROLE_LABELS).find(k => part === k || new RegExp('^' + k + '\\d+$').test(part));
      if (!role) continue;
      const label = EMAIL_ROLE_LABELS[role];
      if (!isGenericEmailLabel(label)) return label;
      genericRole = label;
    }
    const person = personFromContext(context);
    if (person) return 'Direct contact: ' + person;
    return EMAIL_GENERAL_CONTEXT.test(String(context).toLowerCase()) ? 'General contact' : genericRole || 'General inquiries';
  }
  const isGenericEmailLabel = label => label === 'General contact' || label === 'General inquiries';
  const LCH = c => /[A-Za-z0-9._%+\-]/.test(c), DCH = c => /[A-Za-z0-9.\-]/.test(c);

  // Finds emails by scanning around '@' (linear; a plain regex goes quadratic on long tokens)
  function emailsIn(str, fn) {
    let i = -1;
    while ((i = str.indexOf('@', i + 1)) !== -1) {
      let a = i, b = i + 1;
      while (a > 0 && i - a < 64 && LCH(str[a - 1])) a--;
      while (b < str.length && b - i < 255 && DCH(str[b])) b++;
      if (a < i && b > i + 3) fn(str.slice(a, b), a, b);
    }
  }

  // Emails a page builds in JavaScript. Instead of matching one pattern, a tiny evaluator reads the script's
  // string expressions: variables, + concatenation (also "info@" + domain), += , ['info','site.com'].join('@'),
  // String.fromCharCode(...), "moc.etis@ofni".split('').reverse().join(''), .replace() / .concat(), and escaped
  // characters (\x40, @, &#64;). It never runs the script. Every string it can work out is searched.
  const JS_ENT = s => s.replace(/&#(\d{2,3});|&#x([0-9a-f]{2});|&(commat|period|#64|#46);?/gi, (m, d, h, n) =>
    String.fromCharCode(d ? +d : h ? parseInt(h, 16) : /commat|64/.test(n) ? 64 : 46));
  function jsTokens(t) {
    const out = [], n = Math.min(t.length, 120000);
    let i = 0;
    while (i < n && out.length < 40000) {
      const c = t[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === '/' && t[i + 1] === '/') { const j = t.indexOf('\n', i); i = j < 0 ? n : j; continue; }
      if (c === '/' && t[i + 1] === '*') { const j = t.indexOf('*/', i + 2); i = j < 0 ? n : j + 2; continue; }
      if (c === '"' || c === "'" || c === '`') {
        let j = i + 1, s = '', ok = false;
        for (; j < n && j - i < 2000; j++) {
          const ch = t[j];
          if (ch === '\\') {
            const nx = t[j + 1];
            let m;
            if (nx === 'x' && (m = /^[0-9a-f]{2}/i.exec(t.slice(j + 2, j + 4)))) { s += String.fromCharCode(parseInt(m[0], 16)); j += 3; }
            else if (nx === 'u' && (m = /^\{?([0-9a-f]{4,5})\}?/i.exec(t.slice(j + 2, j + 9)))) { s += String.fromCodePoint(parseInt(m[1], 16)); j += 1 + m[0].length; }
            else { s += nx === 'n' || nx === 'r' || nx === 't' ? ' ' : nx || ''; j++; }
            continue;
          }
          if (ch === c) { ok = true; break; }
          if ((ch === '\n' && c !== '`') || (c === '`' && ch === '$' && t[j + 1] === '{')) break;
          s += ch;
        }
        if (ok) { out.push({ k: 's', v: s }); i = j + 1; continue; }
        out.push({ k: 'p', v: c }); i++; continue;
      }
      let m = /^(?:0x[0-9a-f]+|\d+)/i.exec(t.slice(i, i + 12));
      if (m && !/[\w$]/.test(t[i - 1] || '')) { out.push({ k: 'n', v: Number(m[0]) }); i += m[0].length; continue; }
      m = /^[A-Za-z_$][\w$]*/.exec(t.slice(i, i + 80));
      if (m) { out.push({ k: 'i', v: m[0] }); i += m[0].length; continue; }
      m = /^(?:===|!==|==|!=|=>|\+=|[=+,()[\].;:{}])/.exec(t.slice(i, i + 3));
      out.push({ k: 'p', v: m ? m[0] : c }); i += m ? m[0].length : 1;
    }
    return out;
  }
  const JS_DECODE = {
    unescape: s => s.replace(/%u([0-9a-f]{4})|%([0-9a-f]{2})/gi, (m, u, h) => String.fromCharCode(parseInt(u || h, 16))),
    decodeURIComponent: s => decodeURIComponent(s), decodeURI: s => decodeURI(s),
    atob: s => (/^[A-Za-z0-9+/=\s]{4,4000}$/.test(s) && typeof atob === 'function' ? atob(s.replace(/\s+/g, '')) : null),
  };
  // ROT13 ("vasb@fvgr.pbz" = "info@site.com"): an email counts only if its encoded form is not a valid email
  // itself, so a real address is never read the second way
  const ROT13 = s => s.replace(/[a-z]/gi, c => { const b = c <= 'Z' ? 65 : 97; return String.fromCharCode((c.charCodeAt(0) - b + 13) % 26 + b); });
  function rot13Emails(s, fn) {
    emailsIn(ROT13(s), x => { const e = cleanEmail(x); if (e && !cleanEmail(ROT13(x))) fn(e); });
  }
  function jsStrings(text) {
    const T = jsTokens(text), vars = new Map(), found = [];
    const is = (i, v) => T[i] && T[i].k === 'p' && T[i].v === v;
    const isId = (i, v) => T[i] && T[i].k === 'i' && T[i].v === v;
    let steps = 0;
    // term := string | number | name | (expr) | [expr, ...] | String.fromCharCode(n, ...) - then .method() calls
    function term(i, depth) {
      if (++steps > 400000 || depth > 12 || !T[i]) return null;
      const t = T[i];
      let v = null, j = i + 1, arr = null;
      if (t.k === 's') v = t.v;
      else if (t.k === 'n') v = String(t.v);
      else if (isId(i, 'String') && is(i + 1, '.') && isId(i + 2, 'fromCharCode') && is(i + 3, '(')) {
        let k = i + 4, s = '';
        while (T[k] && T[k].k === 'n') { s += String.fromCharCode(T[k].v); k++; if (is(k, ',')) k++; }
        if (!is(k, ')')) return null;
        v = s; j = k + 1;
      } else if (t.k === 'i' && JS_DECODE[t.v] && is(i + 1, '(')) {
        // unescape('%3c%61%20%68%72%65%66...') - Smarty {mailto encode="javascript"} (Open Journal Systems and
        // other PHP sites: voices.no), decodeURIComponent(...), atob('aW5mb0BzaXRlLmNvbQ==')
        const r = expr(i + 2, depth + 1);
        if (!r || !is(r.end, ')')) return null;
        try { v = JS_DECODE[t.v](r.v); } catch (e) { return null; }
        j = r.end + 1;
      } else if (is(i, '(')) {
        const r = expr(i + 1, depth + 1);
        if (!r || !is(r.end, ')')) return null;
        v = r.v; j = r.end + 1;
      } else if (is(i, '[')) {
        arr = []; let k = i + 1;
        while (T[k] && !is(k, ']')) {
          const r = expr(k, depth + 1);
          if (!r) return null;
          arr.push(r.v); k = r.end;
          if (is(k, ',')) k++; else if (!is(k, ']')) return null;
          if (arr.length > 200) return null;
        }
        if (!T[k]) return null;
        j = k + 1;
      } else if (t.k === 'i') {
        let name = t.v;
        while (is(j, '.') && T[j + 1] && T[j + 1].k === 'i' && !is(j + 2, '(')) { name += '.' + T[j + 1].v; j += 2; }
        v = vars.has(name) ? vars.get(name) : vars.get(name.slice(name.lastIndexOf('.') + 1));
        if (v == null) return null;
      } else return null;
      // method calls: .split('') .reverse() .join(x) .replace(a, b) .concat(...) .toLowerCase() .trim()
      for (let guard = 0; is(j, '.') && T[j + 1] && T[j + 1].k === 'i' && is(j + 2, '(') && guard < 12; guard++) {
        const fn = T[j + 1].v, args = [];
        let k = j + 3;
        while (T[k] && !is(k, ')')) {
          const r = expr(k, depth + 1);
          if (!r) return null;
          args.push(r.v); k = r.end;
          if (is(k, ',')) k++; else if (!is(k, ')')) return null;
        }
        if (!T[k]) return null;
        j = k + 1;
        if (fn === 'split' && v != null) { arr = v.split(args[0] == null ? undefined : args[0]); v = null; }
        else if (fn === 'reverse' && arr) arr = arr.slice().reverse();
        else if (fn === 'join' && arr) { v = arr.join(args.length ? args[0] : ','); arr = null; }
        else if (fn === 'replace' && v != null && args.length === 2) v = v.replace(args[0], args[1]);
        else if (fn === 'concat' && v != null) v = v + args.join('');
        else if (/^(?:toLowerCase|toUpperCase|trim|toString|valueOf)$/.test(fn) && v != null) v = fn === 'toUpperCase' ? v : v.trim().toLowerCase();
        else return null;
      }
      if (arr) return null; // an array that was never joined is not a string
      return v == null ? null : { v: String(v).slice(0, 2000), end: j };
    }
    function expr(i, depth = 0) {
      let r = term(i, depth);
      if (!r) return null;
      let v = r.v, end = r.end, n = 0;
      while (is(end, '+') && n++ < 60) {
        const nx = term(end + 1, depth);
        if (!nx) break;
        v += nx.v; end = nx.end;
        if (v.length > 4000) break;
      }
      return { v, end };
    }
    const note = v => { if (v && v.length < 4000 && /@|&#0*64;|&#x40;|&commat;/i.test(v)) found.push(JS_ENT(v)); };
    // two passes: the first learns the variables (a = 'info'; b = a + '@' + d; e += 'site.com'), the second reads everything
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < T.length; i++) {
        const t = T[i];
        if (t.k === 'i' && (is(i + 1, '=') || is(i + 1, ':') || is(i + 1, '+='))) {
          // a.b.c = ... : keep the full dotted name and the last part
          let name = t.v, k = i;
          while (is(k - 1, '.') && T[k - 2] && T[k - 2].k === 'i') { name = T[k - 2].v + '.' + name; k -= 2; }
          const r = expr(i + 2);
          if (r && !is(r.end, '.') && !is(r.end, '(')) {
            const val = is(i + 1, '+=') ? (vars.get(name) || '') + r.v : r.v;
            vars.set(name, val); vars.set(t.v, val);
          }
        }
        if (pass === 1 && (t.k === 's' || t.k === 'i' || is(i, '(') || is(i, '['))) {
          const r = expr(i);
          if (r) note(r.v);
        }
      }
    }
    return found;
  }

  function cleanEmail(raw) {
    let e = safeDec(String(raw)).trim().replace(/^mailto:/i, '').replace(/^(u003e|u003c|&gt;|&lt;|>|<|\\|\/)+/i, '').replace(/[.,;:>)\]'"!?-]+$/, '');
    const at = e.indexOf('@');
    if (at < 1 || at !== e.lastIndexOf('@')) return null;
    let local = e.slice(0, at), dom = e.slice(at + 1);
    // label glued in front: "Emailinfo@", "MailSales@"
    local = local.replace(/^(?:[Ee]-?[Mm]ail|[Mm]ail)(?=(?:info|contact|hello|sales|support|admin|office|enquir|inquir|team|care|help|booking|reservations?|marketing|hr|jobs|careers|press|media|editor|accounts?)$|[A-Z])/, '');
    const labels = dom.split('.');
    if (labels.length < 2) return null;
    let tld = labels.pop();
    const cut = /^([a-z]{2,})[A-Z]/.exec(tld); // "acme.comCall" -> "com"
    if (cut) tld = cut[1];
    tld = tld.toLowerCase();
    if (TLDS.size && !TLDS.has(tld)) {
      let k = tld.length - 1;
      while (k >= 2 && !TLDS.has(tld.slice(0, k))) k--;
      if (k < 2) return null;
      tld = tld.slice(0, k);
    }
    labels.push(tld);
    dom = labels.join('.').toLowerCase().replace(/^www\.(?=[^.]+\.)/, ''); local = local.toLowerCase(); // "contact@www.acme.com" is a typo
    if (!/^[a-z0-9][a-z0-9._%+\-]{0,63}$/.test(local) || /\.\./.test(local) || /\.$/.test(local) || /^[a-f0-9]{16,}$/.test(local)) return null;
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(dom)) return null;
    const em = local + '@' + dom;
    if (JUNK_EXT.test(em) || JUNK_LOCAL.test(local) || JUNK_DOMAIN.test(dom)) return null;
    return em;
  }

  // src: 3 = structured (mailto, JSON-LD, microdata, meta, Cloudflare, data-attrs, inline config), 2 = visible text, 1 = assembled in JS
  function addEmail(S, raw, src, context = '', linked = false, hiddenMetadata = false) {
    const e = cleanEmail(raw);
    if (!e) return null;
    const emailContext = context || (S.emailContexts && S.emailContexts.get(e)) || '';
    if (isExampleEmailContext(emailContext)) return null;
    noteEmailSrc(S, e);
    // every context an email was seen in (the outreach filter looks for "published by / owner / Inhaber")
    if (emailContext) {
      const all = S.ctxAll || (S.ctxAll = new Map()), prev = all.get(e) || '';
      if (prev.length < 1200 && !prev.includes(emailContext)) all.set(e, (prev + ' | ' + emailContext).slice(0, 1200));
    }
    // a keyword email: on a guest-post page AND in that page's own content (a footer / header / menu email is on
    // every page). A page without any header / footer markup can't tell - finalize() checks those across pages.
    const onGuestPage = !!(S.currentKeywordEvidence && S.currentKeywordEvidence.length && S.pageMain && S.pageMain.has(e));
    // pages that show this email in their own content (not only in the header / footer / menu)
    if (S.pageMain && S.pageMain.has(e)) {
      const mp = S.emailMainPages || (S.emailMainPages = new Map());
      (mp.get(e) || mp.set(e, new Set()).get(e)).add(S.curUrl);
    }
    if (onGuestPage) {
      (S.pageHasBoiler ? (S.kwSure || (S.kwSure = new Set())) : (S.kwUnsure || (S.kwUnsure = new Set()))).add(e);
      S.keywordEmails.add(e);
      let pages = S.keywordEmailEvidence.get(e);
      if (!pages) S.keywordEmailEvidence.set(e, pages = new Map());
      let matches = pages.get(S.curUrl);
      if (!matches) pages.set(S.curUrl, matches = new Map());
      S.currentKeywordEvidence.forEach(match => {
        const key = [match.keyword, match.sourceUrl, match.matchedIn].join('\u0000');
        matches.set(key, match);
      });
    }
    const purpose = emailPurpose(context);
    const label = emailLabel(e, context), previous = S.emailLabels.get(e);
    if (!previous || purpose || isGenericEmailLabel(previous) &&
      (!isGenericEmailLabel(label) || previous !== label && label === 'General contact')) S.emailLabels.set(e, label);
    const d = e.slice(e.indexOf('@') + 1);
    const own = !!S.site && (d === S.site || d.endsWith('.' + S.site) || regDomain(d) === S.reg);
    const conf = src === 3 || own && src === 2 ? 3 : src === 2 && (FREEMAIL.test(d) || S.onContact) ? 2 : 1;
    if (onGuestPage && conf >= 2) S.keywordEmailMain.add(e);
    const cur = S.emails.get(e);
    if (!cur) S.emails.set(e, { conf, own, n: S.emails.size, strong: linked, direct: !hiddenMetadata });
    else {
      if (conf > cur.conf) cur.conf = conf;
      if (linked) cur.strong = true;
      if (!hiddenMetadata) cur.direct = true;
    }
    return e;
  }
  function addStructuredEmail(S, raw) {
    const email = cleanEmail(raw);
    if (!email) return null;
    const visibleContext = S.emailContexts && S.emailContexts.get(email) || '';
    const linked = S.mailtoEmails && S.mailtoEmails.has(email);
    S.emailSource = visibleContext || linked
      ? 'Structured metadata (also visible as page text or a mailto link)'
      : 'Structured metadata (not visible in page text)';
    return addEmail(S, email, visibleContext || linked ? 3 : 1, visibleContext, linked, !visibleContext && !linked);
  }

  // ==========================================================================
  // 5) SOCIAL PROFILES: normalise to the profile root, then pick the best per platform
  // ==========================================================================
  const SOCIAL_HOSTS = [
    ['facebook', /^(?:facebook\.com|fb\.com|fb\.me)$/], ['instagram', /^(?:instagram\.com|instagr\.am)$/], ['linkedin', /^linkedin\.com$/],
    ['twitter', /^(?:twitter\.com|x\.com)$/], ['youtube', /^youtube\.com$/], ['tiktok', /^tiktok\.com$/],
    ['telegram', /^(?:t\.me|telegram\.me|telegram\.dog)$/], ['pinterest', /^pinterest\.(?:[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/], ['threads', /^threads\.(?:net|com)$/]
  ];
  const RESERVED = {
    facebook: /^(sharer|sharer\.php|share|share\.php|dialog|plugins|tr|policies|policy\.php|help|login|login\.php|groups|events|watch|photo|photo\.php|photos|story\.php|permalink\.php|hashtag|home\.php|ads|business|legal|privacy|gaming|marketplace|settings|notes|media|l\.php|v\d+(\.\d+)?|reel|reels|stories|search|terms|cookies|careers|recover|r\.php|messages|friends|composer|bookmarks|fundraisers|live|places|offers|jobs|ajax|dyi|privacy_policy|about)$/i,
    instagram: /^(p|reel|reels|explore|accounts|stories|tv|direct|about|developer|legal|web|embed|static|graphql|api|oauth|challenge|privacy|terms|session|emails|ar)$/i,
    twitter: /^(intent|share|home|i|search|hashtag|explore|settings|login|signup|tos|privacy|notifications|messages|widgets|compose|account|oauth|download|about|jobs|rules|en|lists|who_to_follow)$/i,
    pinterest: /^(pin|pins|ideas|search|_|today|business|explore|categories|topics|settings|login|source|static|resource|discover|about|terms|privacy|oauth|board)$/i,
    telegram: /^(share|s|iv|addstickers|addemoji|proxy|socks|joinchat|setlanguage|login|c)$/i
  };
  // Theme/vendor/platform accounts that show up in footers but are not the site's own profile
  const VENDOR = /^(envato|envatomarket|themeforest|codecanyon|pencidesign|elementor|wpbakery|woocommerce|wordpress|wordpressdotcom|shopify|shopifyplus|wix|wixcom|squarespace|godaddy|hostinger|bluehost|siteground|jquery|cloudflare|facebook|meta|instagram|twitter|x|youtube|tiktok|linkedin|pinterest|telegram|threads|google|googlemaps|apple|microsoft|automattic|jetpack|wpengine|kinsta|astra|wpastra|generatepress|oceanwp|flatsome|divi|elegantthemes|themeisle|thimpress|qodeinteractive|mikadothemes|edgethemes|themefusion|avada|bdthemes|themerex|ancorathemes|axiomthemes|themegoods|thememove|themezaa|templatemonster)$/;
  const SOC_HINT = /facebook|fb\.(?:com|me)|instagr|linkedin|twitter|x\.com|youtube|tiktok|t\.me|telegram|pinterest|threads\./i;
  const CHROME_SEL = 'header,footer,nav,[class*=footer],[id*=footer],[class*=header],[id*=header],[class*=social],[id*=social],[class*=follow],[class*=topbar],[class*=top-bar]';

  const mkSoc = (k, url, handle) => ({ k, url, handle: String(handle).toLowerCase(), key: String(handle).toLowerCase() });
  function socialProfile(href) {
    let u;
    try { u = new URL(String(href).trim().replace(/^\/\//, 'https://')); } catch (e) { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    let h = u.hostname.toLowerCase();
    if (/^(l|lm)\./.test(h)) return null; // facebook outbound-redirect hosts
    h = h.replace(/^(?:www|m|mobile|web|mbasic|touch|business)\./, '').replace(/^[a-z]{2}(?:-[a-z]{2})?\.(?=(?:linkedin|facebook|pinterest)\.)/, '');
    const plat = SOCIAL_HOSTS.find(([, re]) => re.test(h));
    if (!plat) return null;
    const k = plat[0], seg = u.pathname.split('/').filter(Boolean).map(safeDec), s0 = seg[0] || '', s0l = s0.toLowerCase();
    switch (k) {
      case 'facebook': {
        if (s0l === 'profile.php') { const id = u.searchParams.get('id') || ''; return /^\d{5,}$/.test(id) ? mkSoc(k, 'https://www.facebook.com/profile.php?id=' + id, id) : null; }
        if ((s0l === 'pages' || s0l === 'people') && seg[1] && !/^(category|create)$/i.test(seg[1])) {
          const id = seg[2] && /^\d+$/.test(seg[2]) ? '/' + seg[2] : '';
          return mkSoc(k, 'https://www.facebook.com/' + s0l + '/' + seg[1] + id, seg[1]);
        }
        const handle = s0l === 'pg' ? seg[1] : s0;
        if (!handle || RESERVED.facebook.test(handle) || !/^[\w.\-]{2,80}$/.test(handle) || /\.php$/i.test(handle)) return null;
        return mkSoc(k, 'https://www.facebook.com/' + handle, handle);
      }
      case 'instagram': return /^[\w.]{2,30}$/.test(s0) && !RESERVED.instagram.test(s0) ? mkSoc(k, 'https://www.instagram.com/' + s0, s0) : null;
      case 'twitter': return /^\w{1,15}$/.test(s0) && !RESERVED.twitter.test(s0) ? mkSoc(k, 'https://' + h + '/' + s0, s0) : null;
      case 'linkedin': return /^(company|in|school|showcase)$/i.test(s0) && seg[1] && seg[1].length >= 2 ? mkSoc(k, 'https://www.linkedin.com/' + s0l + '/' + seg[1], seg[1]) : null;
      case 'youtube':
        if (s0.startsWith('@')) return /^@[\w.\-]{2,100}$/.test(s0) ? mkSoc(k, 'https://www.youtube.com/' + s0, s0.slice(1)) : null;
        return /^(c|channel|user)$/i.test(s0) && seg[1] ? mkSoc(k, 'https://www.youtube.com/' + s0l + '/' + seg[1], seg[1]) : null;
      case 'tiktok': return /^@[\w.]{2,24}$/.test(s0) ? mkSoc(k, 'https://www.tiktok.com/' + s0, s0.slice(1)) : null;
      case 'telegram': return /^[A-Za-z]\w{3,31}$/.test(s0) && !RESERVED.telegram.test(s0) ? mkSoc(k, 'https://t.me/' + s0, s0) : null;
      case 'pinterest': return /^[\w.\-]{3,30}$/.test(s0) && !RESERVED.pinterest.test(s0) ? mkSoc(k, 'https://www.pinterest.com/' + s0, s0) : null;
      case 'threads': return /^@[\w.]{2,30}$/.test(s0) ? mkSoc(k, 'https://www.threads.net/' + s0, s0.slice(1)) : null;
    }
    return null;
  }
  const brandMatch = (S, handle) => {
    const b = S.brand || '', h = String(handle).replace(/[^a-z0-9]/g, '');
    return b.length >= 3 && (h.includes(b) || (h.length >= 4 && b.includes(h)));
  };
  // w: 10 JSON-LD sameAs, 8 rel=me, 7 meta tags, 6 link in header/footer/social block, 4 other link, 1 raw text
  function addSoc(S, href, w) {
    const p = socialProfile(href);
    if (!p) return;
    const brand = brandMatch(S, p.handle);
    if (!brand && VENDOR.test(p.handle.replace(/[^a-z0-9]/g, ''))) return;
    noteSrc(S, 'soc|' + p.k + '|' + p.key);
    const m = S.soc[p.k] || (S.soc[p.k] = new Map()), c = m.get(p.key);
    if (c) { c.n++; if (w > c.w) c.w = w; }
    else m.set(p.key, { url: p.url, w, n: 1, brand, order: m.size });
  }
  function bestSoc(m) {
    let best = null, bs = -1;
    for (const c of m.values()) {
      const s = c.w + Math.min(c.n, 4) * 0.5 + (c.brand ? 4 : 0);
      if (s > bs || (s === bs && c.order < best.order)) { best = c; bs = s; }
    }
    return best ? best.url : '';
  }


  // ==========================================================================
  // 5b) CONTACT FORM DETECTION
  // Only ever READS a page; it never changes what emails / phones / social links are found.
  //   native  = a real <form> (or loose fields) with a message box / contact-style fields
  //   embed   = a dedicated form service in an iframe (Google Forms, Typeform, HubSpot, Jotform ...)
  //   widget  = a form script that builds the form with JavaScript (not visible in the HTML) -> "Likely"
  // ==========================================================================
  const EMBED_HOSTS = [
    [/(^|\.)docs\.google\.com$/, 'Google Forms', /^\/forms\//], [/^forms\.gle$/, 'Google Forms'], [/^forms\.office\.com$/, 'Microsoft Forms'],
    [/(^|\.)typeform\.com$/, 'Typeform'], [/(^|\.)jotform\.(?:com|me|eu)$/, 'Jotform'], [/^(?:share\.hsforms\.com|forms\.hubspot\.com|[\w-]+\.hsforms\.(?:com|net))$/, 'HubSpot'],
    [/(^|\.)tally\.so$/, 'Tally'], [/(^|\.)airtable\.com$/, 'Airtable', /^\/(?:embed|shr)/], [/(^|\.)wufoo\.com$/, 'Wufoo'],
    [/(^|\.)formstack\.com$/, 'Formstack'], [/(^|\.)cognitoforms\.com$/, 'Cognito Forms'], [/(^|\.)paperform\.co$/, 'Paperform'],
    [/(^|\.)zohopublic\.(?:com|in|eu)$/, 'Zoho Forms'], [/^forms\.zoho\.[a-z.]+$/, 'Zoho Forms'], [/(^|\.)zfrmz\.(?:com|in|eu)$/, 'Zoho Forms'],
    [/(^|\.)monday\.com$/, 'monday.com', /^\/forms?\//], [/(^|\.)smartsheet\.com$/, 'Smartsheet', /^\/b\/form/], [/(^|\.)123formbuilder\.com$/, '123FormBuilder'],
    [/(^|\.)formsite\.com$/, 'Formsite'], [/(^|\.)fillout\.com$/, 'Fillout'], [/(^|\.)forms\.clickup\.com$/, 'ClickUp Forms'], [/(^|\.)formcrafts\.com$/, 'FormCrafts'],
    [/(^|\.)form\.taxi$/, 'Form.taxi'], [/(^|\.)getform\.io$/, 'Getform'], [/(^|\.)ninjaforms\.com$/, 'Ninja Forms'], [/(^|\.)koalendar\.com$/, null]
  ];
  // Scripts / markers that build a form in the browser (the <form> is not in the downloaded HTML)
  const WIDGET_SIGS = [
    [/hbspt\.forms\.create|class=["'][^"']*\bhbspt-form\b|js\.hsforms\.net\/forms/i, 'HubSpot'],
    [/data-tally-src|Tally\.loadEmbeds|tally\.so\/widgets\/embed/i, 'Tally'],
    [/data-tf-(?:live|widget|popup|slider|sidetab|popover)|embed\.typeform\.com\/next\/embed/i, 'Typeform'],
    [/jotfor\.ms\/s\/umd|JotformFeedback|form\.jotform\.com\/jsform/i, 'Jotform'],
    [/Cognito\.mount|services\.cognitoforms\.com\/scripts\/embed/i, 'Cognito Forms'],
    [/js\.formstack\.com|wufoo\.com\/scripts\/embed/i, 'Formstack / Wufoo'],
    [/data-paperform-id|paperform\.co\/__embed/i, 'Paperform'],
    [/zf_resizeIframe|zohopublic\.\w+\/zf\//i, 'Zoho Forms'],
    [/fillout\.com\/embed|data-fillout-id/i, 'Fillout']
  ];
  // Known form plugins / platforms: the class, id or action gives them away even before looking at the fields
  const PLUGIN_SIGS = [
    [/\bwpcf7\b|wpcf7-form|contact-form-7/i, 'Contact Form 7'], [/\bwpforms-form\b|wpforms-container|wpforms\[/i, 'WPForms'],
    [/\bgform_wrapper\b|\bgform_body\b|gform_submit|gform_fields/i, 'Gravity Forms'], [/\bnf-form-cont\b|nf-form-layout|ninja-forms-form/i, 'Ninja Forms'],
    [/\belementor-form\b|elementor-field-group/i, 'Elementor Form'], [/\bfrm_forms\b|\bfrm-show-form\b|with_frm_style/i, 'Formidable'],
    [/\bfluentform\b|\bff-el-group\b|frm-fluent-form/i, 'Fluent Forms'], [/\bforminator-(?:custom-form|ui|form)\b/i, 'Forminator'],
    [/\beverest-forms\b|evf-form/i, 'Everest Forms'], [/\bmetform\b|mf-input/i, 'MetForm'], [/\bhappyforms-form\b|hf-form/i, 'HappyForms'],
    [/\bhs-form\b|hbspt-form|hsForm_/i, 'HubSpot'], [/\bjotform-form\b|jotform\.com\/submit/i, 'Jotform'], [/wufoo\.com/i, 'Wufoo'],
    [/formspree\.io|formsubmit\.co|formcarry\.com|getform\.io|web3forms\.com|usebasin\.com|basin\.io|formspark\.io|staticforms\.xyz/i, 'Form service'],
    [/data-netlify|netlify-honeypot/i, 'Netlify Forms'], [/id=["']?contact_form|action=["'][^"']*\/contact#contact_form|name=["']form_type["'][^>]*value=["']contact["']/i, 'Shopify contact form'],
    [/\bcf-form\b|contact-?form|contactform|contact_form|enquiry-?form|inquiry-?form|enquiryform/i, 'Contact form']
  ];
  const NOT_FORM_CTX = /subscribe|subscription|newsletter|signup|sign-up|sign_up|mc-embedded|mailchimp|klaviyo|list-manage|sendinblue|brevo|convertkit|mailerlite|substack|feedburner|campaign-?monitor|mailpoet|jetpack_subscription|follow\.it|getresponse|aweber|omnisend|drip\.com|constantcontact|ctct/i;
  const SEARCH_CTX = /(^|[\s_.#-])(search|searchform|search-form|site-search|woocommerce-product-search|gsc)(?=$|[\s_.#-])/i;
  const SKIP_ACTION = /wp-comments-post|\/cart\b|\/checkout|\/basket|\/account\/(login|register)|\/login|\/signin|\/sign-in|\/register|\/wp-login|\/wp-admin|\/search|[?&]s=|\/customer\/account|\/cdn-cgi\/|\/subscribe|\/newsletter/i;
  const COMMENT_CTX = /comment|reply|replies|review|rating|testimonial|guestbook|guest-book|feedback-?on/i;
  const CAPTCHA_FIELD = /g-recaptcha-response|h-captcha-response|cf-turnstile-response|captcha|recaptcha|honeypot|hp[-_]?field|_wpcf7_|nonce/i;
  const MSG_HINT = /messag|comment|enquir|inquir|query|question|help|how can|your (?:needs|requirement|project)|requirement|details|description|tell us|write|note|remarks?|nachricht|mensaje|mensagem|bericht|besked|meddelande|viesti|wiadomo|zpráv|üzenet|mesaj|pesan|メッセージ|お問い合わせ|内容|留言|信息|訊息|메시지|문의|сообщ|رسالة|संदेश/i;
  const CTX_HINT = /contact|enquir|inquir|quote|callback|call-?back|get-?in-?touch|message|request|appointment|booking|reach-?us|talk-?to|write-?to|kontakt|contacto|contato|contatti|iletisim|お問い合わせ|联系|联络|問い合わせ|연락|문의|связ|контакт/i;

  // The visible, user-fillable fields of a form (or of a loose group of fields)
  function formFields(root) {
    const f = { text: 0, email: 0, tel: 0, area: 0, select: 0, check: 0, file: 0, name: 0, msg: 0, password: 0, search: 0, total: 0 };
    root.querySelectorAll('input,textarea,select').forEach(el => {
      const tag = el.localName, type = (el.getAttribute('type') || 'text').toLowerCase();
      const id = [el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('class')].join(' ');
      if (tag === 'input' && /^(hidden|submit|button|image|reset)$/.test(type)) return;
      if (CAPTCHA_FIELD.test(id) || el.getAttribute('aria-hidden') === 'true' && tag === 'textarea') return;
      const hint = [id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('autocomplete'), el.getAttribute('title')].join(' ').toLowerCase();
      const lab = (() => { const i = el.getAttribute('id'); const l = i && root.querySelector && root.querySelector('label[for="' + i.replace(/"/g, '') + '"]'); return l ? (l.textContent || '').toLowerCase() : ''; })();
      const all = hint + ' ' + lab;
      f.total++;
      if (tag === 'textarea') { f.area++; f.msg++; return; }
      if (tag === 'select') { f.select++; return; }
      if (type === 'password') { f.password++; return; }
      if (type === 'search') { f.search++; return; }
      if (type === 'checkbox' || type === 'radio') { f.check++; return; }
      if (type === 'file') { f.file++; return; }
      if (type === 'email' || /e-?mail|correo|courriel|メール|邮箱|почт/.test(all)) f.email++;
      else if (type === 'tel' || /phone|mobile|\btel\b|telefon|tel[eé]fono|whats|手机|电话|電話|телефон/.test(all)) f.tel++;
      else f.text++;
      if (/\bname\b|nombre|nom\b|vorname|nachname|imi[eę]|jméno|isim|nama|お名前|氏名|姓名|имя|नाम/.test(all)) f.name++;
      if (MSG_HINT.test(all) && tag === 'input') f.msg++;
    });
    return f;
  }

  // Returns { name, kind } when `box` (a <form> or a wrapper of loose fields) is a contact / enquiry form, else null
  function judgeForm(box) {
    const attr = n => (box.getAttribute && box.getAttribute(n)) || '';
    const sig = [attr('id'), attr('class'), attr('action'), attr('name'), attr('data-form-type'), attr('data-netlify')].join(' ');
    const action = attr('action');
    const f = formFields(box);
    if (f.password || f.search) return null;                                   // login / register / search
    if (/^search$/i.test(attr('role')) || SEARCH_CTX.test(sig)) return null;
    if (/commentform|comment-form|respond/i.test(attr('id') + ' ' + attr('class')) && !/contact/i.test(sig)) return null;
    if (SKIP_ACTION.test(action) && !/contact/i.test(action)) return null;
    if (!f.total) return null;
    const html = (box.outerHTML || '').slice(0, 6000);
    const btn = [...box.querySelectorAll('button,input[type=submit],input[type=button]')].map(b => (b.textContent || '') + ' ' + (b.getAttribute('value') || '')).join(' ');
    if (COMMENT_CTX.test(sig + ' ' + btn) && !/contact|enquir|inquir|get in touch|touch/i.test(sig + ' ' + btn)) return null; // blog comment / product review
    const news = NOT_FORM_CTX.test(sig) || NOT_FORM_CTX.test(btn) || (!f.area && NOT_FORM_CTX.test(html.slice(0, 3000)));
    let plugin = null;
    for (const [re, nm] of PLUGIN_SIGS) if (re.test(sig + ' ' + html.slice(0, 2500))) { plugin = nm || plugin; if (nm) break; }
    // A message box next to at least one other field is the clearest sign of a contact form
    if (f.area && f.total >= 2 && !(news && f.total <= 2 && !plugin)) return { name: plugin || 'Contact form', kind: 'native' };
    if (f.area && plugin) return { name: plugin, kind: 'native' };
    // No message box: needs name + email/phone and a contact-style context ("Get a quote", "Request a call back" ...)
    const ctx = CTX_HINT.test(sig) || CTX_HINT.test(btn) || !!plugin;
    if (!news && ctx && f.total >= 3 && (f.email || f.tel) && (f.name || f.text >= 1)) return { name: (plugin || 'Enquiry form') + (plugin ? '' : ' (no message box)'), kind: 'native' };
    if (!news && plugin && f.total >= 2 && (f.email || f.tel)) return { name: plugin, kind: 'native' };
    return null;
  }

  // Frames that are never a form (maps, video, chat, captcha, analytics ...): any OTHER foreign frame on a contact page makes the answer 'unsure'
  const SAFE_FRAME = /(^|\.)(google\.[a-z.]+|googletagmanager\.com|gstatic\.com|youtube(?:-nocookie)?\.com|youtu\.be|vimeo\.com|facebook\.com|fb\.com|twitter\.com|x\.com|instagram\.com|linkedin\.com|tiktok\.com|pinterest\.com|openstreetmap\.org|mapbox\.com|bing\.com|doubleclick\.net|hotjar\.com|soundcloud\.com|spotify\.com|calendly\.com|stripe\.com|paypal\.com|disqus\.com|addthis\.com|sharethis\.com|cookiebot\.com|onetrust\.com|trustpilot\.com|tawk\.to|crisp\.chat|intercom\.io|tidio\.co|livechatinc\.com|drift\.com|freshchat\.com|zdassets\.com|hcaptcha\.com|cloudflare\.com|wp\.com|gravatar\.com|bitrix24\.[a-z]+)$/i;

  // Looks at one parsed page: returns [{ kind, name, href? }] (empty = no form on this page)
  function formsIn(doc, raw, pageUrl, isContact, site) {
    const out = [], seen = new Set();
    const add = (kind, name) => { const k = kind + '|' + name; if (!seen.has(k)) { seen.add(k); out.push({ kind, name }); } };
    // 1) real <form> elements
    const inForm = new Set();
    doc.querySelectorAll('form').forEach(fm => {
      fm.querySelectorAll('textarea').forEach(t => inForm.add(t));
      const j = judgeForm(fm);
      if (j) add(j.kind, j.name);
    });
    // 2) loose fields with no <form> tag (React / JS-built pages): a message box with an email / phone / name field next to it
    doc.querySelectorAll('textarea').forEach(t => {
      if (inForm.has(t) || CAPTCHA_FIELD.test([t.getAttribute('name'), t.getAttribute('id'), t.getAttribute('class')].join(' '))) return;
      let box = t.parentElement;
      for (let d = 0; box && d < 6; d++, box = box.parentElement) {
        if (box.localName === 'body' || box.localName === 'html') { box = null; break; }
        const f = formFields(box);
        if (f.total >= 2 && (f.email || f.tel || f.name || f.text) && f.total <= 14) break;
      }
      if (box && !box.closest('form') && judgeForm(box)) add('native', 'Contact form (no <form> tag)');
    });
    // 3) dedicated form services in an iframe
    doc.querySelectorAll('iframe[src],iframe[data-src],iframe[data-lazy-src]').forEach(fr => {
      const src = fr.getAttribute('src') || fr.getAttribute('data-src') || fr.getAttribute('data-lazy-src') || '';
      let u; try { u = new URL(src.replace(/^\/\//, 'https://')); } catch (e) { return; }
      const h = u.hostname.toLowerCase();
      for (const [re, name, path] of EMBED_HOSTS) if (name && re.test(h) && (!path || path.test(u.pathname))) { add('embed', 'Embedded ' + name); break; }
    });
    // 3b) a button / link that opens a dedicated form ("Open contact form" -> Typeform / Google Forms ...)
    doc.querySelectorAll('a[href]').forEach(a => {
      const h = (a.getAttribute('href') || '').trim();
      if (!/^(?:https?:)?\/\//i.test(h)) return;
      let u; try { u = new URL(h.replace(/^\/\//, 'https://')); } catch (e) { return; }
      const host = u.hostname.toLowerCase();
      for (const [re, name, path] of EMBED_HOSTS) {
        if (!name || !re.test(host) || (path && !path.test(u.pathname))) continue;
        if (!isContact && !CTX_HINT.test([a.textContent, a.getAttribute('title'), a.getAttribute('aria-label')].join(' '))) break; // a random survey link
        if (u.pathname.length > 1) { add('link', name + ' form link'); out[out.length - 1].href = u.href; }
        break;
      }
    });
    // 3c) a foreign frame we cannot read (only matters on a contact page when nothing else was found)
    if (isContact && !out.length) {
      doc.querySelectorAll('iframe[src],iframe[data-src]').forEach(fr => {
        const src = fr.getAttribute('src') || fr.getAttribute('data-src') || '';
        try {
          const h = new URL(src.replace(/^\/\//, 'https://')).hostname.toLowerCase();
          if (h && regDomain(h) !== regDomain(site || '') && !SAFE_FRAME.test(h)) add('frame', h.replace(/^www\./, ''));
        } catch (e) {}
      });
    }
    // 4) form scripts that build the form with JavaScript
    if (!out.some(x => x.kind !== 'frame')) for (const [re, name] of WIDGET_SIGS) if (re.test(raw)) { add('widget', name + ' form widget'); break; }
    return out;
  }

  // ==========================================================================
  // 6) PAGE EXTRACTION
  // ==========================================================================
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'canvas', 'head', 'select']);
  const BLOCK_TAGS = new Set(['p', 'div', 'li', 'ul', 'ol', 'td', 'th', 'tr', 'table', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'address', 'footer', 'header',
    'section', 'article', 'aside', 'nav', 'main', 'form', 'fieldset', 'dd', 'dt', 'dl', 'blockquote', 'pre', 'figure', 'figcaption', 'hr', 'body']);

  // "tight" = plain textContent (keeps obfuscations like info<span>@</span>acme.com together);
  // "spaced" = a space around every element (stops "info@acme.com"+"Call" -> "info@acme.comCall")
  // Junk hidden inside an email so bots read it wrong: team<span style="display:none">null</span>@site.com
  // shows "team@site.com" but the text is "teamnull@site.com". A short hidden bit with no "@" is skipped; a hidden
  // email (shown by a click) and larger hidden blocks are still read.
  const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i;
  function junkHidden(el) {
    if (!el.getAttribute) return false;
    if (!HIDDEN_STYLE.test(el.getAttribute('style') || '') && !el.hasAttribute('hidden')) return false;
    const t = el.textContent || '';
    return t.length <= 40 && !/@|＠|[\[\(]\s*at\s*[\]\)]/i.test(t);
  }
  function texts(root) {
    const tight = [], spaced = [];
    const walk = (n, depth) => {
      if (depth > 400) return;
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) { tight.push(c.data); spaced.push(c.data); }
        else if (c.nodeType === 1) {
          const tag = (c.localName || c.tagName || '').toLowerCase();
          if (SKIP_TAGS.has(tag) || junkHidden(c)) continue;
          const block = BLOCK_TAGS.has(tag);
          spaced.push(block ? '\n' : ' '); if (block) tight.push('\n');
          walk(c, depth + 1);
          spaced.push(block ? '\n' : ' '); if (block) tight.push('\n');
        }
      }
    };
    if (root) walk(root, 0);
    const fix = s => s.join('').slice(0, RAW_MAX).replace(/＠/g, '@')
      .replace(/\s*[\[\(\{<]\s*(?:at|@)\s*[\]\)\}>]\s*/gi, '@').replace(/\s*[\[\(\{<]\s*dot\s*[\]\)\}>]\s*/gi, '.');
    return { tight: fix(tight), spaced: fix(spaced) };
  }
  // ---- Where on the page an email sits: the page's own content, or the header / footer / menu / sidebar that
  // every page repeats. A footer email is on every guest-post page too, which says nothing about guest posts
  // (www.vefogix.com: nova@vefogix.com in the footer of every page).
  const BOILER_TAG = /^(?:footer|header|nav|aside)$/;
  const BOILER_ROLE = /^(?:contentinfo|banner|navigation|complementary)$/;
  const BOILER_ATTR = /(?:^|[\s_-])(?:footer|foot|sidebar|widgets?|topbar|top-bar|copyright|site-info|masthead|header|navbar|nav|menu|offcanvas)(?=$|[\s_-])/i;
  // "right-sidebar", "has-sidebar", "sidebar-left", "no-header": a layout setting on the page wrapper (the page
  // HAS a sidebar), not a sidebar itself (millionairehabits.us: <div class="main ts-contain cf right-sidebar">)
  const LAYOUT_CLS = /(?:^|\s)(?:(?:left|right|has|no|with|without|both|one|two|full|layout|is)[-_]+(?:sidebar|header|footer|nav|menu)s?|sidebar[-_]+(?:left|right|none))(?=\s|$)/gi;
  const layoutFree = cls => String(cls).replace(LAYOUT_CLS, ' ');
  const CONTENT_CLS = /(?:^|\s)(?:entry-content|post-content|page-content|article-content|post-body|entry-body|single-content)(?=\s|$)/i;
  function boilerOf(el, bodyLen) {
    for (let n = el, d = 0; n && n.nodeType === 1 && d < 40; n = n.parentElement, d++) {
      const t = n.localName;
      if (t === 'body' || t === 'html' || t === 'main' || t === 'article' || n.getAttribute('role') === 'main') return false;
      const cls = n.getAttribute('class') || '';
      // the page's own content box ("entry-content", "post-content"): what wraps it is layout, not a footer
      if (CONTENT_CLS.test(cls)) return false;
      const hit = BOILER_TAG.test(t) || BOILER_ROLE.test(n.getAttribute('role') || '') ||
        BOILER_ATTR.test(layoutFree(cls) + ' ' + (n.getAttribute('id') || ''));
      // a wrapper around most of the page ("has-header-image", "page-header-wrap") is not a footer
      if (hit && (n.textContent || '').length < bodyLen * 0.5) return true;
    }
    return false;
  }
  const fixAt = s => s.replace(/＠/g, '@').replace(/\s*[\[\(\{<]\s*(?:at|@)\s*[\]\)\}>]\s*/gi, '@').replace(/\s*[\[\(\{<]\s*dot\s*[\]\)\}>]\s*/gi, '.');
  // emails written in the page's own content (not only in its header / footer / menu / sidebar)
  function locateEmails(doc) {
    const main = new Set(), body = doc.body;
    if (!body) return { main, bodyLen: 1, hasBoiler: false };
    const bodyLen = (body.textContent || '').length || 1;
    const put = (raw, el) => { const e = cleanEmail(raw); if (e && el && !boilerOf(el, bodyLen)) main.add(e); };
    const walker = doc.createTreeWalker(body, 4);
    let node, n = 0;
    while ((node = walker.nextNode()) && n++ < 60000) {
      const d = node.data;
      if (!d || !/@|＠|[\[\(\{<]\s*at\s*[\]\)\}>]/i.test(d)) continue;
      let el = node.parentElement;
      if (!el || el.closest('script,style,noscript,template')) continue;
      for (let k = 0, found = false; el && k < 3 && !found; k++, el = el.parentElement) {
        const owner = el;
        emailsIn(fixAt((el.textContent || '').slice(0, 3000)), x => { found = true; put(x, owner); });
      }
    }
    doc.querySelectorAll('a[href]').forEach(a => {
      const h = (a.getAttribute('href') || '').trim();
      if (/^mailto:/i.test(h)) safeDec(h.slice(7)).split('?')[0].split(',').forEach(x => put(x, a));
      const m = /email-protection#([0-9a-f]{6,})/i.exec(h);
      if (m) put(cf(m[1]), a);
    });
    doc.querySelectorAll('[data-cfemail]').forEach(el => put(cf(el.getAttribute('data-cfemail') || ''), el));
    doc.querySelectorAll('[data-user][data-domain],[data-name][data-domain]').forEach(el =>
      put((el.getAttribute('data-user') || el.getAttribute('data-name')) + '@' + el.getAttribute('data-domain'), el));
    const hasBoiler = !!doc.querySelector('footer,header,nav,[role="contentinfo"],[class*="footer"],[id*="footer"],[class*="Footer"],[id*="Footer"]');
    return { main, bodyLen, hasBoiler };
  }

  // ---- Is this a guest-post page: the site inviting articles ("Write for us", "Guest post guidelines",
  // "Submit a guest post", "Contribute")? Its title or main heading names it, or its own text invites
  // submissions. A keyword in the page's address, in a link to it, or a blog post / sales page that merely
  // mentions guest posts does not make a guest-post page.
  const HEAD_INTENT = /write (?:for|with) (?:us|me)|guidelines|submi(?:t|ssion)|contribut|become an? |guest (?:author|writer|blogger|contributor)s?|accepting|wanted|looking for (?:writers|authors|contributors)|pitch/i;
  const GUEST_INTENT = /\b(?:we(?:'re| are)? (?:now |currently |always |happily )?(?:accept(?:ing|s)?|welcom(?:e|es|ing)|publish(?:ing|es)?|(?:are )?looking for|open to)\b[^.!?]{0,40}\b(?:guest|contribut|submission|articles?|posts?|writers?|authors?|pitch)|(?:submit|send|email|pitch|share)(?: us)? (?:your|a) (?:guest|article|post|pitch|idea|story|draft|content|submission|topic)|(?:our|these|the) (?:guest[- ]post(?:ing)?|submission|contributor|contribution|editorial|writer'?s?|content|author) (?:guidelines|requirements|rules|policy|policies)|write (?:for|with) us|become an? (?:contributor|guest (?:author|writer|blogger|contributor))|accepting guest posts?|guest (?:posts?|articles?|contributions?|authors?|writers?) (?:are|is) welcome)/i;
  // A blog post / news article: WordPress "single-post" body, Article / BlogPosting structured data, a dated
  // /blog(s)/ or /news/ address, or a long article slug. (og:type "article" is not used: Yoast sets it on
  // ordinary pages too.)
  const ARTICLE_LD = /"@type"\s*:\s*\[?\s*"(?:BlogPosting|NewsArticle|Article|Posting|SocialMediaPosting|Report|TechArticle|LiveBlogPosting)"/;
  function isArticlePage(doc, S, pageUrl) {
    const bodyCls = (doc.body && doc.body.getAttribute('class')) || '';
    if (/\b(?:single-post|single-format-|postid-|blog-post|article-page|news-article)\b/.test(bodyCls)) return true;
    if ([...doc.querySelectorAll('script[type="application/ld+json"]')].some(s => ARTICLE_LD.test(s.textContent || ''))) return true;
    let p = '';
    try { p = decodeURIComponent(new URL(pageUrl).pathname).toLowerCase(); } catch (e) { return false; }
    if (/\/(?:19|20)\d\d\/(?:\d\d?\/)?/.test(p)) return true; // /2021/05/my-trip/
    const segs = p.split('/').filter(Boolean);
    if (segs.length >= 2 && /^(?:blogs?|news|articles?|posts?|stories|insights|magazine|resources?\/blog)$/.test(segs[segs.length - 2]) &&
      segs[segs.length - 1].split(/[-_]+/).length >= 4) return true; // /blog/how-to-pitch-a-guest-post
    return !keywordPageUrlOk(S, pageUrl, 'x'); // a long slug that only mentions a keyword
  }
  const HEAD_FILLER = new Set(['us', 'me', 'with', 'our', 'the', 'a', 'an', 'page', 'here', 'now', 'today']);
  const SELLER_KW = /\b(?:guest (?:post|posts|posting|blogging|article|articles)|sponsored|paid)\b/;
  function guestPageEvidence(S, doc, pageUrl, lang) {
    if (!S.pageKeywords.length) return [];
    const firstSeg = s => String(s || '').replace(/\s+/g, ' ').split(/\s*[|:]\s|\s[\-–—·»]\s|\s[–—»]\s?/)[0].trim(); // "Write for Us: Read our guidelines" -> "Write for Us"
    const h1s = [...doc.querySelectorAll('h1')].slice(0, 2);
    const heads = [firstSeg(doc.title), ...h1s.map(h => firstSeg(h.textContent))].filter(Boolean);
    // Template sites: the same title on every page and no <h1> - the page's heading is its first <h2>
    // ("Contact Us" on /contact.html). Used only when the page's address names the keyword too.
    if (!h1s.length && matchingPageUrlKeywords(S, pageUrl).length) {
      const h2 = [...doc.querySelectorAll('h2')].find(h => !h.closest('header,nav,footer,aside,[role="navigation"],[role="contentinfo"]'));
      if (h2) heads.push(firstSeg(h2.textContent));
    }
    const short = s => s.split(' ').length <= 7;
    const headKw = [...new Set(heads.filter(short).flatMap(h => matchingPageKeywords(S, h)))];
    const mainText = keywordPageText(doc);
    const intent = GUEST_INTENT.test(mainText);
    const english = !lang || /^en\b/.test(lang);
    const namesItself = heads.some(h => short(h) && HEAD_INTENT.test(h) && matchingPageKeywords(S, h).length);
    // The title / heading IS one of the keywords ("Engage with us", "Advertise", "Work with us" - phrases the
    // user typed in): the site named the page that way. Not the seller words ("Guest Posting", "Sponsored
    // Post"): a service page carries those, so they still need an invitation in the text.
    // "Contact Us" is the keyword "contact", "Engage" / "Engage with us" the same page: small filler words
    // (us, with, our, page...) are left out on both sides before comparing.
    const core = s => normalizeKeywordText(s).split(' ').filter(w => w && !HEAD_FILLER.has(w));
    const isHeadKw = h => { const n = core(h); return n.length > 0 && S.pageKeywords.some(k => { const c = core(k); return !SELLER_KW.test(k) && c.length > 0 && c.length === n.length && (c.join(' ') === n.join(' ') || matchingPageKeywords(S, h).includes(k)); }); };
    const exactHead = heads.some(isHeadKw);
    // A blog post / article ("The Publisher's Guide to Guest Post Marketplaces", "/blog/why-guest-posts-fail")
    // is never the site's guest-post page, whatever it says about guest posting - unless it is titled
    // "Write for Us" / "Guest Post Guidelines" itself (some sites publish that page as a post)
    // (Joomla marks every page "Article" in its structured data, so a page titled with a keyword itself stays)
    if (!namesItself && !exactHead && isArticlePage(doc, S, pageUrl)) return [];
    // "Write for us", "Guest post guidelines", "Contribute": the page names itself - "Guest Posting Services",
    // "Guest Post Packages" (a seller's page) only with an invitation in its text
    if (headKw.length && (namesItself || exactHead || intent || !english))
      return headKw.map(keyword => ({ keyword, sourceUrl: pageUrl, matchedIn: 'page title' }));
    if (!intent) return [];
    const kw = [...new Set([...heads.flatMap(h => matchingPageKeywords(S, h)), ...matchingPageKeywords(S, mainText, true)])];
    return kw.map(keyword => ({ keyword, sourceUrl: pageUrl, matchedIn: 'page content' }));
  }

  // matched [class*="sidebar"] / [class*="menu"] only through a layout setting ("right-sidebar") - keep it,
  // it wraps the page's content
  const isLayoutOnly = el => {
    const cls = el.getAttribute('class') || '';
    if (layoutFree(cls) === cls) return false;
    const rest = layoutFree(cls) + ' ' + (el.getAttribute('id') || '');
    return !/sidebar|menu|footer|breadcrumb|widget|related|share/i.test(rest) && !/^(?:nav|footer|aside)$/.test(el.localName) && !/^(?:navigation|contentinfo|complementary)$/.test(el.getAttribute('role') || '');
  };
  function keywordPageText(doc) {
    const main = doc.querySelector('main,[role="main"]') ||
      doc.querySelector('article,[itemprop="articleBody"],.entry-content,.post-content,.page-content,#content,#primary');
    const root = (main || doc.body).cloneNode(true);
    root.querySelectorAll('nav,footer,aside,[role="navigation"],[role="contentinfo"],[role="complementary"],[class*="menu"],[id*="menu"],[class*="sidebar"],[id*="sidebar"],[class*="breadcrumb"],[id*="breadcrumb"],[class*="widget"],[id*="widget"],[class*="related"],[id*="related"],[class*="share"],[id*="share"]')
      .forEach(el => { if (!isLayoutOnly(el)) el.remove(); });
    if (!main) root.querySelectorAll('header').forEach(el => el.remove());
    // a menu built from plain <div>s: a "Write for us" link on every page is not the page's own invitation.
    // Links standing alone (menu items, link lists) go; a link inside a sentence ("read our <a>guidelines</a>") stays.
    const len = el => (el.textContent || '').replace(/\s+/g, '').length;
    root.querySelectorAll('a').forEach(a => {
      const p = a.parentElement;
      if (!p) return;
      const own = len(p) - [...p.querySelectorAll('a')].reduce((n, x) => n + len(x), 0);
      if (own < 15) a.remove();
    });
    return texts(root).spaced;
  }

  const ldWalk = (o, fn, depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 14) return;
    if (Array.isArray(o)) { for (const x of o) ldWalk(x, fn, depth + 1); return; }
    for (const k in o) { fn(k, o[k], o); if (o[k] && typeof o[k] === 'object') ldWalk(o[k], fn, depth + 1); }
  };
  function ldMain(o, S) {
    ldWalk(o, (k, v, obj) => {
      if (k === 'telephone') [].concat(v).forEach(t => typeof t === 'string' && addPhone(S, t, 3));
      else if (k === 'email') [].concat(v).forEach(t => typeof t === 'string' && addStructuredEmail(S, t));
      else if (k === 'sameAs') [].concat(v).forEach(u => typeof u === 'string' && addSoc(S, u, 10));
      else if (k === 'streetAddress' && typeof v === 'string') {
        addrAdd(S, [v, obj.addressLocality, obj.addressRegion, obj.postalCode, (obj.addressCountry && obj.addressCountry.name) || obj.addressCountry]
          .filter(x => x && typeof x === 'string').join(', '));
      } else if (k === 'address' && typeof v === 'string' && v.length > 10 && v.length < 220) addrAdd(S, v.trim());
    });
  }

  const REVEAL_ATTR = '[data-phone],[data-tel],[data-telephone],[data-mobile],[data-number],[data-whatsapp],[data-wa],[data-email],[data-mail],[data-contact],[data-wa-number],[data-whatsapp-number]';
  const PHONE_CTX = '[class*=phone],[class*=Phone],[id*=phone],[class*=contact-number],[class*=contact-no],[aria-label*=hone],[title*=hone]';
  // Pages that never hold contact details (or are endless): feeds, logins, carts, archives, search, pagination
  const JUNK_PATH = /(?:^|\/)(?:feed|rss|atom|wp-login|wp-admin|login|log-in|signin|sign-in|register|signup|cart|basket|checkout|my-?account|account|search|tag|tags|category|categories|author|page|wp-json|xmlrpc|cdn-cgi|amp)(?:\/|$|\.)|[?&](?:replytocom|share|add-to-cart|s|q|page|p|lang|orderby|filter)=|\.(?:xml|json|rss|txt|ics)$/i;
  const PLAIN_STOP = /^(us|me|you|them|it|him|her|look|find|visit|here|there|online|available|located|based|stay|meet|arrive|start|open|is|are|be|or|and)$/; // "find us at acme dot com"

  // Chrome checks the extension's CSP against every inline handler (onclick=, onerror=...) even inside an inert
  // DOMParser document, and logs a "violates the following Content Security Policy" error for each one (nothing
  // runs). Renaming the attributes before parsing keeps the Errors page clean; emails in them are still read from
  // the raw HTML.
  const noInlineHandlers = html => html.replace(/<[a-z][^>]*>/gi, tag => tag.replace(/(\s)on([a-z]+\s*=)/gi, '$1data-cdf-on$2'));

  function extract(html, pageUrl, S, isContact, inheritedKeywordEvidence = []) {
    S.onContact = !!isContact;
    S.curUrl = pageUrl;
    S.emailSource = 'HTML source';
    const doc = new DOMParser().parseFromString(noInlineHandlers(html), 'text/html');
    const raw = (html.length > RAW_MAX ? html.slice(0, RAW_MAX) : html).replace(/\\\//g, '/').replace(/\\u0040/gi, '@').replace(/\\u002f/gi, '/');
    const root = doc.documentElement, links = [];
    const visibleText = texts(doc.body);
    // keyword emails come only from a real guest-post page, and only from its own content (not its footer)
    S.currentKeywordEvidence = guestPageEvidence(S, doc, pageUrl, ((root && root.getAttribute && root.getAttribute('lang')) || '').toLowerCase());
    const located = locateEmails(doc);
    S.pageMain = located.main; S.pageBodyLen = located.bodyLen; S.pageHasBoiler = located.hasBoiler;
    S.keywordPageEvidence.set(ukey(pageUrl), inheritedKeywordEvidence);
    const domEmailContexts = emailContexts(doc.body);
    S.emailContexts = new Map(domEmailContexts);
    emailsIn(visibleText.spaced, (rawEmail, start, end) => {
      const email = cleanEmail(rawEmail);
      if (!email) return;
      const nearbyContext = emailTextContext(visibleText.spaced, start, end);
      const domContext = S.emailContexts.get(email) || '';
      S.emailContexts.set(email, [domContext, nearbyContext].filter(Boolean).join(' '));
    });
    const tightEmails = new Set(), spacedEmails = new Set();
    emailsIn(visibleText.tight, x => { const e = cleanEmail(x); if (e) tightEmails.add(e); });
    emailsIn(visibleText.spaced, x => { const e = cleanEmail(x); if (e) spacedEmails.add(e); });
    const textEmails = new Set([...tightEmails, ...spacedEmails]);
    const roleEmails = new Set(), markupFragments = new Set();
    for (const full of textEmails) {
      const at = full.indexOf('@'), fullLocal = full.slice(0, at), domain = full.slice(at + 1);
      if (!ROLE.test(fullLocal)) continue;
      roleEmails.add(full);
      for (const local of [fullLocal.slice(1), fullLocal.slice(0, -1)]) {
        if (local && !ROLE.test(local)) markupFragments.add(local + '@' + domain);
      }
    }
    const isMarkupFragment = e => {
      const at = e.indexOf('@'), local = e.slice(0, at), domain = e.slice(at + 1);
      if (tightEmails.has(e) && spacedEmails.has(e)) return false;
      if (ROLE.test(local)) return false;
      return markupFragments.has(e) ||
        roleEmails.has(local.slice(1) + '@' + domain) ||
        roleEmails.has(local.slice(0, -1) + '@' + domain);
    };
    const info = { links, textLen: 0, anchors: 0, spa: false, lang: '', shopify: false };
    info.lang = ((root && root.getAttribute && root.getAttribute('lang')) || '').toLowerCase();
    info.shopify = /cdn\.shopify\.com|Shopify\.theme/.test(raw.slice(0, 300000));
    info.spa = /<div id=["'](?:root|app|__next|__nuxt|___gatsby)["'][^>]*>\s*<\/div>/i.test(raw);
    const anchors = [...doc.querySelectorAll('a[href]')];
    info.anchors = anchors.length;
    // An email link the page fills in only when it runs ("Contacter par email" with no href, class
    // "dynamic-mail-to" - www.lagrangebalneo.be): the address is not in the HTML at all, only a real browser
    // sees it. Remember the page so Smart / Deep open it in a tab (renderPlanBase).
    for (const a of doc.querySelectorAll('a:not([href]),a[href=""],a[href="#"],a[href^="javascript"],[data-mail],[data-email],[class*="mail-to"],[class*="mailto"]')) {
      const h = (a.getAttribute('href') || '').trim();
      if (/^mailto:/i.test(h) || (h && !/^(?:#|javascript:)/i.test(h))) continue;
      const sig = [a.getAttribute('class'), a.getAttribute('id'), a.getAttribute('title'), a.getAttribute('aria-label'),
        a.hasAttribute('data-mail') || a.hasAttribute('data-email') ? 'email' : '', (a.textContent || '').slice(0, 80)].join(' ');
      if (!/e-?mail|mail-?to|courriel|correo|posta elettronica|epost|メール|mail us|écrivez|schreiben sie/i.test(sig)) continue;
      if (/share|partag|teilen|newsletter|subscri|abonn|login|password|forgot|friend/i.test(sig)) continue;
      if (/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(a.textContent || '')) continue; // the address is written right there
      (S.dynMail || (S.dynMail = new Set())).add(pageUrl);
      break;
    }
    // signs that a script writes contact details into this page after it loads (the browser may see more)
    info.jsMail = /<noscript[^>]*>[^<]{0,300}(?:e-?mail|javascript)/i.test(raw) ||
      /(?:document\.write|innerHTML|insertAdjacentHTML|\.href\s*=|setAttribute\(\s*["']href)[^;\n]{0,160}(?:mailto|e-?mail)/i.test(raw) ||
      /\b(?:data-(?:e-?mail|mail|enc-?email|cfemail)|class=["'][^"']*(?:e-?mail-?(?:protect|obfusc|hide|link)|eeb-|spam-?protect))/i.test(raw);
    S.mailtoEmails = new Set(anchors.filter(a => /^mailto:/i.test((a.getAttribute('href') || '').trim()))
      .flatMap(a => safeDec(a.getAttribute('href').trim().slice(7)).split('?')[0].split(',').map(cleanEmail).filter(Boolean)));
    const rememberEmailContext = (rawEmail, el) => {
      const email = cleanEmail(rawEmail), context = emailElementContext(el);
      if (!email || !context) return;
      const previous = S.emailContexts.get(email) || '';
      S.emailContexts.set(email, [previous, context].filter(Boolean).join(' '));
    };
    doc.querySelectorAll('[data-cfemail]').forEach(el => {
      const encoded = el.getAttribute('data-cfemail') || '';
      rememberEmailContext(cf(encoded), el);
    });
    anchors.forEach(a => {
      const match = /email-protection#([0-9a-f]{6,})/i.exec(a.getAttribute('href') || '');
      if (match) rememberEmailContext(cf(match[1]), a);
    });

    const pushLink = (h, s0, linkText) => {
      try {
        const u = new URL(h, pageUrl);
        // The homepage's own "Contact us" link goes to another site (www.businesstoday.in -> the publisher's
        // www.indiatodaygroup.com/contact.php#businesstoday): remember it, read after the site's own pages
        if (s0 >= 9 && !S.extContactCand && S.homeKey && ukey(pageUrl) === S.homeKey && /^https?:$/.test(u.protocol) &&
            regDomain(u.hostname.toLowerCase()) !== S.reg && score(u.pathname) >= 9 && !SOC_HINT.test(u.href) &&
            !VENDOR_DOM.test(u.hostname.toLowerCase().replace(/^www\./, ''))) S.extContactCand = u.href;
        u.hash = '';
        if (!/^https?:$/.test(u.protocol) || /\.(pdf|jpe?g|png|gif|webp|zip|svg|css|js|mp4|mp3|docx?|xlsx?)$/i.test(u.pathname)) return;
        const host = u.hostname.toLowerCase().replace(/^www\./, '');
        const urlMatches = matchingPageUrlKeywords(S, u.href);
        const textMatches = matchingPageKeywords(S, linkText || '').filter(k => keywordPageUrlOk(S, u.href, k));
        const keywordEvidence = [
          ...urlMatches.map(keyword => ({ keyword, sourceUrl: u.href, matchedIn: 'page URL' })),
          ...textMatches.map(keyword => ({ keyword, sourceUrl: pageUrl, matchedIn: 'link text' }))
        ];
        const keywordMatch = keywordEvidence.length > 0;
        const base = Math.max(score(u.pathname), s0 || 0);
        let s = Math.max(base, keywordMatch ? 12 : 0);
        if (s < 3) {
          // A plain page of this site (no contact word in its URL or link text). It is still read - lowest priority,
          // shallow pages first - while no email is known, because small sites often keep the address on a page
          // named in another language ("bidra.html") or something generic.
          if (host !== S.site || JUNK_PATH.test(u.pathname + u.search) || u.search.length > 60) return;
          const depth = u.pathname.split('/').filter(Boolean).length;
          s = Math.max(0.5, 2.5 - depth * 0.4);
        }
        if (host === S.site || (s >= 9 && regDomain(host) === S.reg)) {
          links.push({ url: u.href, score: s, base, textScore: s0 || 0, keywordMatch, keywordEvidence });
        }
      } catch (e) {}
    };

    // -- Country hints first, so phones on this very page parse with the right country
    langHint(S, info.lang);
    const lds = [];
    doc.querySelectorAll('script[type="application/ld+json"]').forEach(s => {
      const t = s.textContent || '';
      try { lds.push(JSON.parse(t)); } catch (e) { lds.push(t); }
    });
    lds.forEach(o => typeof o === 'object' && ldWalk(o, (k, v) => {
      if (k === 'addressCountry') { const c = countryCode(typeof v === 'string' ? v : v && v.name); if (c) bump(S.hint.ld, c); }
    }));
    doc.querySelectorAll('meta[property$="country_name"],meta[name$="country_name"],meta[name="geo.country"]').forEach(m => { const c = countryCode(m.getAttribute('content')); if (c) bump(S.hint.ld, c); });
    if (L) for (const a of anchors) {
      const h = (a.getAttribute('href') || '').trim();
      if (!/^(tel|callto):\s*(\+|00)/i.test(h)) continue;
      try { const p = L.parsePhoneNumberFromString(safeDec(h.replace(/^[a-z]+:\s*/i, '')).replace(/^00/, '+')); if (p && p.isValid() && p.country) bump(S.hint.cc, p.country); } catch (e) {}
    }

    // -- 1) Obfuscated emails: Cloudflare (attr + href), data-user/domain, reversed text, base64, JS concatenation
    S.emailSource = 'Obfuscated HTML data';
    doc.querySelectorAll('[data-cfemail]').forEach(e => addEmail(S, cf(e.getAttribute('data-cfemail') || ''), 3, emailElementContext(e)));
    for (const m of raw.matchAll(/email-protection#([0-9a-f]{6,})/gi)) addEmail(S, cf(m[1]), 3);
    doc.querySelectorAll('[data-user][data-domain],[data-name][data-domain]').forEach(e =>
      addEmail(S, (e.getAttribute('data-user') || e.getAttribute('data-name')) + '@' + e.getAttribute('data-domain'), 3));
    doc.querySelectorAll('[style*="bidi-override"],[style*="rtl"]').forEach(e => {
      const r = [...(e.textContent || '')].reverse().join('');
      emailsIn(r, x => addEmail(S, x, 2, emailElementContext(e)));
    });
    // ROT13 in a data attribute (WordPress email-encoder plugins: data-enc-email="vasb[at]fvgr.pbz"); the
    // address is put in at runtime
    let nEl = 0;
    for (const el of doc.querySelectorAll('body *')) {
      if (++nEl > 30000) break;
      for (const at of el.attributes || []) {
        if (!/^data-/i.test(at.name) || at.value.length > 300 || !/@|＠|[\[\(]\s*at\s*[\]\)]/i.test(at.value)) continue;
        rot13Emails(fixAt(at.value), e => {
          if (!boilerOf(el, S.pageBodyLen || 1)) S.pageMain.add(e);
          addEmail(S, e, 3, emailElementContext(el));
        });
      }
    }
    for (const m of raw.matchAll(/atob\(\s*["']([A-Za-z0-9+\/=]{12,})["']\s*\)/g)) {
      try { emailsIn(atob(m[1]), x => addEmail(S, x, 1)); } catch (x) {}
    }
    for (const m of raw.matchAll(/["']([\w.+-]+)["']\s*\+\s*["']@["']\s*\+\s*["']([\w.-]+\.[a-z]{2,})["']/gi)) addEmail(S, m[1] + '@' + m[2], 1);
    // ...and every other way a script builds one: variables (var parain = "info"; var marin = "site.com";
    // document.write(parain + '@' + marin) - www.medchem.be), arrays joined with '@', char codes, reversed
    // strings, \x40 escapes (see jsStrings). Inline scripts, javascript: links and on* handlers are read.
    // When the same code writes a mailto: link, visitors see a normal email link.
    const ROT_HINT = /rot_?13|charCodeAt\s*\([^)]*\)\s*[+-]\s*13\b|[+-]\s*13\s*\)\s*%\s*26|\?\s*c\s*:\s*c\s*-\s*26/i;
    const JS_HINT = /@|\\x40|\\u0040|\\u\{40\}|&#0*64;|&#x40;|&commat;|%40|fromCharCode|reverse\s*\(|unescape\s*\(|decodeURI(?:Component)?\s*\(|atob\s*\(/i;
    const jsSources = [];
    doc.querySelectorAll('script:not([src])').forEach(sc => {
      const type = (sc.getAttribute('type') || '').toLowerCase();
      if (type && !/javascript|module|ecmascript|text\/babel/.test(type)) return; // JSON, templates
      jsSources.push([sc.textContent || '', sc]);
    });
    anchors.forEach(a => { const h = a.getAttribute('href') || ''; if (/^\s*javascript:/i.test(h)) jsSources.push([h, a]); });
    doc.querySelectorAll('[data-cdf-onclick],[data-cdf-onmouseover],[data-cdf-onload],[data-cdf-onfocus]').forEach(el =>
      ['onclick', 'onmouseover', 'onload', 'onfocus'].forEach(h => { const v = el.getAttribute('data-cdf-' + h); if (v) jsSources.push([v, el]); }));
    for (const [code, el] of jsSources) {
      if (!JS_HINT.test(code.slice(0, 120000)) && !ROT_HINT.test(code.slice(0, 120000))) continue;
      const small = code.length < 3000 && /mailto/i.test(code);
      let ctx = null;
      // code in the page's content (not in <head>, not in the footer / header / menu) writes a content email
      const inContent = !!el.closest('body') && !boilerOf(el, S.pageBodyLen || 1);
      for (const s of jsStrings(code)) emailsIn(s, (x, a) => {
        const e = cleanEmail(x);
        if (e && inContent) S.pageMain.add(e);
        addEmail(S, x, small || /mailto:\s*$/i.test(s.slice(Math.max(0, a - 12), a)) ? 3 : 1, ctx == null ? (ctx = emailElementContext(el)) : ctx);
      });
      // a script that decodes ROT13 ('vasb@fvgr.pbz'.replace(/[a-z]/gi, c => ... charCodeAt(0) + 13 ...))
      if (ROT_HINT.test(code)) for (const t of jsTokens(code)) {
        if (t.k !== 's' || t.v.length > 300 || !/@|[\[\(]\s*at\s*[\]\)]/i.test(t.v)) continue;
        rot13Emails(fixAt(t.v), e => {
          if (inContent) S.pageMain.add(e);
          addEmail(S, e, /mailto/i.test(code) ? 3 : 2, ctx == null ? (ctx = emailElementContext(el)) : ctx);
        });
      }
    }

    // Pages a framework builds in the browser (Next.js __NEXT_DATA__ / self.__next_f.push, Nuxt...) ship their
    // content as HTML inside JSON: www.businesstoday.in/advertise-with-us lists its sales team as
    // <a href="mailto:..."> only there. An email link in that HTML is what a visitor sees on the page; bare
    // addresses in the data are not read.
    doc.querySelectorAll('script:not([src])').forEach(sc => {
      const type = (sc.getAttribute('type') || '').toLowerCase();
      let code = sc.textContent || '';
      if (code.length > RAW_MAX || !/mailto:/i.test(code)) return;
      if (/^\s*self\.__next_f\.push\(\s*\[/.test(code)) code = code.slice(code.indexOf('['), code.lastIndexOf(']') + 1);
      else if (type !== 'application/json') return;
      let data;
      try { data = JSON.parse(code); } catch (e) { return; }
      const htmls = [], stack = [data];
      let steps = 0;
      while (stack.length && steps++ < 200000 && htmls.length < 50) {
        const v = stack.pop();
        if (typeof v === 'string') { if (v.length < 500000 && /<a\s[^>]*href=["']?mailto:/i.test(v)) htmls.push(v); }
        else if (v && typeof v === 'object') for (const k in v) stack.push(v[k]);
      }
      S.emailSource = 'mailto link';
      for (const h of htmls) {
        const frag = new DOMParser().parseFromString('<body>' + noInlineHandlers(h) + '</body>', 'text/html');
        frag.querySelectorAll('a[href]').forEach(a => {
          const href = (a.getAttribute('href') || '').trim();
          if (!/^mailto:/i.test(href)) return;
          safeDec(href.slice(7)).split('?')[0].split(',').forEach(e => { const c = cleanEmail(e); if (c) S.mailtoEmails.add(c); addEmail(S, e, 3, emailElementContext(a), true); });
        });
      }
    });

    // -- 2) Structured data: JSON-LD, microdata, meta tags, rel=me
    S.emailSource = 'Structured metadata';
    lds.forEach(o => {
      if (typeof o === 'object') return ldMain(o, S);
      for (const m of o.matchAll(/"telephone"\s*:\s*"([^"]+)"/g)) addPhone(S, m[1], 3);
      for (const m of o.matchAll(/"email"\s*:\s*"([^"]+)"/g)) addStructuredEmail(S, m[1]);
      for (const m of o.matchAll(/https?:[^"'\s\\]+/g)) addSoc(S, m[0], 10);
    });
    doc.querySelectorAll('[itemprop=telephone]').forEach(e => addPhone(S, e.getAttribute('content') || e.textContent, 3));
    doc.querySelectorAll('[itemprop=email]').forEach(e => addStructuredEmail(S, e.getAttribute('content') || e.textContent));
    doc.querySelectorAll('meta[property],meta[name]').forEach(m => {
      const k = (m.getAttribute('property') || m.getAttribute('name') || '').toLowerCase(), v = m.getAttribute('content') || '';
      if (/email/.test(k)) addStructuredEmail(S, v);
      else if (/phone|telephone/.test(k)) addPhone(S, v, 3);
      else if (/street[-_]?address/.test(k)) addrAdd(S, v);
      else if (/^twitter:(site|creator)$/.test(k) && /^@\w+$/.test(v)) addSoc(S, 'https://twitter.com/' + v.slice(1), 7);
      else if (/article:publisher|og:see_also/.test(k)) addSoc(S, v, 7);
    });
    doc.querySelectorAll('link[rel~=me],link[rel=author],a[rel~=me]').forEach(l => addSoc(S, l.getAttribute('href') || '', 8));

    // -- 3) Contact data attributes
    S.emailSource = 'HTML data attributes';
    doc.querySelectorAll(REVEAL_ATTR).forEach(e => {
      for (const a of e.attributes) {
        const n = a.name.replace(/^data-/, ''), v = a.value;
        if (/^(whatsapp|wa|wa-number|whatsapp-number)$/.test(n)) addWa(S, v);
        else if (/^(email|mail)$/.test(n) || /@/.test(v)) addEmail(S, v, 3);
        else if (/^(phone|tel|telephone|mobile|number|contact)$/.test(n) && /^[+\d][\d\s().-]{6,}$/.test(v.trim())) addPhone(S, v, 3);
      }
    });

    // -- 4) Raw HTML + inline JS configs
    S.emailSource = 'Raw HTML response (markup, comments, or scripts)';
    for (const m of raw.matchAll(/(?:wa\.me\/|whatsapp\.com\/send\/?\?(?:[^"'\s]*?&(?:amp;)?)?phone=|whatsapp:\/\/send\?phone=)\+?(\d{8,15})/gi)) addWa(S, m[1]);
    for (const m of raw.matchAll(/["'](?:whatsapp|whatsappNumber|whatsapp_number|wa_number|waNumber)["']\s*[:=]\s*["']\+?([\d\s().-]{8,20})["']/gi)) addWa(S, m[1]);
    // A site's own number in a script config appears once or twice. Many different ones are records - the agents
    // of 20 property listings in www.properstar.in's page data ("phone":"00493025581803") - not the site's phone.
    const cfgPhones = [...raw.matchAll(/["'](?:phone|phoneNumber|phone_number|telephone|tel|mobile|contactNumber|contact_number|support_phone|customerServicePhone)["']\s*[:=]\s*["'](\+?\d[\d\s().-]{6,20})["']/gi)].map(m => m[1]);
    if (new Set(cfgPhones.map(v => v.replace(/\D/g, '').slice(-9))).size <= 2) cfgPhones.forEach(v => addPhone(S, v, 3));
    for (const m of raw.matchAll(/https?:\/\/(?:[a-z]{2}(?:-[a-z]{2})?\.|www\.|m\.|web\.)?(?:facebook|instagram|linkedin|twitter|x|youtube|tiktok|pinterest|threads|t)\.[a-z.]+\/[^"'\s<>\\)]+/gi)) addSoc(S, m[0], 1);
    // -- 5) Links
    for (const a of anchors) {
      const h = (a.getAttribute('href') || '').trim(), l = h.toLowerCase();
      if (l.startsWith('mailto:')) {
        S.emailSource = 'mailto link';
        safeDec(h.slice(7)).split('?')[0].split(',').forEach(e => addEmail(S, e, 3, emailElementContext(a), true));
      }
      else if (l.startsWith('tel:') || l.startsWith('callto:')) addPhone(S, h.replace(/^[a-z]+:/i, ''), 3);
      else if (/chat\.whatsapp\.com/i.test(h)) addWaGroup(S, h);
      else if (/^https?:\/\/(?:www\.)?wa\.me\/message\//i.test(h)) { noteSrc(S, 'wa|m:' + h); S.wa.set('m:' + h, h.replace(/[?#].*$/, '')); }
      else if (!/^(javascript|sms|#|data:)/i.test(l)) {
        if (SOC_HINT.test(h)) addSoc(S, h, a.closest(CHROME_SEL) ? 6 : 4);
        const t = (a.textContent || '').slice(0, 80);
        const linkText = [t, a.getAttribute('title') || '', a.getAttribute('aria-label') || ''].join(' ');
        pushLink(h, Math.max(score(t), score(a.getAttribute('title') || ''), score(a.getAttribute('aria-label') || '')), linkText);
      }
    }
    doc.querySelectorAll('iframe[src],frame[src]').forEach(f => pushLink(f.getAttribute('src'), 0));
    doc.querySelectorAll('address,[itemprop=address]').forEach(e => {
      const t = (e.textContent || '').replace(/\s+/g, ' ').trim();
      if (t.length > 10 && t.length < 220) addrAdd(S, t);
    });

    // -- 6) Numbers next to a phone icon / inside a .phone block count as labelled
    doc.querySelectorAll(PHONE_CTX).forEach(el => {
      const target = !el.children.length && !(el.textContent || '').trim() && el.parentElement ? el.parentElement : el;
      const t = (target.textContent || '').slice(0, 200);
      for (const m of t.matchAll(PH_CAND)) addPhone(S, m[0], 2);
    });

    // -- 6b) Contact form on this page (read-only: records where a form was seen)
    try { noteForms(S, pageUrl, formsIn(doc, raw, pageUrl, !!isContact, S.site)); } catch (e) {}

    // -- 7) Visible text
    S.emailSource = 'DOM text (may be hidden)';
    const { tight, spaced } = visibleText;
    info.textLen = spaced.replace(/\s+/g, ' ').trim().length;
    const seenSpaced = [];
    emailsIn(spaced, (x, start, end) => {
      const e = cleanEmail(x);
      if (!e || isMarkupFragment(e)) return;
      const added = addEmail(S, x, 2, S.emailContexts.get(e) || emailTextContext(spaced, start, end));
      if (added) seenSpaced.push(added);
    });
    emailsIn(tight, x => {
      const e = cleanEmail(x);
      if (!e || seenSpaced.includes(e)) return;
      const [lp, dp] = e.split('@');
      // "Salessales@acme.com" (label glued on) when "sales@acme.com" was already seen with spacing
      if (seenSpaced.some(s => { const [sl, sd] = s.split('@'); return sd === dp && sl !== lp && (lp.endsWith(sl) || lp.startsWith(sl)); })) return;
      addEmail(S, x, 2);
    });
    for (const m of spaced.matchAll(/\b([a-z0-9._%+-]{2,40})\s+(?:at|AT)\s+([a-z0-9-]{2,40}(?:\s+(?:dot|DOT)\s+[a-z0-9-]{2,20}){1,3})\b/g)) {
      S.emailSource = 'Obfuscated DOM text';
      if (!PLAIN_STOP.test(m[1])) addEmail(S, m[1] + '@' + m[2].replace(/\s+(?:dot|DOT)\s+/g, '.'), 2);
    }
    for (const m of spaced.matchAll(/whats\s?app\W{0,15}((?:\+|00)?\d[\d (). -]{7,18}\d)/gi)) addWa(S, m[1]);
    phonesInText(S, spaced, 1);
    S.onContact = false;
    return info;
  }

  function noteForms(S, url, list) {
    S.formPages.add(ukey(url));
    list.forEach(f => { if (!S.forms.some(x => x.url === url && x.kind === f.kind && x.name === f.name)) S.forms.push({ url, kind: f.kind, name: f.name, href: f.href || '' }); });
  }

  // Final answer for the row: { formStatus: 'Yes' | 'Likely' | 'No' | 'Unknown' | '', formUrl, formNote }
  //  Yes     = a real form (or a link / frame of a form service) was seen; formUrl opens it
  //  Likely  = a form script was found but the form itself is built by JavaScript, so its fields were not seen
  //  No      = the dedicated contact page was read completely and holds no form
  //  Unknown = something stopped us from being sure (no contact page found, bot check, JavaScript-only page ...)
  function formResult(S) {
    const out = { formStatus: '', formUrl: '', formNote: '' };
    if (!S.host) return out;
    const path = u => { try { return new URL(u).pathname; } catch (e) { return ''; } };
    const cuKey = S.contact ? ukey(S.contact.url) : null;
    const where = u => (cuKey && ukey(u) === cuKey ? 'contact page' : score(path(u)) >= 9 ? 'contact page' : path(u) === '/' || path(u) === '' ? 'homepage' : path(u));
    const rank = f => (cuKey && ukey(f.url) === cuKey ? 30 : score(path(f.url)) >= 9 ? 30 : (path(f.url) === '/' || path(f.url) === '') ? 20 : score(path(f.url)) >= 5 ? 10 : 0) +
      ({ native: 4, embed: 3, link: 3, widget: 1, frame: 0 }[f.kind] || 0);
    const best = kinds => S.forms.filter(f => kinds.includes(f.kind)).sort((a, b) => rank(b) - rank(a))[0];
    const yes = best(['native', 'embed', 'link']);
    if (yes) {
      out.formStatus = 'Yes';
      out.formUrl = yes.kind === 'link' && yes.href ? yes.href : yes.url;
      out.formNote = yes.name + ' · ' + (yes.kind === 'link' ? 'linked from ' : 'on ') + where(yes.url);
      return out;
    }
    const wid = best(['widget']);
    if (wid) {
      out.formStatus = 'Likely'; out.formUrl = wid.url;
      out.formNote = wid.name + ' · on ' + where(wid.url) + ' (built by JavaScript, fields not visible)';
      return out;
    }
    const dedicated = S.contact && S.contact.score >= 9;
    const frame = best(['frame']);
    const missedContact = S.missed.some(u => score(path(u)) >= 9);
    const unknown = note => { out.formStatus = 'Unknown'; out.formNote = note; if (dedicated) out.formUrl = S.contact.url; return out; };
    if (frame && dedicated && ukey(frame.url) === cuKey) return unknown('Contact page embeds an outside frame (' + frame.name + ') that may hold the form - open the page to check');
    if (dedicated) {
      if (S.contact.jsOnly) return unknown('Contact page is built by JavaScript - use Smart / Deep mode or open the page to check');
      if (missedContact || S.renderBlocked) return unknown('Another contact page was blocked or too slow - check by hand');
      out.formStatus = 'No'; out.formUrl = ''; out.formNote = 'Contact page read completely - no form on it';
      return out;
    }
    if (S.shell && !S.rendered) return unknown('Site is built by JavaScript - use Smart / Deep mode to check');
    if (missedContact || S.renderBlocked || S.blocked) return unknown('Contact pages were blocked or too slow - check by hand');
    return unknown('No dedicated contact page found (' + (S.pages + S.renderPages) + ' pages checked) - check by hand');
  }

  // ==========================================================================
  // 7) CRAWLER
  // ==========================================================================
  // Where a dead / sold domain gets sent: never scan these as the site
  const PARKED_HOST = /(?:^|\.)(?:sedo|sedoparking|dan|afternic|hugedomains|buydomains|godaddy|namecheap|bodis|parkingcrew|above|uniregistry|domainmarket|undeveloped|epik|porkbun|squadhelp|atom|brandbucket|domainnamesales|sav|dynadot|namebright|parklogic|domainlore|smartname|perfectdomain|onlydomains|domain|domains|facebook|instagram|linkedin|twitter|x|youtube|tiktok|pinterest|google|blogspot|wordpress|medium|substack|linktr|bit|wix|squarespace|shopify|carrd|about|t)\.(?:com|net|org|io|ee|ly|me|co|site|ai|to|tv)$/i;
  const PARKED_BODY = /this domain (?:is|may be) for sale|buy this domain|domain is parked|parked free|domain parking|make an offer on this domain/i;
  const REDIR = /<meta[^>]+http-equiv=["']refresh["'][^>]+url=['"]?([^"'>\s]+)|(?:window\.|top\.)?location(?:\.href|\.replace\()?\s*=?\s*\(?["']([^"']+)["']/i;
  const SOFT404 = /<title[^>]*>[^<]{0,80}(\b404\b|page not found|not found|nicht gefunden|no encontrad|introuvable|non trovata|niet gevonden|não encontrad)/i;
  const LOC_RE = /<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)/g;
  const GUESS_BASE = ['/contact', '/contact-us', '/contactus', '/about', '/about-us'];
  const GUESS_LANG = {
    de: ['/kontakt', '/impressum'], at: ['/kontakt', '/impressum'], ch: ['/kontakt', '/impressum'], pl: ['/kontakt'], cz: ['/kontakt'],
    se: ['/kontakt'], no: ['/kontakt'], dk: ['/kontakt'], fi: ['/yhteystiedot'], fr: ['/nous-contacter', '/contact'], es: ['/contacto'],
    mx: ['/contacto'], ar: ['/contacto'], it: ['/contatti'], pt: ['/contactos', '/contato'], br: ['/contato', '/fale-conosco'],
    vn: ['/lien-he'], vi: ['/lien-he'], tr: ['/iletisim'], id: ['/kontak', '/hubungi-kami'], hu: ['/kapcsolat'], ja: ['/contact'], jp: ['/contact']
  };

  function normalizeKeywordText(value) {
    return String(value || '').normalize('NFKC').toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ').trim();
  }
  function normalizePageKeywords(values) {
    if (!Array.isArray(values)) return [];
    const seen = new Set(), keywords = [];
    values.forEach(value => {
      if (typeof value !== 'string') return;
      const keyword = normalizeKeywordText(value);
      if (!keyword || keyword.length > 200 || seen.has(keyword)) return;
      seen.add(keyword);
      keywords.push(keyword);
    });
    return keywords.slice(0, 100);
  }
  const KEYWORD_WORD_PLURALS = {
    article: 'articles', author: 'authors', blogger: 'bloggers', contributor: 'contributors',
    guideline: 'guidelines', post: 'posts', submission: 'submissions', writer: 'writers'
  };
  const KEYWORD_WORD_SINGULARS = Object.fromEntries(Object.entries(KEYWORD_WORD_PLURALS).map(([singular, plural]) => [plural, singular]));
  // The default keywords are English; a Norwegian / German / French... site names the same page in its own language.
  // These count for a page's URL, title and link text (not its body text, where they are everyday words).
  const KEYWORD_SYNONYMS = {
    contribute: ['bidra', 'bidrag', 'bidrar', 'contribuer', 'contribuez', 'contribuir', 'contribuire', 'contribua', 'mitmachen', 'mitwirken', 'bijdragen', 'medverka', 'colabora', 'colaborar', 'collabora'],
    'write for us': ['skriv for oss', 'skriv för oss', 'skriv for os', 'skriv til oss', 'schreib für uns', 'schreib fur uns', 'schreiben sie für uns', 'schrijf voor ons', 'écrivez pour nous', 'ecrivez pour nous', 'escribe para nosotros', 'escreva para nós', 'escreva para nos', 'scrivi per noi'],
    'guest post': ['gjesteinnlegg', 'gjesteblogg', 'gästinlägg', 'gæsteindlæg', 'gastbeitrag', 'gastartikel', 'gastblog', 'article invité', 'artículo invitado', 'articolo ospite', 'post convidado'],
    'become a contributor': ['bli bidragsyter', 'bidragsyter', 'devenir contributeur', 'autor werden', 'gastautor werden'],
    'guest author': ['gjesteskribent', 'gastautor', 'gastskribent', 'auteur invité', 'autor invitado'],
    'submit an article': ['send inn artikkel', 'artikel einreichen', 'soumettre un article', 'enviar artículo']
  };
  const keywordSynonyms = keyword => (KEYWORD_SYNONYMS[keyword] || (keyword === 'guest posting' || keyword === 'guest article' ? KEYWORD_SYNONYMS['guest post'] : []))
    .map(normalizeKeywordText).filter(Boolean);
  function matchingPageKeywords(S, text, contentOnly = false) {
    if (!S.pageKeywords.length) return [];
    const normalized = ' ' + normalizeKeywordText(text) + ' ';
    return S.pageKeywords.filter(keyword => {
      if (!contentOnly && keywordSynonyms(keyword).some(word => normalized.includes(' ' + word + ' '))) return true;
      const split = keyword.lastIndexOf(' '), prefix = split < 0 ? '' : keyword.slice(0, split + 1);
      const last = split < 0 ? keyword : keyword.slice(split + 1);
      const alternate = KEYWORD_WORD_PLURALS[last] || KEYWORD_WORD_SINGULARS[last];
      const matched = [last, alternate].filter(Boolean).some(word => normalized.includes(' ' + prefix + word + ' '));
      if (!matched) return false;
      if (contentOnly && keyword === 'contribute') {
        return [...normalized.matchAll(/\bcontribute\b/g)].some(match =>
          /\b(?:guest|write|writer|author|blog|editorial|submission|submit|publish|sponsored|pitch|guideline)\b/
            .test(normalized.slice(Math.max(0, match.index - 80), match.index + 90))
        );
      }
      return true;
    });
  }
  // Can this address be a keyword page at all? Not an archive of other people's posts, and - for the given
  // keyword - not a long article slug that merely mentions it (see matchingPageUrlKeywords)
  function keywordPageUrlOk(S, value, keyword) {
    let path = '';
    try { path = new URL(String(value || '')).pathname; } catch (e) { return true; }
    if (/\/(?:tags?|author|authors)\/|\/page\/\d+\/?$/i.test(path)) return false;
    const slug = (path.split('/').filter(Boolean).pop() || '').replace(/\.\w{2,5}$/, '');
    const words = slug.split(/[-_]+/).filter(Boolean).length;
    return words <= 5 || String(keyword).trim().split(/\s+/).length * 2 >= words;
  }
  function matchingPageUrlKeywords(S, value) {
    let text = String(value || '');
    try {
      const url = new URL(text);
      const path = url.pathname.replace(/^\/web\/guest\/posts?(?=\/|$)/i, ' ');
      // the site's own name never makes every page a keyword page (contribute-magazine.com); a subdomain may
      // (contribute.example.org)
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      const sub = S.reg && host.endsWith('.' + S.reg) ? host.slice(0, -S.reg.length - 1) : host === S.reg ? '' : host;
      text = sub + ' ' + path + ' ' + url.search;
    } catch (e) {}
    // archives (/tag/guest-post/, /author/guest-post/page/3/) and long article slugs that merely mention a
    // keyword ("why-your-guest-post-gets-rejected") are not the site's write-for-us page
    return matchingPageKeywords(S, text).filter(k => keywordPageUrlOk(S, value, k));
  }
  function mergeKeywordEvidence(...lists) {
    const merged = new Map();
    lists.flat().forEach(match => {
      if (!match || !match.keyword || !match.sourceUrl || !match.matchedIn) return;
      merged.set([match.keyword, match.sourceUrl, match.matchedIn].join('\u0000'), match);
    });
    return [...merged.values()];
  }

  function newState(domain, cfg, signal) {
    return {
      domain, cfg, signal, deadline: Date.now() + cfg.budgetMs,
      inputHost: String(domain || '').trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, ''),
      startUrl: '', safeRedirects: false, redirectBlocked: 0, unsafeBlocked: 0, scanErrors: [], scanErrorCount: 0,
      host: '', site: '', reg: '', brand: '', origin: '', homeKey: '',
      emails: new Map(), emailLabels: new Map(), emailEvidence: new Map(), keywordEmails: new Set(), keywordEmailMain: new Set(), keywordEmailEvidence: new Map(), currentKeywordEvidence: [], keywordPageEvidence: new Map(), pageKeywords: [], emailSource: '', phones: new Map(), wa: new Map(), soc: {}, addr: new Set(), srcs: new Map(), curUrl: '',
      hint: { tld: null, lang: new Map(), langOnly: new Map(), ld: new Map(), cc: new Map() },
      seen: new Set(), pool: new Map(), pages: 0, attempts: 0, renderPages: 0, pagesInFlight: 0, keywordInFlight: 0, keywordVisited: 0, movedTo: '', pageScore: new Map(),
      contact: null, onContact: false, blocked: false, shell: false, rendered: false, homeErr: null, discovery: null, foreignRedirects: 0,
      forms: [], formPages: new Set(),   // contact forms seen (url, kind, name) / pages whose HTML was checked for forms
      missed: [], renderBlocked: false, budgetStopReason: '' // contact-like pages a bot check / slowness kept from the crawler; a browser check that never let us in
    };
  }
  function recordScanError(S, phase, error) {
    S.scanErrorCount++;
    if (S.scanErrors.length >= 10) return;
    const message = error && error.message ? error.message : String(error || 'Unknown error');
    S.scanErrors.push((phase + ': ' + message).slice(0, 240));
  }
  function scanErrorDetails(S) {
    const errors = S.scanErrors.slice();
    if (S.scanErrorCount > errors.length) errors.push((S.scanErrorCount - errors.length) + ' additional scan error(s)');
    return errors;
  }
  function setHost(S, url) {
    const u = new URL(url);
    S.host = u.hostname.toLowerCase(); S.site = S.host.replace(/^www\./, ''); S.reg = regDomain(S.site);
    S.brand = S.reg.split('.')[0]; S.origin = u.origin; S.hint.tld = tldCountry(S.site);
  }
  const mainEmail = S => [...S.emails.values()].some(e => e.conf >= 2);
  const mainPhone = S => [...S.phones.values()].some(p => p.conf >= 2) || S.wa.size > 0;

  function take(S, links, kind) {
    for (const l of links) {
      const k = ukey(l.url);
      if (S.seen.has(k)) continue;
      const cur = S.pool.get(k);
      const keywordEvidence = mergeKeywordEvidence(cur && cur.keywordEvidence || [], l.keywordEvidence || []);
      S.pool.set(k, {
        url: l.url, score: Math.max(l.score, cur ? cur.score : 0),
        base: Math.max(l.base != null ? l.base : l.score, cur ? cur.base : 0),
        text: Math.max(l.textScore || 0, cur ? cur.text : 0),
        keywordMatch: !!(l.keywordMatch || cur && cur.keywordMatch),
        keywordEvidence,
        kind: cur && cur.kind === 'link' ? 'link' : kind
      });
    }
    if (S.pool.size > 400) [...S.pool].sort((a, b) => a[1].score - b[1].score).slice(0, S.pool.size - 400).forEach(([k]) => S.pool.delete(k));
  }
  const priority = (S, v) => (v.keywordMatch && (v.base || 0) < 9 ? Math.max(6, v.score - 1.5 * S.keywordVisited) : v.score);
  function pickNext(S) {
    let best = null, bk = null, bp = -1;
    const haveEmail = mainEmail(S);
    for (const [k, v] of S.pool) {
      if (S.seen.has(k) || (v.kind === 'guess' && S.contact) || (v.score < 5 && haveEmail)) { S.pool.delete(k); continue; }
      const p = priority(S, v);
      if (!best || p > bp) { best = v; bk = k; bp = p; }
    }
    if (best) { S.pool.delete(bk); S.seen.add(bk); if (best.keywordMatch) S.keywordVisited++; }
    return best;
  }
  // Valuable pages (contact/about/advertise, score >= 5) are always read; weak ones only while no email is known
  // (see pickNext). This only cuts a Fast/Smart crawl short once everything important is already in hand.
  const enough = S => !S.cfg.exhaustive && S.pages >= 4 && !!S.contact && mainEmail(S) && mainPhone(S) &&
    (!S.pageKeywords.length || S.keywordEmailMain.size > 0 && !S.keywordInFlight &&
      ![...S.pool.values()].some(link => link.keywordMatch));
  const outOfBudget = S => S.signal.aborted || Date.now() > S.deadline || S.pages >= S.cfg.maxPages || S.attempts >= S.cfg.maxAttempts;
  const budgetLimitReason = S => S.signal.aborted ? '' : Date.now() > S.deadline ? 'time limit'
    : S.pages >= S.cfg.maxPages ? 'page limit' : S.attempts >= S.cfg.maxAttempts ? 'request limit' : '';

  async function fetchHome(S) {
    if (S.startUrl) {
      const page = await fetchPage(S.startUrl, S.cfg.homeTimeout, S.signal, { safeRedirects: S.safeRedirects });
      return page.ok || page.blocked ? page : { ok: false, errs: [page] };
    }
    const d = String(S.domain).replace(/^www\./i, '');
    const race = (urls, timeout) => new Promise(resolve => {
      const ctl = new AbortController(), sig = anyOf([ctl.signal, S.signal]);
      let left = urls.length, blocked = null, weak = null;
      const errs = [];
      urls.forEach(u => fetchPage(u, timeout, sig, { safeRedirects: S.safeRedirects }).then(p => {
        if (p.ok && p.status < 400) { resolve(p); ctl.abort(); return; } // first good answer wins, cancel the other
        // a page sent with an error status (a 403 / 500 that still shows the site) is kept only if the other
        // address gives nothing better
        if (p.ok) { weak = weak || p; if (!--left) resolve(weak); return; }
        if (p.blocked) blocked = blocked || p; else errs.push(p);
        if (!--left) resolve(weak || blocked || { ok: false, errs });
      }));
    });
    let home = await race(['https://' + d, 'https://www.' + d], S.cfg.homeTimeout);
    const allTimeout = r => !r.ok && !r.blocked && r.errs.length && r.errs.every(e => e.err === 'timeout');
    if (!home.ok && !home.blocked && !S.signal.aborted && (home.errs.some(e => e.status >= 500) || allTimeout(home))) {
      // one more go for slow or flaky servers (heavy homepages often need >10s)
      if (!allTimeout(home)) await sleep(1200);
      home = await race(['https://' + d, 'https://www.' + d], Math.round(S.cfg.homeTimeout * 1.5));
    }
    // http:// only if https failed fast (SSL/DNS/refused) - a host that hangs on 443 rarely answers on 80
    if (!home.ok && !home.blocked && !S.signal.aborted && !home.errs.every(e => e.err === 'timeout')) {
      const h2 = await race(['http://' + d, 'http://www.' + d], Math.min(8000, S.cfg.homeTimeout));
      if (h2.ok || h2.blocked) home = h2;
    }
    return home;
  }

  async function discover(S) {
    const T = 5000, big = 3 * 1024 * 1024;
    const get = (u, anyType) => fetchPage(u, T, S.signal, { accept: '*/*', anyType, maxBytes: big, safeRedirects: S.safeRedirects }).then(r => {
      if (r.err === 'redirect') S.redirectBlocked++;
      if (r.err === 'unsafe-url') S.unsafeBlocked++;
      return r.ok ? r.html : '';
    });
    // a sitemap / WordPress page whose address (or title) has one of the user's keywords is a keyword page,
    // with the same priority as a keyword link on the site
    const takeFound = (url, sc, title) => {
      const kw = [...new Set([...matchingPageUrlKeywords(S, url), ...(title ? matchingPageKeywords(S, title) : [])])];
      // /write-for-us/ before /blog/2023/05/how-to-write-a-guest-post/ (a blog about guest posting lists hundreds)
      let depth = 1;
      try { depth = new URL(url).pathname.split('/').filter(Boolean).length; } catch (e) {}
      // a deep article whose slug starts with a contact word is not a contact page
      // (/article/cats/pet-health/contact-dermatitis-in-cats - petplace.com sitemap)
      let slugWords = 0;
      try { slugWords = (new URL(url).pathname.split('/').filter(Boolean).pop() || '').split(/[-_]+/).filter(Boolean).length; } catch (e) {}
      if (depth >= 3 && slugWords >= 3) sc = Math.min(sc, 3); // still read while no email is known (its footer may carry it)
      if (kw.length) take(S, [{ url, score: Math.max(sc, 12 - 0.5 * Math.max(0, depth - 1)), base: sc, keywordMatch: true,
        keywordEvidence: kw.map(keyword => ({ keyword, sourceUrl: url, matchedIn: 'page URL' })) }], 'sitemap');
      else if (sc >= 3) take(S, [{ url, score: sc }], 'sitemap');
    };
    const fromMap = xml => {
      let n = 0;
      for (const m of xml.matchAll(LOC_RE)) {
        if (++n > 20000) break;
        try {
          const u = new URL(m[1]);
          if (u.hostname.replace(/^www\./, '') !== S.site || /\.xml(\.gz)?$/i.test(u.pathname)) continue;
          takeFound(u.href, score(u.pathname));
        } catch (e) {}
      }
    };
    const o = S.origin;
    const [robots, wp, ...xmls] = await Promise.all([
      get(o + '/robots.txt'), get(o + '/wp-json/wp/v2/pages?per_page=100&_fields=link,title', true),
      ...['/sitemap.xml', '/wp-sitemap.xml', '/sitemap_index.xml', '/page-sitemap.xml'].map(p => get(o + p))
    ]);
    try {
      for (const p of JSON.parse(wp) || []) {
        const title = (p.title && p.title.rendered) || '';
        takeFound(p.link, score(new URL(p.link).pathname + ' ' + title), title);
      }
    } catch (e) {}
    xmls.forEach(fromMap);
    if (outOfBudget(S) || enough(S)) return;
    const more = await Promise.all([...robots.matchAll(/^sitemap:\s*(\S+)/gim)].map(m => m[1]).filter(u => !/\.gz$/i.test(u)).slice(0, 3).map(u => get(u)));
    const kids = new Set();
    xmls.concat(more).forEach(xml => {
      if (!/<loc/i.test(xml)) return;
      fromMap(xml);
      // child sitemaps that list pages (page-sitemap.xml, static.xml), not the product/category ones
      for (const m of xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+\.xml)/g)) if (/(?:^|[\/_-])(page|pages|static|misc|main)[^\/]*\.xml$/i.test(m[1])) kids.add(m[1]);
    });
    if (outOfBudget(S) || enough(S)) return;
    (await Promise.all([...kids].slice(0, 4).map(u => get(u)))).forEach(fromMap);
  }

  // No keyword page linked from the site or listed in its sitemap: try the usual addresses of the user's first
  // keywords directly (/write-for-us/, /guest-post/, /contribute/...). Common slugs first, the user's order within.
  const KW_SLUGS = {
    'write for us': ['write-for-us'], 'guest post': ['guest-post'], 'guest posts': ['guest-posts'], 'guest posting': ['guest-posting'],
    'contribute': ['contribute'], 'submit a guest post': ['submit-guest-post'], 'guest post guidelines': ['guest-post-guidelines'],
    'become a contributor': ['become-a-contributor'], 'submission guidelines': ['submission-guidelines'],
    'author guidelines': ['author-guidelines'], 'guest blogging': ['guest-blogging'], 'guest author': ['guest-author'],
    'submit an article': ['submit-an-article'], 'write for me': ['write-for-me'], 'editorial guidelines': ['editorial-guidelines']
  };
  function addKeywordGuesses(S) {
    if (!S.pageKeywords.length || !S.origin || S.keywordVisited || [...S.pool.values()].some(v => v.keywordMatch)) return;
    // English addresses on an English site only: on a Japanese shop "/write-for-us/" is a sure 404 that costs a
    // request slot a real page needed (bl.takeshobo.co.jp)
    if (S.homeLang && !/^en\b/.test(S.homeLang)) return;
    const known = S.pageKeywords.filter(k => KW_SLUGS[k.toLowerCase()]), rest = S.pageKeywords.filter(k => !KW_SLUGS[k.toLowerCase()]);
    const slugs = [...new Set([...known.flatMap(k => KW_SLUGS[k.toLowerCase()]),
      ...rest.map(k => k.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')).filter(s => s.length >= 4)])]
      .slice(0, S.cfg.exhaustive ? 5 : 3);
    take(S, slugs.map((slug, i) => {
      const url = S.origin + '/' + slug + '/';
      return { url, score: 5.5 - i * 0.01, base: 5.5, keywordMatch: true,
        keywordEvidence: matchingPageUrlKeywords(S, url).map(keyword => ({ keyword, sourceUrl: url, matchedIn: 'page URL' })) };
    }), 'kw-guess');
  }
  function addGuesses(S, info) {
    const tld = S.site.split('.').pop(), lang = (info.lang || '').slice(0, 2);
    const list = [...new Set([...(GUESS_LANG[tld] || GUESS_LANG[lang] || []), ...(info.shopify ? ['/pages/contact'] : []), ...GUESS_BASE])].slice(0, S.cfg.guesses);
    take(S, list.map((p, i) => ({ url: S.origin + p, score: 5.6 - i * 0.01 })), 'guess');
  }

  // OpenCart's contact page posts its form to route=information/contact (v2/v3) or information/contact.send / |send (v4)
  const OC_CONTACT_FORM = /<form[^>]+action=["'][^"']*route=information\/contact/i;
  // the homepage's own response again (an app shell served for every address): exactly the same, or the same once
  // per-request tokens (nonces, ids, timestamps) are left out. A page the server renders for that address differs
  // in its content (a1growth.jp/contact: same title, 229 bytes different) and is a page.
  const shellNorm = h => String(h).replace(/[A-Za-z0-9+\/=_-]{16,}/g, '').replace(/\d+/g, '');
  function sameAsHome(S, html) {
    if (!S.homeHtml || !html) return false;
    if (html === S.homeHtml) return true;
    return !!S.shell && Math.abs(html.length - S.homeHtml.length) < 2000 && shellNorm(html) === (S.homeNorm || (S.homeNorm = shellNorm(S.homeHtml)));
  }

  async function visit(S, item) {
    S.attempts++;
    const p = await fetchPage(item.url, S.cfg.pageTimeout, S.signal, { safeRedirects: S.safeRedirects });
    if (S.log) S.log('visit', item.url, item.kind, item.score, p.ok ? 'ok ' + p.url : p.err || (p.blocked ? 'blocked' : '?'), p.status || '');
    if (p.ok && !sameRegDomain(p.url || item.url, S.site) && urlHost(p.url || item.url) !== S.inputHost) {
      S.foreignRedirects++;
      if (S.log) S.log('external redirect ignored', item.url, p.url);
      return;
    }
    if (!p.ok) {
      // a contact-like page the crawler couldn't read - a bot check, a rate limit, too slow: the browser tries it
      const unread = p.blocked || p.err === 'redirect' || p.err === 'unsafe-url' || p.err === 'timeout' || p.status === 403 || p.status === 429 || p.status >= 500;
      if (p.err === 'redirect') S.redirectBlocked++;
      if (p.err === 'unsafe-url') S.unsafeBlocked++;
      if (p.status === 429) S.rateLimited = true;
      if (unread && item.score >= 5 && !S.missed.includes(item.url)) S.missed.push(item.url);
      return;
    }
    const fk = ukey(p.url);
    if (fk === S.homeKey || (fk !== ukey(item.url) && S.seen.has(fk))) return; // redirected home / to a page we already have
    // An app (Angular / React) answers EVERY address with the homepage's empty shell: wowpe.in/contactus (a guess)
    // came back 200, the same bytes as the homepage, and was taken as the contact page - while in a browser that
    // address is blank and the real page is /ContactUs. The same bytes as the homepage are not a page of their own;
    // the address stays open for the browser tab (renderPass). Only for addresses WE guessed: a link or sitemap
    // entry of the site is a real route even when its shell looks like the homepage's (a1growth.jp/contact).
    if (/guess/.test(item.kind || '') && sameAsHome(S, p.html)) {
      (S.shellKeys || (S.shellKeys = new Set())).add(ukey(item.url));
      (S.shellGuesses || (S.shellGuesses = [])).push({ url: item.url, score: item.score || 0 });
      return;
    }
    S.seen.add(fk);
    if (SOFT404.test(p.html.slice(0, 6000))) return;
    const routeContact = item.kind === 'route-guess';
    if (routeContact && !OC_CONTACT_FORM.test(p.html)) return; // not OpenCart's contact page: a homepage copy, a 200 "not found"
    S.pages++;
    let path = '';
    try { path = new URL(p.url).pathname; } catch (e) {}
    // Contact page = contact-like URL, or a link literally labelled "Contact" (not just "Stay in touch")
    const cs = routeContact ? 10 : Math.max(score(path), item.kind === 'link' && item.text >= 9 ? item.text : 0);
    S.pageScore.set(fk, Math.max(cs, score(path), item.kind === 'link' ? item.text || 0 : 0)); // what kind of page (contact 9+, about 5+) - for the email filter
    const info = extract(p.html, p.url, S, cs >= 6, item.keywordEvidence || []);
    if (cs >= 6 && (!S.contact || cs > S.contact.score)) S.contact = { url: p.url, score: cs, thin: info.textLen < 500 || info.spa, jsOnly: info.spa || info.textLen < 200, jsMail: !!info.jsMail };
    take(S, info.links, 'link');
  }

  function startDiscovery(S) {
    S.discoveryLater = false;
    S.discovery = discover(S).catch(e => { recordScanError(S, 'Site discovery', e); }).then(() => addKeywordGuesses(S));
  }
  async function runPool(S) {
    const inflight = new Set();
    for (;;) {
      while (inflight.size < S.cfg.perDomain && !outOfBudget(S) && !enough(S)) {
        const next = pickNext(S);
        if (!next) break;
        S.pagesInFlight++;
        if (next.keywordMatch) S.keywordInFlight++;
        const p = visit(S, next).catch(e => { recordScanError(S, 'Page crawl', e); }).finally(() => {
          S.pagesInFlight--;
          if (next.keywordMatch) S.keywordInFlight--;
          inflight.delete(p);
        });
        inflight.add(p);
      }
      if (!inflight.size) {
        // the links are read: now the sitemap (keyword pages) - unless the site already said "too many requests"
        if (S.discoveryLater && !S.rateLimited && !outOfBudget(S) && !enough(S)) startDiscovery(S);
        if (S.discovery && !outOfBudget(S) && !enough(S)) {
          const d = S.discovery;
          S.discovery = null;
          await d;
          continue;
        }
        if (outOfBudget(S) && (S.pool.size || S.discovery)) S.budgetStopReason = budgetLimitReason(S);
        return;
      }
      if (enough(S)) {
        if (S.pageKeywords.length && S.pagesInFlight) { await Promise.race(inflight); continue; }
        await Promise.race([Promise.all(inflight), sleep(1500)]);
        return;
      }
      if (outOfBudget(S)) {
        await Promise.all(inflight);
        if (S.pool.size || S.discovery) S.budgetStopReason = budgetLimitReason(S);
        return;
      }
      await Promise.race(inflight);
    }
  }

  async function crawlFetch(S) {
    let home = await fetchHome(S);
    if (S.log) S.log('home', home.ok ? 'ok ' + home.url : home.blocked ? 'blocked ' + home.status : JSON.stringify(home.errs));
    if (!home.ok) {
      if (home.blocked) S.blocked = true;
      else S.homeErr = home.errs || [];
      return;
    }
    if (home.html.length < 3500 && !/<a\s/i.test(home.html)) {
      const m = REDIR.exec(home.html);
      if (m) {
        try {
          const n = await fetchPage(new URL(m[1] || m[2], home.url).href, S.cfg.homeTimeout, S.signal, { safeRedirects: S.safeRedirects });
          if (n.ok) home = n;
        } catch (e) { recordScanError(S, 'Page redirect', e); }
      }
    }
    if (!sameRegDomain(home.url, S.domain) && !sameBrandDomain(home.url, S.domain)) {
      const to = urlHost(home.url);
      if (!to || PARKED_HOST.test(to) || PARKED_BODY.test(home.html.slice(0, 20000))) {
        S.foreignRedirects++;
        S.homeErr = [{ err: 'foreign-redirect', to }];
        return;
      }
      S.movedTo = to;
    }
    setHost(S, home.url);
    S.homeKey = ukey(home.url); S.seen.add(S.homeKey); S.pages = 1;
    const info = extract(home.html, home.url, S, false);
    S.homeLang = info.lang || '';
    S.shell = info.textLen < 600 || info.anchors < 8 || (info.spa && info.textLen < 1500);
    S.homeHtml = home.html;
    take(S, info.links, 'link');
    const strong = [...S.pool.values()].some(v => v.score >= 9);
    if (!strong) addGuesses(S, info);
    if (!strong && S.inputHost && S.inputHost !== S.site && sameBrandDomain('https://' + S.inputHost, S.site)) {
      // The entered host may still serve its original OpenCart contact route after the homepage moved. Only a
      // guess: visit() keeps it only when the page really is OpenCart's contact form (a domain that answers every
      // URL with its homepage must not become the "contact page").
      take(S, [{ url: 'https://' + S.inputHost + '/index.php?route=information/contact', score: 5.55 }], 'route-guess');
    }
    // With keywords, the sitemap is always read: a write-for-us page is often linked only from a blog post or
    // the sitemap, never from the homepage. If no keyword page turns up anywhere, the common addresses are tried.
    // When the homepage already links a contact page, the sitemap waits until those links are read (runPool):
    // six sitemap requests on top of the first page requests trip rate limits (HTTP 429 - www.aichi-u.ac.jp).
    if (S.cfg.sitemaps === 'always' || !strong) startDiscovery(S);
    else if (S.pageKeywords.length) S.discoveryLater = true;
    await runPool(S);
    if (S.extContactCand && !S.contact && !(S.signal && S.signal.aborted)) {
      try { await visitExtContact(S); } catch (e) { recordScanError(S, 'External contact page', e); }
    }
  }

  // The site has no contact page of its own, and its homepage's "Contact us" link goes to another site (a publisher
  // or parent company). That page is the site's contact page. With "#section" in the link only that section is read
  // (indiatodaygroup.com/contact.php#businesstoday lists 20 magazines); without one, only a page with a few
  // addresses (a directory of many is not the site's contact).
  async function visitExtContact(S) {
    const url = S.extContactCand;
    const p = await fetchPage(url, S.cfg.pageTimeout, S.signal, { safeRedirects: S.safeRedirects });
    if (S.log) S.log('visit', url, 'ext-contact', 10, p.ok ? 'ok ' + p.url : p.err || (p.blocked ? 'blocked' : '?'), p.status || '');
    if (!p.ok || regDomain(urlHost(p.url || url)) !== regDomain(urlHost(url)) || SOFT404.test(p.html.slice(0, 6000))) return;
    const doc = new DOMParser().parseFromString(p.html, 'text/html');
    const count = el => new Set(((el && el.innerHTML) || '').match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []).size;
    let part = doc.body, frag = '';
    try { frag = decodeURIComponent(new URL(url).hash.slice(1)); } catch (e) {}
    if (frag) {
      let n = doc.getElementById(frag) || doc.querySelector('a[name="' + frag.replace(/["\\]/g, '') + '"]');
      // from the anchor (often just a heading) up to the block that holds the section's addresses
      while (n && n.parentElement && n.parentElement !== doc.body && !(count(n) && (n.textContent || '').trim().length >= 80)) n = n.parentElement;
      part = n && count(n) && count(n) <= 6 ? n : null;
    } else if (count(doc.body) > 5) part = null;
    const key = ukey(p.url);
    S.contact = { url, score: 10, thin: false, jsOnly: false, jsMail: false, external: true };
    S.extContact = { url, key, host: urlHost(p.url) };
    if (!part) return; // the link is still given as the contact page
    S.pages++;
    S.seen.add(key);
    S.pageScore.set(key, 10);
    const title = (doc.title || '').replace(/[<>&]/g, ' ');
    extract('<!DOCTYPE html><html><head><title>' + title + '</title></head><body>' + part.outerHTML + '</body></html>', p.url, S, true);
  }

  // ==========================================================================
  // 8) BROWSER RENDERING (extension only): decide what is worth a real tab
  // ==========================================================================
  // A contact page that is empty until JavaScript runs may still hold a form: look at it in the browser (Smart / Deep only)
  function formRenderUrls(S) {
    const c = S.contact;
    if (!S.cfg.render || !S.host || !c || c.score < 9 || !c.jsOnly) return [];
    return S.forms.some(f => f.kind !== 'frame') ? [] : [c.url];
  }
  function renderPlan(S) {
    const plan = renderPlanBase(S);
    if (plan || !S.cfg.render) return plan;
    const urls = formRenderUrls(S);
    return urls.length ? { urls } : null;
  }
  // the site's own address (same domain, or the same brand on another domain / in a Gmail's name) is known
  const siteEmailKnown = S => [...S.emails].some(([e, m]) => m.conf >= 2 && (m.own || brandEmail(S, e)));
  function renderPlanBase(S) {
    const mode = S.cfg.render;
    if (!mode) return null;
    const em = mainEmail(S), ph = mainPhone(S), home = S.origin ? S.origin + '/' : 'https://' + S.domain + '/';
    if (S.blocked) return { home, more: true };
    if (!S.host) { // fetch never got the homepage
      const fast = S.homeErr && S.homeErr.length && !S.homeErr.every(e => e.err === 'timeout');
      // "403 Access refused" to the crawler: a real browser tab (full headers, the user's IP and cookies) often
      // gets in (journal.nsa.bg, www.globaltour.bg)
      const refused = S.homeErr && S.homeErr.some(e => e.status === 403 || e.status === 401);
      return (mode === 'always' && fast) || refused ? { home, more: true } : null;
    }
    if (S.shell && !(em && ph)) return { home, urls: S.missed.slice(), more: true };
    // a page has an email link that only gets its address when it runs, and the site's own address is not
    // known yet: open that page (home first) in the browser - an outside Gmail found elsewhere may be the
    // owner's, but the real link is the site's answer
    const dyn = S.dynMail ? [...S.dynMail] : [];
    if (dyn.length && !siteEmailKnown(S)) {
      const dynHome = dyn.some(u => ukey(u) === S.homeKey);
      const urls = [...dyn.filter(u => ukey(u) !== S.homeKey).slice(0, 1), ...(em ? [] : [S.contact && S.contact.thin ? S.contact.url : '', ...S.missed])];
      return { home: dynHome ? home : '', urls: [...new Set(urls.filter(Boolean))].slice(0, dynHome ? 1 : 2) };
    }
    if (mode === 'auto') {
      if (em) return null;
      // the contact page goes to the browser only when the browser can show more than the crawler read: it is
      // (nearly) empty without JavaScript, or a script writes an email into it. An ordinary contact page with
      // just a form does not (on a 1000-domain list that was ~1 in 3 sites, each a needless browser tab).
      const c = S.contact, needs = c && (c.thin || c.jsOnly || c.jsMail);
      const urls = [needs ? c.url : '', ...S.missed].filter(Boolean).slice(0, 2);
      return urls.length ? { urls } : null;
    }
    // deep, no email yet: the home page in the browser too (a footer / menu JavaScript puts there, links the
    // crawler never saw), the contact page, the pages the crawler couldn't read, then the best of the rest
    return !em ? { home, urls: [S.contact && S.contact.url, ...S.missed].filter(Boolean), more: true } : null;
  }

  async function renderPass(S, R, signal) {
    const plan = renderPlan(S);
    if (!plan) return;
    S.rendered = true;
    // addresses that only gave the app shell were never really read: the links the browser sees may open them
    // (the rendered homepage links /ContactUs - the same key as the shell answer of the guess /contactus)
    if (S.shellKeys) S.shellKeys.forEach(k => S.seen.delete(k));
    const guessUrls = new Set((S.shellGuesses || []).map(g => g.url));
    let budget = S.cfg.renderPages;
    const done = new Set();
    const one = async (url, isHome) => {
      if (S.extContact && ukey(url) === S.extContact.key) return; // another site's page: read by the crawler only
      budget--; done.add(ukey(url));
      const p = await R(url, { signal });
      if (p && p.html && isBlocked(200, null, p.html)) S.renderBlocked = true; // the bot check never let the browser in
      if (!p || !p.html || isBlocked(200, null, p.html)) return;
      // (S.site is still empty when the crawler never got in - a bot check on the homepage: compare with the domain
      // asked for, or every page the browser opened was thrown away as "another site")
      if (!sameRegDomain(p.url || url, S.site || S.inputHost || S.domain)) { S.foreignRedirects++; return; }
      if (!S.host) setHost(S, p.url);
      let cs = 0;
      if (!isHome) { try { cs = score(new URL(p.url).pathname); } catch (e) {} }
      if (!isHome && !S.pageScore.has(ukey(p.url))) S.pageScore.set(ukey(p.url), cs);
      const found = () => S.emails.size + S.phones.size + S.wa.size + S.forms.length;
      const before = found();
      const info = extract(p.html, p.url, S, cs >= 6, S.keywordPageEvidence.get(ukey(p.url)) || []);
      S.renderPages++;
      if (isHome) { S.blocked = false; take(S, info.links, 'link'); }
      // one of our guesses (no link of the site leads there): it is the contact page only if the browser showed
      // something there - wowpe.in/contactus is a blank route of the app, valueninja.in/contact the real page
      const guessed = !isHome && guessUrls.has(url) && found() === before;
      if (cs >= 6 && !guessed && (!S.contact || cs >= S.contact.score)) S.contact = { url: p.url, score: cs, thin: false };
    };
    if (plan.home) await one(plan.home, true);
    let urls = (plan.urls || []).slice();
    if (plan.more) {
      const extra = [...S.pool.values()].filter(v => v.score >= 6).sort((a, b) => b.score - a.score).map(v => v.url);
      urls = urls.concat(S.contact ? [S.contact.url] : [], extra);
      // the page the browser shows has no contact LINK (valueninja.in: "Contact" in the footer is a button that
      // opens /contact by script): open our own guesses (/contact, /contact-us ...) in the browser instead - the
      // crawler only got the app's shell for them
      if (!S.contact && ![...S.pool.values()].some(v => v.score >= 9 && !done.has(ukey(v.url))))
        urls = urls.concat((S.shellGuesses || []).slice().sort((a, b) => b.score - a.score).map(g => g.url));
    }
    urls = [...new Set(urls)].filter(u => !done.has(ukey(u))).slice(0, Math.max(0, budget));
    if (urls.length && !(signal && signal.aborted)) await Promise.all(urls.map(u => one(u, false)));
  }

  // ==========================================================================
  // 8b) EMAIL DOMAIN CHECK (opt-in): MX over DNS-over-HTTPS, A/AAAA as the implicit MX (RFC 5321 5.1)
  // ==========================================================================
  const DOH = 'https://cloudflare-dns.com/dns-query';
  const RR = { A: 1, MX: 15, AAAA: 28 };

  // One per run: each domain is asked once, and scans running in parallel share the lookup in flight.
  // check() gives true (takes mail), false (no such domain, null MX, or no MX/A/AAAA) or null (unknown).
  // Only false ever moves an email down, so a timeout or a blocked resolver changes nothing.
  function mxChecker({ endpoint = DOH, timeout = 5000 } = {}) {
    const cache = new Map();
    let fails = 0; // transport failures in a row: a blocked or dead resolver stops being asked for the rest of the run

    // [] / [records] for NOERROR, false for NXDOMAIN, null for anything we can't trust
    async function query(name, type) {
      if (fails >= 8) return null;
      let j;
      try {
        const r = await fetch(endpoint + '?name=' + encodeURIComponent(name) + '&type=' + type,
          { signal: timeoutSignal(timeout), credentials: 'omit', headers: { Accept: 'application/dns-json' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        j = await r.json();
      } catch (e) { fails++; return null; }
      fails = 0;
      if (j.Status === 3) return false;
      if (j.Status !== 0) return null; // SERVFAIL, REFUSED...
      return (j.Answer || []).filter(a => a.type === RR[type]).map(a => String(a.data).trim()); // CNAME hops are dropped
    }

    async function lookup(d) {
      const mx = await query(d, 'MX');
      if (mx === false || mx === null) return mx;
      if (mx.length) return !mx.every(x => /^\d+\s+\.$/.test(x)); // "0 ." = null MX: the domain takes no mail (RFC 7505)
      const ip = await Promise.all([query(d, 'A'), query(d, 'AAAA')]);
      if (ip.some(x => x && x.length)) return true;
      return ip.includes(null) ? null : false;
    }

    function check(domain, signal) {
      const d = String(domain).toLowerCase();
      let p = cache.get(d);
      if (!p) {
        cache.set(d, p = lookup(d).catch(() => null));
        p.then(v => { if (v === null) cache.delete(d); }); // unknown: a later scan may ask again
      }
      if (!signal) return p;
      // Stop answers at once; the shared lookup keeps going for the other scans waiting on it
      return new Promise(res => {
        if (signal.aborted) return res(null);
        const stop = () => res(null);
        signal.addEventListener('abort', stop, { once: true });
        p.then(v => { signal.removeEventListener('abort', stop); res(v); });
      });
    }
    // Does the host name exist at all (A / AAAA)? true / false (NXDOMAIN or no address) / null (unknown)
    const hostCache = new Map();
    function exists(host) {
      const h = String(host).toLowerCase();
      if (!hostCache.has(h)) hostCache.set(h, Promise.all([query(h, 'A'), query(h, 'AAAA')])
        .then(ip => ip.some(x => x && x.length) ? true : ip.includes(null) ? null : false).catch(() => null));
      return hostCache.get(h);
    }
    return { check, exists };
  }

  let sharedMx = null; // used when a caller passes mxCheck: true instead of its own checker
  async function mxPass(S, mx, signal) {
    const { hi, lo } = shownEmails(S), dom = e => e.slice(e.indexOf('@') + 1);
    const doms = [...new Set(hi.concat(lo).map(x => dom(x[0])))];
    const ok = await Promise.all(doms.map(d => mx.check(d, signal)));
    if (S.log) doms.forEach((d, i) => S.log('mx', d, ok[i]));
    const dead = new Set(doms.filter((d, i) => ok[i] === false));
    S.emails.forEach((v, e) => { if (dead.has(dom(e))) v.noMx = true; });
  }

  // ==========================================================================
  // 9) RESULT
  // ==========================================================================
  const SOC_KEYS = ['facebook', 'instagram', 'linkedin', 'twitter', 'youtube', 'tiktok', 'telegram', 'pinterest', 'threads'];

  // The emails a result shows: up to 20 main (conf >= 2) and 10 low-confidence
  // ==========================================================================
  // EMAIL PRIORITY: scores every email so the best one to write to can be highlighted.
  // It only ranks and explains; removing unrelated emails is the outreach filter's job (below).
  // ==========================================================================
  const TOP_ROLE = /^(?:contact(?:[-._]?us)?|hello|hi|hey|info|information|enquir\w*|inquir\w*|mail|office|connect|team|general|talk|reach|write|say)(?![a-z])/;
  const BIZ_ROLE = /^(?:sales|business|biz|partner\w*|collab\w*|advertis\w*|ads?|pr|press|media|marketing|brand\w*|work|booking\w*|order\w*)(?![a-z])/;
  const EDIT_ROLE = /^(?:editor\w*|submit|submission\w*|guest\w*|contribut\w*|pitch(?:es)?|writers?|writeforus)(?![a-z])/;
  const SUP_ROLE = /^(?:support|help\w*|care|customer\w*|service\w*|assist\w*|cs)(?![a-z])/;
  const OWN_ROLE = /^(?:admin\w*|owner|manager|ceo|founder|director)(?![a-z])/;
  const TECH_ROLE = /(?:^|[-._])(?:webmaster|postmaster|hostmaster|root|abuse|dmca|copyright|legal|privacy|gdpr|dpo|compliance|security|billing|accounts?|finance|invoice|payments?|hr|jobs?|careers?|recruit\w*|unsubscribe|bounce|newsletter|notifications?|alerts?|spam|licen[cs]e)(?![a-z])/;
  const VENDOR_DOM = /(?:^|\.)(?:wordpress|automattic|wp|gravatar|elementor|envato|themeforest|shopify|wix|squarespace|godaddy|hostinger|bluehost|siteground|namecheap|cloudflare|google|sentry|jetpack|mailchimp|sendgrid|wpengine|kinsta|weebly|blogger|blogspot|medium|substack|facebook|instagram|twitter|linkedin|youtube|apple|microsoft|amazon|paypal|stripe|w3|schema|example|domain)\.(?:com|net|org|io|co|me|org\.uk)$/;
  const articleLike = u => {
    try { const p = new URL(u).pathname; return /\/(?:19|20)\d{2}\/\d{1,2}\//.test(p) || p.split('/').filter(Boolean).length >= 3 || (p.match(/-/g) || []).length >= 5; } catch (e) { return false; }
  };
  function rankEmail(S, e, m, urls, contactUrl) {
    const at = e.indexOf('@'), local = e.slice(0, at), dom = e.slice(at + 1), free = FREEMAIL.test(dom), pro = [], con = [];
    let s = 0;
    const add = (n, t) => { s += n; (n >= 0 ? pro : con).push(t); };
    if (m.own) add(40, 'Same domain as the website');
    else if (free) add(12, 'Personal mailbox (Gmail, Yahoo...)');
    else if (VENDOR_DOM.test(dom)) add(-40, 'Belongs to a platform or vendor, not this site');
    else { s += 4; con.push('Different domain from the website'); }
    if (TECH_ROLE.test(local)) add(-35, 'Technical / legal address (' + local + '@)');
    else if (TOP_ROLE.test(local)) add(26, 'General contact address (' + local + '@)');
    else if (EDIT_ROLE.test(local)) add(24, 'Editorial / guest-post address (' + local + '@)');
    else if (BIZ_ROLE.test(local)) add(24, 'Business / partnership address (' + local + '@)');
    else if (SUP_ROLE.test(local)) add(14, 'Support address (' + local + '@)');
    else if (OWN_ROLE.test(local)) add(12, 'Owner / admin address (' + local + '@)');
    else if (/\d{5,}/.test(local) || local.length > 24) add(-20, 'Random-looking address');
    else if (/^[a-z]{3,14}(?:[._-][a-z]{2,14})?$/.test(local)) add(m.own ? 18 : free ? 10 : 6, "Looks like a person's name (owner / author)");
    if (m.strong) add(14, 'Linked as a mailto / contact link');
    const paths = urls.map(u => { try { return new URL(u).pathname; } catch (x) { return ''; } }), sc = paths.map(p => score(p));
    const cu = (contactUrl || '').replace(/\/$/, '');
    const onContact = urls.some((u, i) => sc[i] >= 9 || (cu && u.replace(/\/$/, '') === cu));
    // In the content of a guest-post page ("Write for us": "submit your guest post idea, email us at ...") -
    // the address this tool is for
    const onGuestPage = S.keywordEmails.has(e) && (S.keywordEmailMain ? S.keywordEmailMain.has(e) : true);
    if (onGuestPage) add(22, 'Given on a guest-post page');
    if (onContact && m.direct) add(18, 'Found on the contact page');
    else if (onGuestPage) {}
    else if (sc.some(x => x >= 5) && m.direct) add(8, 'Found on an about / support page');
    else if (paths.some(p => p === '' || p === '/') && m.direct) add(8, 'Found on the homepage');
    if (!m.direct) con.push('Only found in structured metadata (not visible in page text)');
    if (urls.length && !onContact && urls.every(articleLike)) add(-15, 'Only found inside an article');
    if (m.direct) {
      if (urls.length >= 3) add(12, 'Found on ' + urls.length + ' pages'); else if (urls.length === 2) add(7, 'Found on 2 pages');
    }
    if (m.conf < 2) add(-18, 'Low confidence (plain page text only)');
    if (m.noMx) add(-50, 'Domain has no mail server');
    return { score: Math.max(0, Math.min(100, s)), pro, con, noMx: !!m.noMx };
  }

  // ==========================================================================
  // OUTREACH FILTER: only emails that reach THIS website are shown.
  // Kept: the site's own domain (or the same brand on another TLD), emails on a write-for-us / keyword page,
  // and other-domain emails the site gives as its own (contact page, homepage/footer, About / imprint page -
  // e.g. a society's President / Secretary at their university address, a blogger's Gmail - or on 5+ pages).
  // Skipped: other-domain addresses that only appear in news posts, articles, event announcements,
  // registration desks etc. (people and organisations the site writes ABOUT), platform/vendor addresses, and
  // technical/legal role addresses (privacy@, dpo@, jobs@, billing@...) when a better address exists.
  // ==========================================================================
  // The site's brand in the address: acme.de <-> info@acme.com, lagrangebalneo.be <-> lagrangebalneo@gmail.com,
  // la-grange.be <-> lagrange.info@outlook.com
  function brandEmail(S, e) {
    if (!S.reg) return false;
    const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
    const at = e.indexOf('@'), d = e.slice(at + 1), rawLocal = e.slice(0, at), loc = norm(rawLocal);
    const b = norm(S.reg.split('.')[0]);
    if (b.length >= 3 && norm(regDomain(d).split('.')[0]) === b) return true;
    if (VENDOR_DOM.test(d)) return false;
    if (b.length >= 4 && loc.includes(b)) return true;
    // a shortened brand ("lagrange@" for lagrangebalneo.be) - long enough not to be a common word
    return loc.length >= 6 && loc.length * 2 >= b.length && b.startsWith(loc) && !ROLE.test(rawLocal);
  }
  // Written next to the email: the site says whose address it is (imprint / legal notice / about page)
  const OWNER_CTX = /(?:^|[^\p{L}])(?:[ée]dit[ée]e? par|[ée]diteur|propri[ée]taire|responsable(?: de (?:la )?publication)?|directeur de (?:la )?publication|g[ée]rant|exploit[ée] par|edited by|published by|publisher|owner|owned by|operated by|run by|managed by|maintained by|herausgeber|inhaber(?:in)?|verantwortlich|betreiber|gesch[äa]ftsf[üu]hr\w*|titular|propietari[oa]|gestionad[oa] por|eigenaar|uitgever|beheerd door|verantwoordelijke|titolare|gestit[oa] da|propriet[àa]rio|w[łl]a[śs]ciciel|wydawca|運営者|運営会社|発行者|代表者)(?![\p{L}])/iu;
  // the owner words come shortly BEFORE this address, with no other address in between ("Éditeur responsable :
  // Jean Dupont, jean@gmail.com" - not "...maintained by AdThrive ... contact us at privacy@site and AdThrive at info@adthrive.com")
  function ownerNear(S, e) {
    const all = (S.ctxAll && S.ctxAll.get(e)) || '';
    for (const ctx of all.split(' | ')) {
      const low = ctx.toLowerCase();
      for (let i = low.indexOf(e); i >= 0; i = low.indexOf(e, i + 1)) {
        let win = ctx.slice(Math.max(0, i - 90), i);
        const lastAt = win.lastIndexOf('@');
        if (lastAt >= 0) win = win.slice(win.indexOf(' ', lastAt) + 1 || win.length);
        if (OWNER_CTX.test(win)) return true;
      }
    }
    return false;
  }
  function emailRelevance(S, e, m) {
    const d = e.slice(e.indexOf('@') + 1);
    if (m.own) return 'own';
    if (VENDOR_DOM.test(d)) return '';
    if (brandEmail(S, e)) return 'brand';
    if (S.keywordEmails.has(e)) return 'keyword';
    const urls = srcOf(S, 'email|' + e);
    if (urls.length >= 5) return 'sitewide';
    // a contact / about page of the SITE sits near the top ("/kontakt", "/om-oss/styret", "?page_id=5");
    // "/om-oss/.../kontaktopplysninger-om-landets-stottekolleger/more-og-romsdal" is a directory of other people
    const depth = k => k.replace(/\?.*$/, '').split('/').length - 1;
    const cu = S.contact ? ukey(S.contact.url) : '', keys = urls.map(ukey), ps = k => (depth(k) <= 2 ? S.pageScore.get(k) || 0 : 0);
    if (keys.some(k => k === S.homeKey || k === cu || ps(k) >= 9)) return 'contact';
    if (keys.some(k => ps(k) >= 5)) return 'about';
    // "Édité par / Published by / Inhaber ... <email>" on a page near the top of the site (not a deep news post)
    if (keys.some(k => depth(k) <= 2) && ownerNear(S, e)) return 'owner';
    return '';
  }

  const MAX_SHOWN = 8;
  function shownEmails(S) {
    const cu = S.contact ? S.contact.url : '', rk = S.rank = new Map();
    S.emails.forEach((m, e) => rk.set(e, rankEmail(S, e, m, srcOf(S, 'email|' + e), cu)));
    const em = [...S.emails].sort((a, b) => rk.get(b[0]).score - rk.get(a[0]).score || a[1].n - b[1].n);
    const local = e => e.slice(0, e.indexOf('@'));
    let keep = em.filter(([e, m]) => emailRelevance(S, e, m));
    // Other addresses of an organisation the site already gives as its contact (www.medchem.be is run by
    // LD Organisation: info@ldorganisation.com in the footer, secretariat@ldorganisation.com on an inner page)
    // (never for Gmail & co: one blogger's Gmail must not let every commenter's Gmail in)
    const orgDomains = new Set(keep.map(([e]) => e.slice(e.indexOf('@') + 1)).filter(d => !FREEMAIL.test(d) && !VENDOR_DOM.test(d)));
    keep = keep.concat(em.filter(([e]) => !keep.some(x => x[0] === e) && orgDomains.has(e.slice(e.indexOf('@') + 1))));
    keep.sort((a, b) => S.rank.get(b[0]).score - S.rank.get(a[0]).score || a[1].n - b[1].n);
    // technical / legal role addresses only when nothing better is there
    if (keep.some(([e]) => !TECH_ROLE.test(local(e))))
      keep = keep.filter(([e]) => !TECH_ROLE.test(local(e)) || S.keywordEmails.has(e));
    // a staff directory (30 personal addresses) buries the useful ones: show the best MAX_SHOWN by priority
    // (role / contact addresses rank first); keyword-page emails always stay
    S.extraEmails = 0;
    if (keep.length > MAX_SHOWN) {
      const top = new Set(keep.slice(0, MAX_SHOWN).map(x => x[0]));
      const before = keep.length;
      keep = keep.filter(([e]) => top.has(e) || S.keywordEmails.has(e));
      S.extraEmails = before - keep.length;
    }
    const shown = new Set(keep.map(x => x[0]));
    S.skippedEmails = em.map(x => x[0]).filter(e => !shown.has(e));
    return { hi: keep.filter(x => x[1].conf >= 2), lo: keep.filter(x => x[1].conf < 2) };
  }

  // The one "has contacts" rule. Found = a way to actually reach the business: an email, a phone, WhatsApp
  // or a contact form you can open. Only a contact-page link / social profile / address is "Partial" (a lead
  // to check by hand, not contact data), and nothing at all is "No contacts". The status, the "With contacts"
  // tile, the filter and the exports all follow it. statusOf() is for a site that answered.
  const len = a => (a ? a.length : 0);
  const hasContacts = r => !!(r && (len(r.emails) || len(r.emailsLow) || len(r.phones) || len(r.phonesLow) ||
    len(r.whatsapp) || r.formUrl));
  const hasLinks = r => !!(r && (r.contactPage || r.address || SOC_KEYS.some(k => r[k])));
  const statusOf = r => (hasContacts(r) ? 'Found' : hasLinks(r) ? 'Partial' : 'No contacts');

  // Numbers are shown without the leading "+" ("+91 98765 43210" -> "91 98765 43210"). Links (WhatsApp groups) are left alone.
  const noPlus = v => (typeof v === 'string' && v.charCodeAt(0) === 43 ? v.slice(1).trimStart() : v);
  const uniq = a => [...new Set(a)];

  // "; try a VPN in Bulgaria" from the country domain (.bg); generic domains (.com, .io) give no country
  function vpnHint(domain) {
    const cc = String(domain || '').toLowerCase().split('.').pop();
    let name = '';
    if (/^[a-z]{2}$/.test(cc) && !GENERIC_CC.has(cc)) {
      try { name = new Intl.DisplayNames(['en'], { type: 'region' }).of(cc === 'uk' ? 'GB' : cc.toUpperCase()) || ''; } catch (e) {}
      if (name.toUpperCase() === cc.toUpperCase()) name = '';
    }
    return name ? '; try again with a VPN in ' + name : '; try again with a VPN';
  }
  function finalize(S, ms, mode) {
    // A guest-post page without header / footer markup can't say where its email sits: if the same email is
    // also on 2+ other pages (not guest-post pages), it is the site's footer / sidebar address, not the
    // guest-post contact
    for (const e of S.kwUnsure || []) {
      if (S.kwSure && S.kwSure.has(e)) continue;
      const kwPages = new Set((S.keywordEmailEvidence.get(e) || new Map()).keys());
      const others = [...(S.emailEvidence.get(e) || new Map()).keys()].filter(u => !kwPages.has(u)).length;
      if (others >= 2) { S.keywordEmails.delete(e); S.keywordEmailEvidence.delete(e); S.keywordEmailMain.delete(e); }
    }
    const { hi, lo } = shownEmails(S);
    const noMx = [...new Set(hi.concat(lo).filter(x => x[1].noMx).map(x => x[0].slice(x[0].indexOf('@') + 1)))];
    const nums = [...S.phones];
    const intl = nums.filter(([k]) => !k.startsWith('raw:')).map(([k]) => k.replace(/\D/g, ''));
    const ph = nums.filter(([k]) => !k.startsWith('raw:') || !intl.some(d => d.endsWith(k.slice(4)) || k.slice(4).endsWith(d)))
      .sort((a, b) => b[1].conf - a[1].conf || a[1].n - b[1].n);
    const r = {
      domain: S.domain, status: '',
      emails: hi.filter(x => !x[1].noMx).map(x => x[0]),
      // MX check: a main email whose domain can't receive mail moves to the low list, it is never dropped
      emailsLow: lo.concat(hi.filter(x => x[1].noMx)).map(x => x[0]),
      phones: uniq(ph.filter(x => x[1].conf >= 2).map(x => noPlus(x[1].show))).slice(0, 15),
      phonesLow: uniq(ph.filter(x => x[1].conf < 2).map(x => noPlus(x[1].show))).slice(0, 10),
      whatsapp: uniq([...S.wa.values()].map(noPlus)).slice(0, 10),
      contactPage: S.contact ? S.contact.url : '',
      address: [...S.addr].filter(Boolean).slice(0, 2).join(' | '),
      notes: '', pages: S.pages + S.renderPages, ms, rendered: S.renderPages > 0,
      formStatus: '', formUrl: '', formNote: ''
    };
    r.scanErrors = scanErrorDetails(S);
    r.emailsSkipped = (S.skippedEmails || []).slice(0, 20); // not shown; kept for debugging the outreach filter
    SOC_KEYS.forEach(k => { r[k] = S.soc[k] ? bestSoc(S.soc[k]) : ''; });
    // Where each detail was found (hover popup). Keys are "type|value" exactly as the row shows them.
    const src = {}, put = (id, key) => { const u = srcOf(S, id); if (u.length) src[key] = u; };
    hi.concat(lo).forEach(x => put('email|' + x[0], 'email|' + x[0]));
    ph.forEach(([k, v]) => put('phone|' + k, 'phone|' + noPlus(v.show)));
    [...S.wa].forEach(([k, show]) => put('wa|' + k, 'wa|' + noPlus(show)));
    SOC_KEYS.forEach(k => { if (r[k]) for (const [key, c] of S.soc[k]) if (c.url === r[k]) { put('soc|' + k + '|' + key, 'soc|' + k); break; } });
    const au = [...new Set([...S.addr].filter(Boolean).slice(0, 2).flatMap(a => srcOf(S, 'addr|' + a)))].slice(0, 5);
    if (au.length) src.addr = au;
    r.sources = src;
    r.emailEvidence = {};
    hi.concat(lo).forEach(([email]) => {
      const pages = S.emailEvidence.get(email);
      if (pages) r.emailEvidence[email] = [...pages].map(([url, kinds]) => ({ url, kinds: [...kinds] }));
    });
    const visibleEmails = new Set(hi.concat(lo).map(([email]) => email));
    r.keywordEmails = [...S.keywordEmails].filter(email => visibleEmails.has(email));
    // 2 = guest-post page rule (v3.8.12): results saved before it marked emails by URL / any keyword on the page
    r.keywordRule = 2;
    // Keyword-URL pages without an email of their own (/guest-posting-services/ on vefogix.com): the email is on
    // that page only in its header / footer / menu. Shown as a blue (?) - the team may want to look at the page.
    r.keywordUrlPages = {};
    // pages that show any email in their own content (redeagle.tech/blog/write-for-us has editorial@ - not blue)
    const pagesWithEmail = new Set();
    for (const [e, set] of S.emailMainPages || []) if (visibleEmails.has(e) || cleanEmail(e)) set.forEach(u => pagesWithEmail.add(u));
    if (S.pageKeywords.length) for (const email of visibleEmails) {
      const list = [];
      for (const url of (S.emailEvidence.get(email) || new Map()).keys()) {
        if (pagesWithEmail.has(url)) continue;
        const kw = matchingPageUrlKeywords(S, url);
        if (kw.length) list.push({ url, keywords: kw.slice(0, 2) });
      }
      if (list.length) r.keywordUrlPages[email] = list.slice(0, 30);
    }
    r.keywordEmailEvidence = {};
    for (const [email, pages] of S.keywordEmailEvidence) {
      if (!visibleEmails.has(email)) continue;
      r.keywordEmailEvidence[email] = [...pages].map(([url, matches]) => ({
        url,
        keywords: [...new Set([...matches.values()].map(match => match.keyword))],
        matches: [...matches.values()]
      }));
    }
    // Priority: the highest-scoring email is flagged as the best one to write to (only if it is a decent match)
    const allE = r.emails.concat(r.emailsLow); let bestE = '', bestS = -1;
    r.emailRank = {};
    r.emailLabels = Object.fromEntries(allE.map(e => [e, S.emailLabels.get(e) || emailLabel(e)]));
    allE.forEach(e => { const k = S.rank && S.rank.get(e); if (!k) return; r.emailRank[e] = { s: k.score, pro: k.pro.slice(0, 6), con: k.con.slice(0, 6) }; if (r.emails.includes(e) && !k.noMx && k.score > bestS) { bestS = k.score; bestE = e; } });
    r.bestEmail = bestS >= 30 ? bestE : '';
    if (noMx.length) r.noMx = noMx; // only set when the MX check ran and failed a domain
    const notes = [];
    if (!S.host) {
      r.status = 'Unreachable';
      const errs = S.homeErr || [];
      const status = (errs.find(e => e.status) || {}).status;
      const noAnswer = errs.length && errs.every(e => e.err === 'timeout' || e.err === 'network');
      notes.push(S.blocked ? 'Bot protection detected (the site shows a security check to automated visitors)'
        : S.dnsExists === false ? 'Domain does not exist (no DNS record) - expired or mistyped'
        : !errs.length ? 'Site did not respond'
        : errs.some(e => e.err === 'foreign-redirect') ? 'Site redirected to ' + ((errs.find(e => e.to) || {}).to || 'a different domain') + ' (parked / unrelated domain)'
        : errs.some(e => e.err === 'redirect') ? 'Redirect blocked for safety; open the source page directly'
        : status === 403 || status === 401 ? `Access refused (HTTP ${status}) - the site blocks automated visitors or visitors from your country`
        : status === 404 || status === 410 ? `No website at this address (HTTP ${status}) - the host exists but has no homepage`
        : status >= 500 ? `Server error (HTTP ${status}) - down or refusing visitors from your country; try again later`
        : status ? 'HTTP ' + status
        : S.dnsExists === true && errs.some(e => e.err === 'timeout') ? 'Domain exists but the site does not answer from your network (timed out) - usually the site accepts visitors from its own country only' + vpnHint(S.domain)
        : S.dnsExists === true && noAnswer ? 'Domain exists but the connection was refused or the secure (SSL) connection failed - the site may be broken, or block your network' + vpnHint(S.domain)
        : errs.some(e => e.err === 'timeout') ? 'Timed out - the site did not answer (down, or it blocks visitors from your country)' + vpnHint(S.domain)
        : 'Connection failed (DNS / SSL / offline)');
      if (r.scanErrors.length) notes.push('Scan errors: ' + r.scanErrors.join('; '));
      r.notes = notes.join(' · ');
      return r;
    }
    const main = r.emails.length || r.phones.length || r.whatsapp.length, low = r.emailsLow.length || r.phonesLow.length;
    Object.assign(r, formResult(S));
    r.status = statusOf(r);
    if (S.movedTo) notes.push('Site redirects to ' + S.movedTo + ' (scanned there)');
    const unrelated = (S.skippedEmails || []).length - (S.extraEmails || 0);
    if (unrelated > 0) notes.push(`${unrelated} unrelated email(s) skipped (other people / organisations, not the site's contact)`);
    if (S.extraEmails) notes.push(`${S.extraEmails} more staff email(s) on the site not shown (top ${MAX_SHOWN} kept)`);
    if (S.blocked) notes.push('Bot protection detected');
    if (S.foreignRedirects) notes.push(`${S.foreignRedirects} redirect(s) to another domain were ignored`);
    if (r.rendered) notes.push('Read with browser');
    if (S.dynMail && S.dynMail.size && !S.rendered && !siteEmailKnown(S))
      notes.push('The site\'s email link is filled in by JavaScript (' + [...S.dynMail][0] + ') - use Smart / Deep mode to read it, or open the page');
    if (S.budgetStopReason) notes.push(`Scan stopped at the ${S.budgetStopReason}; unvisited pages may contain additional results`);
    if (S.unsafeBlocked) notes.push(`${S.unsafeBlocked} non-public URL(s) blocked for safety`);
    if (!main && low) notes.push('Only low-confidence contacts');
    if (noMx.length) notes.push('No mail server: ' + noMx.join(', '));
    if (r.status === 'Partial') {
      const got = [r.contactPage && 'contact page', SOC_KEYS.some(k => r[k]) && 'social links', r.address && 'address'].filter(Boolean);
      notes.push('No email, phone or form found - only ' + got.join(' / '));
    }
    if (!S.contact) notes.push('No dedicated contact page found');
    else if (S.extContact) notes.push(`Contact page is on ${S.extContact.host} (the homepage's "Contact" link goes there)`);
    if (S.redirectBlocked) notes.push(`${S.redirectBlocked} redirect(s) blocked for safety; open the page directly`);
    // nothing found and part of the site couldn't be read: worth a look by hand
    if (!main && !low && (S.missed.length || S.renderBlocked)) notes.push(S.renderBlocked ? 'Bot protection kept some pages closed - check by hand' : 'Some pages were redirected, too slow or blocked - check by hand');
    if (!main && !low && mode !== 'deep') notes.push('Try Deep mode'); // no email / phone / WhatsApp yet
    if (r.scanErrors.length) notes.push('Scan errors: ' + r.scanErrors.join('; '));
    r.notes = notes.join(' · ');
    return r;
  }

  async function scan(domain, opts = {}) {
    const mode = MODES[opts.mode] ? opts.mode : 'smart', cfg = MODES[mode];
    let scanDomain = domain, startUrl = '';
    if (opts.safeRedirects) {
      if (typeof domain !== 'string' || !/^https?:\/\//i.test(domain.trim())) {
        throw new Error('Safe discovery scans require a complete HTTP(S) page URL.');
      }
      const target = new URL(domain.trim());
      const host = target.hostname.toLowerCase().replace(/\.$/, '');
      if (!/^https?:$/.test(target.protocol) || target.username || target.password || !isSafePublicHost(host)) {
        throw new Error('The discovery page URL must use a public hostname.');
      }
      target.hash = '';
      startUrl = target.href;
      scanDomain = target.hostname.replace(/^www\./i, '');
    }
    const t0 = Date.now(), crawlCtl = new AbortController();
    const S = newState(scanDomain, cfg, anyOf([opts.signal, crawlCtl.signal]));
    S.pageKeywords = normalizePageKeywords(opts.pageKeywords);
    S.startUrl = startUrl;
    S.safeRedirects = opts.safeRedirects === true;
    S.log = opts.log || null; // debug hook used by the benchmark
    const hard = setTimeout(() => crawlCtl.abort(), cfg.budgetMs + 3000); // hard stop for the fetch phase
    try { await crawlFetch(S); } catch (e) { recordScanError(S, 'Crawl', e); } finally { clearTimeout(hard); crawlCtl.abort(); }
    if (opts.render && !(opts.signal && opts.signal.aborted)) {
      try { await renderPass(S, opts.render, opts.signal); } catch (e) { recordScanError(S, 'Browser render', e); }
    }
    // opts.mxCheck: true, or a checker from mxChecker() so a whole run shares one cache
    // Unreachable: ask DNS (same resolver as the email check, so only when that is on) whether the domain exists,
    // to tell a dead domain from a site that refuses or ignores us (often: blocks visitors from other countries)
    // (always, not only with the email check on: "Connection failed" alone does not say whether the domain is dead
    // or the site ignores visitors from the user's country - 36 .bg domains, mostly the latter)
    if (!S.host && !S.blocked && !(opts.signal && opts.signal.aborted) && (opts.mxCheck || opts.dnsCheck !== false)) {
      const mx = opts.mxCheck && opts.mxCheck.check ? opts.mxCheck : sharedMx || (sharedMx = mxChecker());
      if (mx.exists) {
        const bare = String(S.domain).replace(/^www\./i, '');
        try { S.dnsExists = await mx.exists(S.domain) || (bare !== S.domain ? await mx.exists(bare) : false); } catch (e) {}
      }
    }
    if (opts.mxCheck && S.emails.size && !(opts.signal && opts.signal.aborted)) {
      const mx = opts.mxCheck.check ? opts.mxCheck : sharedMx || (sharedMx = mxChecker());
      try { await mxPass(S, mx, opts.signal); } catch (e) { recordScanError(S, 'MX check', e); }
    }
    return finalize(S, Date.now() - t0, mode);
  }

  // Single page, no network: used by the fixture tests
  function extractPage(html, url) {
    const S = newState(new URL(url).hostname.replace(/^www\./, ''), MODES.fast, new AbortController().signal);
    setHost(S, url); S.pages = 1; S.homeKey = ukey(url); // the one page read is the page the user looks at
    const info = extract(html, url, S, false);
    S.contact = null; void info;
    return finalize(S, 0, 'fast');
  }

  // ==========================================================================
  // 10) CHROME RENDERER: one minimized window, heavy resources blocked, event-driven waits
  // ==========================================================================
  function chromeRenderer(maxTabs = 3) {
    if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.scripting || !chrome.windows) return null;
    let winP = null, active = 0, ruleSeq = 1000 + Math.floor(Math.random() * 100000);
    const queue = [];
    const acquire = () => (active < maxTabs ? (active++, Promise.resolve()) : new Promise(r => queue.push(r)));
    const release = () => { const n = queue.shift(); if (n) n(); else active--; };
    const win = () => winP || (winP = chrome.windows.create({ url: 'about:blank', state: 'minimized', focused: false }).then(w => w.id).catch(() => -1));
    const dnr = chrome.declarativeNetRequest && chrome.declarativeNetRequest.updateSessionRules ? chrome.declarativeNetRequest : null;

    async function blockHeavy(tabId) {
      if (!dnr) return 0;
      const id = ++ruleSeq;
      try {
        await dnr.updateSessionRules({ removeRuleIds: [id], addRules: [{ id, priority: 1, action: { type: 'block' }, condition: { tabIds: [tabId], resourceTypes: ['image', 'media', 'font'] } }] });
        return id;
      } catch (e) { return 0; }
    }
    function waitLoad(tabId, timeout, signal) {
      return new Promise(resolve => {
        let saw = false;
        const fn = (id, info) => {
          if (id !== tabId) return;
          if (info.status === 'loading') saw = true;
          else if (info.status === 'complete' && saw) finish(true);
        };
        const onAbort = () => finish(false);
        const t = setTimeout(() => finish(false), timeout);
        function finish(v) { clearTimeout(t); chrome.tabs.onUpdated.removeListener(fn); if (signal) signal.removeEventListener('abort', onAbort); resolve(v); }
        chrome.tabs.onUpdated.addListener(fn);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    async function render(url, { signal, timeout = 15000 } = {}) {
      await acquire();
      let tab = null, rule = 0;
      try {
        if (signal && signal.aborted) return null;
        const wid = await win();
        if (wid <= 0) return null;
        // the ACTIVE tab of the tool's own minimized window: a page in a background tab is "hidden", and bot checks
        // (Azure's on www.properstar.in, tested in Chrome 158) never finish there - the active tab passes in ~5 s
        tab = await chrome.tabs.create({ url: 'about:blank', active: true, windowId: wid });
        if (!tab) return null;
        rule = await blockHeavy(tab.id);
        const loaded = waitLoad(tab.id, timeout, signal);
        await chrome.tabs.update(tab.id, { url });
        await loaded; // on timeout we still read whatever has rendered
        if (signal && signal.aborted) return null;
        // A bot check ("Just a moment…", Imunify, Sucuri, SiteGround …) lets a real browser through by itself
        // in a few seconds, then shows the site: wait for that (up to 15 s) instead of reading the check page.
        // Asked by polling, so a reload in between can't be missed; mid-navigation counts as "still checking".
        const until = Date.now() + 15000;
        while (Date.now() < until && !(signal && signal.aborted)) {
          let checking = true;
          try {
            const [c] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: pageIsCheck, args: [CH_TITLE.source, CH_200.source] });
            checking = !!(c && c.result);
          } catch (e) { /* the page is changing */ }
          if (!checking) break;
          // several pages render at once in this window: the one still at a bot check is brought to the front
          await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
          await sleep(1000);
        }
        if (signal && signal.aborted) return null;
        const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: pageGrab });
        return r && r.result && r.result.html ? r.result : null;
      } catch (e) {
        return null;
      } finally {
        if (tab) await chrome.tabs.remove(tab.id).catch(() => {});
        if (rule && dnr) await dnr.updateSessionRules({ removeRuleIds: [rule] }).catch(() => {});
        release();
      }
    }
    async function close() {
      if (!winP) return;
      const id = await winP;
      winP = null;
      if (id > 0) await chrome.windows.remove(id).catch(() => {});
    }
    return { render, close };
  }

  // Runs inside the rendered page: is it (still) a bot check? The same test isBlocked() makes of a page that
  // answered (a check page is small). Must be self-contained (the patterns come as args).
  function pageIsCheck(title, body) {
    if (document.readyState === 'loading') return true;
    const html = document.documentElement ? document.documentElement.outerHTML : '';
    if (html.length < 60000 && new RegExp(title, 'i').test('<title>' + document.title + '<')) return true;
    return html.length < 30000 && new RegExp(body, 'i').test(html);
  }

  // Runs inside the rendered page. Must be self-contained.
  async function pageGrab() {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    let last = -1;
    for (let i = 0; i < 4; i++) {
      const n = document.body ? document.body.innerText.length : 0;
      if (n === last && n > 200) break;
      last = n;
      await wait(500);
    }
    // Click "show phone / reveal email" buttons, found via text nodes (cheap even on huge pages)
    if (document.body) {
      const re = /(show|reveal|view|click to|see).{0,14}(phone|number|email|e-mail|contact|mobile)/i;
      const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let n, clicks = 0;
      while ((n = tw.nextNode()) && clicks < 10) {
        const t = n.data.trim();
        if (t.length && t.length < 40 && re.test(t)) {
          const el = n.parentElement && n.parentElement.closest('button,a,[role=button],[onclick],span,div');
          if (el) { try { el.click(); clicks++; } catch (e) {} }
        }
      }
      window.scrollTo(0, document.body.scrollHeight);
      await wait(700);
    }
    const extra = [];
    const walk = root => root.querySelectorAll('*').forEach(e => { if (e.shadowRoot) { extra.push(e.shadowRoot.innerHTML); walk(e.shadowRoot); } });
    walk(document);
    document.querySelectorAll('iframe').forEach(f => { try { extra.push(f.contentDocument.documentElement.outerHTML); } catch (e) {} });
    return { html: document.documentElement.outerHTML + '<div>' + extra.join('') + '</div>', url: location.href };
  }

  return { scan, extractPage, isBlocked, score, MODES, WORKERS, SOC_KEYS, hasContacts, hasLinks, statusOf, chromeRenderer, mxChecker, setFetch, version: '3.8.24' };
})();
