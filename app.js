/* ==========================================================================
   CONTACT DETAILS FINDER PRO - UI CONTROLLER
   The crawler/extractors live in engine.js (CDF); this file only drives the page.
   ========================================================================== */

const $ = i => document.getElementById(i);
let results = [], stopFlag = false, runCtl = null;
let cur = null; // the run on screen: { id, domains, mode, rows }
let domainRunning = false, opportunityRunning = false, opportunityCtl = null, opportunityTabId = null;
let opportunityRecords = [];
const MAX_OPPORTUNITY_QUERIES = 100;
const MAX_SERP_PAGES = 10;
const GOOGLE_RESULTS_PER_PAGE = 10;
const GOOGLE_VERIFICATION_WAIT_MS = 5 * 60 * 1000;
const GOOGLE_PAGE_TIMEOUT_MS = 30000;
const MAX_QUERY_RETRIES = 2;                 // extra attempts for a query that hit a transient error
const GOOGLE_PAGE_PAUSE_MS = [2000, 4500];   // pause between result pages (randomised: fewer captchas than a fixed 0.9 s)
const GOOGLE_QUERY_PAUSE_MS = [4000, 8000];  // pause between queries
const GOOGLE_RETRY_PAUSE_MS = [5000, 9000];
const OPPORTUNITY_EXCLUSIONS_KEY = 'cdf_opportunity_excluded_domains_v1';
const DEFAULT_OPPORTUNITY_EXCLUDED_DOMAINS = [
  'google.com', 'googleusercontent.com', 'youtube.com', 'youtu.be', 'facebook.com', 'instagram.com',
  'linkedin.com', 'pinterest.com', 'tiktok.com', 'twitter.com', 'x.com', 'reddit.com',
  'freelancer.com', 'medium.com', 'peopleperhour.com', 'amazon.com', 'amazon.ca', 'amazon.co.uk',
  'amazon.de', 'amazon.fr', 'amazon.it', 'amazon.es', 'amazon.co.jp', 'amazon.com.au', 'amazon.in',
  'amazon.com.br', 'amazon.com.mx', 'amazon.nl', 'amazon.sg', 'amazon.ae', 'amazon.sa', 'amazon.se',
  'amazon.pl', 'amazon.com.tr', 'flipkart.com', 'upwork.com', 'fiverr.com', 'quora.com'
];
const jitter = range => range[0] + Math.random() * (range[1] - range[0]);

function selectTool(tool) {
  document.querySelectorAll('[data-tool-panel]').forEach(panel => {
    panel.classList.toggle('tool-panel-hidden', panel.dataset.toolPanel !== tool);
  });
  $('tool-domain-scanner').setAttribute('aria-pressed', String(tool === 'domains'));
  $('tool-opportunity-finder').setAttribute('aria-pressed', String(tool === 'opportunities'));
}

function updateToolSelectorDisabled() {
  const disabled = domainRunning || opportunityRunning;
  $('tool-domain-scanner').disabled = disabled;
  $('tool-opportunity-finder').disabled = disabled;
}

const SOCL = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  linkedin: 'LinkedIn',
  twitter: 'X / Twitter',
  youtube: 'YouTube',
  tiktok: 'TikTok',
  telegram: 'Telegram',
  pinterest: 'Pinterest',
  threads: 'Threads'
};

// norm() = the matching key (www. dropped, so www.acme.com and acme.com are one site);
// hostOf() = the domain exactly as typed, www. kept: that is what the scan and the results show.
const hostOf = s => String(s).trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[\/?#\s,;]/)[0].replace(/:\d+$/, '').replace(/\.$/, '');
const norm = s => hostOf(s).replace(/^www\./, '');
const has = x => x && x.status === 'Found';
const isHttp = u => /^https?:\/\//i.test(u || '');
const RESULT_EDITS_KEY = 'cdf_result_edits_v1';
const CUSTOMIZATION_KEY = 'cdf_customization_v1';
const EXPORT_COLUMNS_KEY = 'cdf_export_columns_v1';
let userEdits = loadResultEdits();
let activeDataFilters = [];
let effectiveCache = new WeakMap();
const EXPORT_COLUMN_FIELDS = {
  domain: ['Domain'],
  status: ['Status'],
  'best-email': ['Best email'],
  emails: ['Emails'],
  'keyword-emails': ['Guest-post keyword-matched emails'],
  'keyword-evidence': ['Guest-post keyword evidence'],
  'email-labels': ['Email labels'],
  phones: ['Phones'],
  whatsapp: ['WhatsApp'],
  'low-emails': ['Other emails (low confidence)'],
  'low-phones': ['Other phones (low confidence)'],
  social: ['Facebook', 'Instagram', 'LinkedIn', 'Twitter/X', 'YouTube', 'TikTok', 'Telegram', 'Pinterest', 'Threads'],
  'contact-page': ['Contact page'],
  'contact-form': ['Contact form'],
  'contact-form-link': ['Contact form link'],
  address: ['Address'],
  notes: ['Notes'],
  pages: ['Pages scanned']
};
const EXPORT_COLUMN_DEFAULTS = Object.keys(EXPORT_COLUMN_FIELDS).reduce((defaults, key) => {
  defaults[key] = key === 'domain';
  return defaults;
}, {});
let exportColumns = loadExportColumns();
const CUSTOMIZATION_DEFAULTS = {
  opportunity: true, 'verify-mx': true, sample: true, upload: true, 'clear-input': true,
  'clear-all': true, exports: true, retry: true, theme: true, 'email-actions': true,
  'column-form': true, 'column-social': true,
  'column-phones': true, 'column-whatsapp': true, 'column-contact-page': true, 'column-address': true,
  'column-notes': true
};
let customization = loadCustomization();
let opportunityExcludedDomains = loadOpportunityExcludedDomains();
const blank = (d, status) => ({
  domain: d, status, emails: [], emailsLow: [], phones: [], phonesLow: [], whatsapp: [], contactPage: '', formStatus: '', formUrl: '', formNote: '', address: '', notes: '', pages: 0,
  facebook: '', instagram: '', linkedin: '', twitter: '', youtube: '', tiktok: '', telegram: '', pinterest: '', threads: ''
});

function normalizeExcludedDomain(value) {
  const input = String(value).trim();
  if (!input) return '';
  let url;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : 'https://' + input); }
  catch (error) { throw new Error(`Invalid domain: ${input}`); }
  const hostname = url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (url.username || url.password || url.port || hostname.length > 253 ||
    !hostname.includes('.') || hostname.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))) {
    throw new Error(`Invalid domain: ${input}`);
  }
  return hostname;
}

function loadOpportunityExcludedDomains() {
  let saved;
  try { saved = localStorage.getItem(OPPORTUNITY_EXCLUSIONS_KEY); }
  catch (error) {
    setTimeout(() => toast('Could not access saved domain exclusions: ' + error.message, true), 0);
    return DEFAULT_OPPORTUNITY_EXCLUDED_DOMAINS.slice();
  }
  if (!saved) return DEFAULT_OPPORTUNITY_EXCLUDED_DOMAINS.slice();
  try {
    const parsed = JSON.parse(saved);
    if (!Array.isArray(parsed) || parsed.some(domain => typeof domain !== 'string')) {
      throw new Error('Invalid saved domain-exclusion list');
    }
    return [...new Set(parsed.map(normalizeExcludedDomain).filter(Boolean))];
  } catch (error) {
    setTimeout(() => toast('Saved domain exclusions could not be read: ' + error.message, true), 0);
    return DEFAULT_OPPORTUNITY_EXCLUDED_DOMAINS.slice();
  }
}

function saveExcludedDomains() {
  let next;
  try {
    next = [...new Set($('excluded-domains').value.split(/\r?\n/).map(normalizeExcludedDomain).filter(Boolean))];
  } catch (error) {
    toast(error.message, true);
    return false;
  }
  try { localStorage.setItem(OPPORTUNITY_EXCLUSIONS_KEY, JSON.stringify(next)); }
  catch (error) {
    toast('Could not save domain exclusions: ' + error.message, true);
    return false;
  }
  opportunityExcludedDomains = next;
  $('excluded-domains').value = next.join('\n');
  $('domains').oninput();
  toast(`Saved ${next.length} excluded ${next.length === 1 ? 'domain' : 'domains'}`);
  return true;
}

function isDomainExcluded(domain, exclusions = opportunityExcludedDomains) {
  const hostname = norm(domain);
  return exclusions.some(excluded => hostname === excluded || hostname.endsWith('.' + excluded));
}

function loadResultEdits() {
  let saved;
  try {
    saved = localStorage.getItem(RESULT_EDITS_KEY);
  } catch (error) {
    setTimeout(() => toast('Could not access saved result edits: ' + error.message, true), 0);
    return {};
  }
  if (!saved) return {};
  try {
    const parsed = JSON.parse(saved);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid saved edit data');
    Object.keys(parsed).forEach(domain => {
      const edit = parsed[domain];
      if (!edit || typeof edit !== 'object' || Array.isArray(edit) ||
        (edit.removedEmails !== undefined && !Array.isArray(edit.removedEmails)) ||
        (edit.addedEmails !== undefined && !Array.isArray(edit.addedEmails))) {
        throw new Error('Invalid saved edit data for ' + domain);
      }
      if ((edit.removedEmails || []).some(email => typeof email !== 'string') ||
        (edit.addedEmails || []).some(entry => typeof entry !== 'string' &&
          (!entry || typeof entry !== 'object' || typeof entry.email !== 'string' ||
            (entry.sourceUrl !== undefined && typeof entry.sourceUrl !== 'string')))) {
        throw new Error('Invalid saved email edit for ' + domain);
      }
    });
    return parsed;
  } catch (error) {
    setTimeout(() => toast('Saved result edits could not be read: ' + error.message, true), 0);
    return {};
  }
}

function saveResultEdits(next) {
  try {
    localStorage.setItem(RESULT_EDITS_KEY, JSON.stringify(next));
  } catch (error) {
    toast('Could not save result edit: ' + error.message, true);
    return false;
  }
  userEdits = next;
  effectiveCache = new WeakMap();
  return true;
}

function loadExportColumns() {
  try {
    const saved = localStorage.getItem(EXPORT_COLUMNS_KEY);
    if (!saved) return Object.assign({}, EXPORT_COLUMN_DEFAULTS);
    const parsed = JSON.parse(saved);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid export-column settings');
    const columns = Object.assign({}, EXPORT_COLUMN_DEFAULTS);
    Object.keys(columns).forEach(key => {
      if (typeof parsed[key] === 'boolean') columns[key] = parsed[key];
    });
    columns.domain = true;
    return columns;
  } catch (error) {
    setTimeout(() => toast('Saved export-column settings could not be read: ' + error.message, true), 0);
    return Object.assign({}, EXPORT_COLUMN_DEFAULTS);
  }
}

function saveExportColumns(next) {
  const columns = Object.assign({}, next, { domain: true });
  try {
    localStorage.setItem(EXPORT_COLUMNS_KEY, JSON.stringify(columns));
  } catch (error) {
    toast('Could not save export-column settings: ' + error.message, true);
    return false;
  }
  exportColumns = columns;
  updateExportColumnLabel();
  return true;
}

function updateExportColumnLabel() {
  const selected = Object.keys(EXPORT_COLUMN_FIELDS).filter(key => exportColumns[key] !== false).length;
  const total = Object.keys(EXPORT_COLUMN_FIELDS).length;
  $('export-column-trigger').textContent = selected === total ? 'Export columns (all)' : `Export columns (${selected}/${total})`;
}

function loadCustomization() {
  try {
    const saved = localStorage.getItem(CUSTOMIZATION_KEY);
    if (!saved) return Object.assign({}, CUSTOMIZATION_DEFAULTS);
    const parsed = JSON.parse(saved);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid customization settings');
    return Object.assign({}, CUSTOMIZATION_DEFAULTS, parsed);
  } catch (error) {
    setTimeout(() => toast('Saved customization settings could not be read: ' + error.message, true), 0);
    return Object.assign({}, CUSTOMIZATION_DEFAULTS);
  }
}

function applyCustomization() {
  const root = document.documentElement;
  Object.keys(CUSTOMIZATION_DEFAULTS).forEach(key => {
    const enabled = customization[key] !== false;
    const className = key.indexOf('column-') === 0
      ? 'hide-' + key
      : 'hide-feature-' + key;
    root.classList.toggle(className, !enabled);
    const input = document.querySelector(`[data-custom-setting="${key}"]`);
    if (input) input.checked = enabled;
  });
  if (customization.opportunity === false && document.querySelector('[data-tool-panel="opportunities"]:not(.tool-panel-hidden)')) {
    selectTool('domains');
  }
}

function saveCustomization(key, enabled) {
  const next = Object.assign({}, customization, { [key]: enabled });
  try {
    localStorage.setItem(CUSTOMIZATION_KEY, JSON.stringify(next));
  } catch (error) {
    toast('Could not save customization: ' + error.message, true);
    return false;
  }
  customization = next;
  applyCustomization();
  return true;
}

function resultEditFor(domain) {
  return userEdits[norm(domain)] || {};
}

function effectiveResult(raw) {
  if (!raw) return null;
  const cached = effectiveCache.get(raw);
  if (cached) return cached;
  const r = Object.assign({}, raw);
  ['emails', 'emailsLow', 'phones', 'phonesLow', 'whatsapp', 'keywordEmails', 'noMx'].forEach(key => {
    r[key] = Array.isArray(raw[key]) ? raw[key].slice() : [];
  });
  ['emailLabels', 'emailRank', 'emailEvidence', 'keywordEmailEvidence', 'keywordUrlPages', 'sources'].forEach(key => {
    r[key] = Object.assign({}, raw[key] || {});
  });
  // Results scanned before v3.8.12 marked keyword emails by a keyword in a page URL or anywhere on a page (a footer
  // email on every "guest post" page turned green). They are shown without keyword marking; a rescan marks them by
  // the guest-post page rule.
  if (raw.keywordRule !== 2) { r.keywordEmails = []; r.keywordEmailEvidence = {}; }
  const edit = resultEditFor(raw.domain);
  r.deleted = !!edit.deleted;
  const removed = new Set((edit.removedEmails || []).map(email => String(email).toLowerCase()));
  r.emails = r.emails.filter(email => !removed.has(email.toLowerCase()));
  r.emailsLow = r.emailsLow.filter(email => !removed.has(email.toLowerCase()));
  [r.emailLabels, r.emailRank, r.emailEvidence, r.keywordEmailEvidence, r.keywordUrlPages, r.sources].forEach(map => {
    Object.keys(map).forEach(key => {
      if (removed.has(key.toLowerCase().replace(/^email\|/, ''))) delete map[key];
    });
  });
  r.keywordEmails = r.keywordEmails.filter(email => !removed.has(email.toLowerCase()));

  r.manualEmails = [];
  (edit.addedEmails || []).forEach(entry => {
    const email = typeof entry === 'string' ? entry : entry && typeof entry.email === 'string' ? entry.email : '';
    if (!email || removed.has(email.toLowerCase())) return;
    const existing = r.emails.concat(r.emailsLow).some(value => value.toLowerCase() === email.toLowerCase());
    if (existing) return;
    const sourceUrl = typeof entry === 'string' || !entry ? '' : (entry.sourceUrl || '');
    r.emails.push(email);
    r.manualEmails.push(email);
    r.emailLabels[email] = 'Manually added by user';
    r.emailEvidence[email] = sourceUrl ? [{ url: sourceUrl, kinds: ['Manually added by user'] }] : [];
    r.sources['email|' + email] = sourceUrl ? [sourceUrl] : [];
  });

  if (!['Unreachable', 'Stopped', 'Queued', 'Scanning'].includes(r.status)) r.status = CDF.statusOf(r);
  if (!r.emails.concat(r.emailsLow).includes(r.bestEmail)) {
    const ranked = r.emails.concat(r.emailsLow).find(email => r.emailRank[email]);
    r.bestEmail = ranked || r.emails[0] || r.emailsLow[0] || '';
  }
  effectiveCache.set(raw, r);
  return r;
}

function updateDomainEdit(domain, update) {
  const next = JSON.parse(JSON.stringify(userEdits));
  const key = norm(domain);
  const edit = next[key] || { removedEmails: [], addedEmails: [] };
  update(edit);
  edit.removedEmails = [...new Set((edit.removedEmails || []).map(email => String(email).toLowerCase()))];
  if (!edit.removedEmails.length && !(edit.addedEmails || []).length && !edit.deleted) delete next[key];
  else next[key] = edit;
  return saveResultEdits(next);
}

// ---- Crash-safe progress (IndexedDB) ----
// Keeps the last run: 'meta' has { id, domains, mode, pageKeywords, startedAt }, 'results' has finished rows keyed by list index.
// Results are buffered and written in batches, so a 5,000-domain run costs ~50 transactions, not 5,000.
const store = (() => {
  let db = null, dbP = null, pending = new Map(), timer = null, owner = null;
  const RUN_KEY = 'cdf_run'; // id of the run that owns the store; sync, so flush() can check it while the page unloads
  const open = () => dbP || (dbP = new Promise((res, rej) => {
    const q = indexedDB.open('cdf', 1);
    q.onupgradeneeded = () => { q.result.createObjectStore('meta'); q.result.createObjectStore('results'); };
    q.onsuccess = () => res(db = q.result);
    q.onerror = () => rej(q.error);
  }).catch(() => null)); // storage blocked: scans still run, they just aren't saved
  const done = tx => new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = tx.onabort = () => rej(tx.error); });
  const get = q => new Promise((res, rej) => { q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });

  async function start(meta) {
    clearTimeout(timer); timer = null; pending.clear(); owner = meta.id;
    localStorage.setItem(RUN_KEY, meta.id);
    if (!(await open())) return;
    const tx = db.transaction(['meta', 'results'], 'readwrite');
    tx.objectStore('results').clear();
    tx.objectStore('meta').put(meta, 'run');
    await done(tx).catch(() => {});
  }

  // Fully synchronous up to commit(), so a flush from 'pagehide' still lands when the tab closes
  function flush() {
    clearTimeout(timer); timer = null;
    if (!pending.size || !db) return Promise.resolve();
    const batch = pending;
    pending = new Map();
    if (localStorage.getItem(RUN_KEY) !== owner) return Promise.resolve(); // another tab started its own run since
    const tx = db.transaction('results', 'readwrite'), rs = tx.objectStore('results');
    batch.forEach((r, k) => rs.put(r, k));
    if (tx.commit) tx.commit();
    return done(tx).catch(() => {});
  }

  function put(k, r) {
    pending.set(k, r);
    if (pending.size >= 100) flush();
    else if (!timer) timer = setTimeout(flush, 1500);
  }

  async function load() {
    if (!(await open())) return null;
    const tx = db.transaction(['meta', 'results'], 'readonly');
    const [meta, keys, vals] = await Promise.all([
      get(tx.objectStore('meta').get('run')),
      get(tx.objectStore('results').getAllKeys()),
      get(tx.objectStore('results').getAll())
    ]);
    if (!meta) return null;
    owner = meta.id;
    localStorage.setItem(RUN_KEY, meta.id);
    const rs = [];
    keys.forEach((k, j) => { rs[k] = vals[j]; });
    return { meta, results: rs };
  }

  async function discard() {
    clearTimeout(timer); timer = null; pending.clear(); owner = null;
    localStorage.removeItem(RUN_KEY);
    if (!(await open())) return;
    const tx = db.transaction(['meta', 'results'], 'readwrite');
    tx.objectStore('meta').clear();
    tx.objectStore('results').clear();
    await done(tx).catch(() => {});
  }

  return { start, put, flush, load, discard };
})();

// ---- UI Controller & Micro-Interactions ----

function parseList() {
  const out = new Map(); // key (no www.) -> domain as typed; the first spelling wins
  $('domains').value.split(/\n/).map(line => hostOf(line.replace(/["'`]/g, ''))).forEach(d => {
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) && !out.has(norm(d))) out.set(norm(d), d);
  });
  return [...out.values()];
}

// warn = true shows an amber alert icon instead of the green check
let toastTimer = null;
function toast(m, warn = false) {
  const t = $('toast'), tt = $('toast-text');
  if (tt) tt.textContent = m; else t.textContent = m;
  t.classList.toggle('warn', warn);
  t.classList.add('on');
  clearTimeout(toastTimer); // a new toast gets its full time instead of vanishing with the old one's timer
  toastTimer = setTimeout(() => t.classList.remove('on'), warn ? 2600 : 1600);
}

// Copy chip with inline feedback + global toast
function createCopyChip(val, type = 'text') {
  const s = document.createElement('span');
  s.className = 'chip' + (type === 'wa' ? ' chip-wa' : '');
  s.title = 'Click to copy: ' + val;

  let iconSvg = '';
  if (type === 'email') {
    iconSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path><polyline points="22,6 12,13 2,6"></polyline></svg>`;
  } else if (type === 'phone') {
    iconSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path></svg>`;
  } else if (type === 'wa') {
    iconSvg = `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"/></svg>`;
  }

  // Icon markup is ours; the value comes from a scraped page, so it only ever goes in as text
  s.innerHTML = iconSvg;
  const t = document.createElement('span');
  t.textContent = val;
  s.appendChild(t);
  s.onclick = e => {
    e.stopPropagation();
    navigator.clipboard.writeText(val).then(() => toast(`Copied: ${val}`), () => toast('Clipboard access is unavailable', true));
  };
  return s;
}

// noMx: email domains the MX check found without a mail server (their emails are in `low`)
function chips(td, arr, type = 'text', low = [], noMx = []) {
  td.textContent = '';
  arr.forEach(v => td.appendChild(createCopyChip(v, type)));
  low.forEach(v => {
    const c = createCopyChip(v, type);
    const dead = noMx.includes(v.slice(v.indexOf('@') + 1));
    c.classList.add('chip-low');
    c.classList.toggle('chip-nomx', dead);
    c.title = (dead ? 'No mail server for this domain (MX check)' : 'Low confidence (found in page text)') + ' · click to copy: ' + v;
    td.appendChild(c);
  });
}

function emailLabelFor(r, email) {
  return r.emailLabels && r.emailLabels[email] || 'Purpose not stated on page';
}

function lowEmailNote(r, email) {
  const notes = [];
  const dead = (r.noMx || []).includes(email.slice(email.indexOf('@') + 1));
  const rank = r.emailRank && r.emailRank[email];
  if (dead) notes.push('No mail server for this domain (MX check)');
  if (rank && (rank.con || []).includes('Only found in structured metadata (not visible in page text)')) {
    notes.push('Only found in structured metadata (not visible in page text)');
  } else if (!dead) {
    notes.push('Low confidence (plain page text only; not independently verified)');
  }
  return notes.join(' · ');
}

function makeRemoveIcon() {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', 'M4 4l8 8M12 4 4 12');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.8');
  path.setAttribute('stroke-linecap', 'round');
  svg.appendChild(path);
  return svg;
}

function emailChips(td, r) {
  td.textContent = '';
  const add = (email, low) => {
    const item = document.createElement('div');
    item.className = 'email-entry';
    const chip = createCopyChip(email, 'email');
    if (low) {
      chip.classList.add('chip-low');
      chip.classList.toggle('chip-nomx', (r.noMx || []).includes(email.slice(email.indexOf('@') + 1)));
      chip.title = lowEmailNote(r, email) + ' · click to copy: ' + email;
    }
    const line = document.createElement('div');
    line.className = 'email-line';
    line.appendChild(chip);
    const info = document.createElement('button');
    info.type = 'button';
    info.className = 'info-btn';
    info.textContent = '?';
    info.setAttribute('aria-label', 'Why this email? Show details for ' + email);
    line.appendChild(info);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'email-edit-btn remove-email-btn';
    remove.dataset.email = email;
    remove.appendChild(makeRemoveIcon());
    remove.disabled = domainRunning;
    remove.title = 'Remove this email from results';
    remove.setAttribute('aria-label', 'Remove ' + email);
    line.appendChild(remove);
    item.appendChild(line);
    const label = document.createElement('span');
    label.className = 'email-label';
    label.textContent = emailLabelFor(r, email);
    item.appendChild(label);
    td.appendChild(item);
  };
  // Order: Best email, then emails on a guest-post page by its title / heading (dark green), then by its content
  // (light green), then the rest; low-confidence ones after main ones within each group. Stable within a group.
  const group = email => email === r.bestEmail ? 0
    : { title: 1, content: 2 }[keywordEmailMatchType(r, email)] || 3;
  (r.emails || []).map(email => [email, false]).concat((r.emailsLow || []).map(email => [email, true]))
    .map((x, i) => [x, group(x[0]) * 2 + (x[1] ? 1 : 0), i])
    .sort((a, b) => a[1] - b[1] || a[2] - b[2])
    .forEach(([[email, low]]) => add(email, low));
  const addEmail = document.createElement('button');
  addEmail.type = 'button';
  addEmail.className = 'email-edit-btn add-email-btn';
  addEmail.textContent = '+ Add email';
  addEmail.disabled = domainRunning;
  addEmail.title = 'Add a contact email you found manually';
  td.appendChild(addEmail);
}

// Glowing status badges
function pill(td, status) {
  td.textContent = '';
  const s = document.createElement('span');
  const clsMap = { 'Found': 'ok', 'Partial': 'part', 'No contacts': 'no', 'Unreachable': 'bad', 'Scanning': 'run', 'Queued': 'queue', 'Stopped': 'queue' };
  const cls = clsMap[status] || 'run';
  s.className = 'pill ' + cls;
  s.innerHTML = '<span class="pill-dot"></span>';
  const t = document.createElement('span');
  t.textContent = status;
  s.appendChild(t);
  td.appendChild(s);
}

// Social media official SVG icon set
const SOCIAL_ICONS = {
  facebook: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>`,
  instagram: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z"/></svg>`,
  linkedin: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 0h-14c-2.761 0-5 2.239-5 5v14c0 2.761 2.239 5 5 5h14c2.762 0 5-2.239 5-5v-14c0-2.761-2.238-5-5-5zm-11 19h-3v-11h3v11zm-1.5-12.268c-.966 0-1.75-.79-1.75-1.764s.784-1.764 1.75-1.764 1.75.79 1.75 1.764-.783 1.764-1.75 1.764zm13.5 12.268h-3v-5.604c0-3.368-4-3.113-4 0v5.604h-3v-11h3v1.765c1.396-2.586 7-2.777 7 2.476v6.759z"/></svg>`,
  twitter: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>`,
  youtube: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>`,
  tiktok: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.97v7.54c.03 2.1-.64 4.28-1.99 5.88-1.57 1.87-3.95 2.87-6.39 2.7-2.34-.14-4.57-1.37-5.82-3.34-1.38-2.13-1.54-4.94-.42-7.22 1.09-2.22 3.37-3.73 5.84-3.88.58-.04 1.17-.02 1.75.06v4.13c-.45-.14-.94-.17-1.42-.12-1.19.1-2.28.85-2.76 1.94-.47 1.04-.32 2.33.37 3.23.68.9 1.84 1.37 2.97 1.25 1.14-.1 2.13-.89 2.51-1.97.22-.64.29-1.32.29-2.01V.02z"/></svg>`,
  telegram: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.373 0 0 5.373 0 12s5.373 12 12 12 12-5.373 12-12S18.627 0 12 0zm5.894 8.221l-1.97 9.28c-.145.658-.537.818-1.084.508l-3-2.21-1.446 1.394c-.14.18-.357.295-.6.295-.002 0-.003 0-.005 0l.213-3.054 5.56-5.022c.24-.213-.054-.334-.373-.121l-6.869 4.326-2.96-.924c-.643-.204-.657-.643.136-.953l11.57-4.461c.536-.196 1.006.128.832.942z"/></svg>`,
  pinterest: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 0a12 12 0 0 0-4.37 23.17c-.07-.94-.13-2.38.03-3.41l1.17-4.96s-.29-.58-.29-1.44c0-1.35.78-2.36 1.76-2.36.83 0 1.23.62 1.23 1.37 0 .84-.53 2.09-.81 3.25-.23.97.49 1.76 1.44 1.76 1.73 0 3.06-1.82 3.06-4.46 0-2.33-1.68-3.96-4.07-3.96-2.77 0-4.4 2.08-4.4 4.23 0 .84.32 1.73.72 2.22.08.1.09.18.07.28l-.27 1.11c-.04.18-.15.22-.34.13-1.28-.6-2.08-2.46-2.08-3.96 0-3.23 2.35-6.19 6.77-6.19 3.55 0 6.32 2.53 6.32 5.92 0 3.53-2.23 6.37-5.32 6.37-1.04 0-2.02-.54-2.35-1.18l-.64 2.45c-.23.89-.86 2.01-1.28 2.7A12 12 0 1 0 12 0z"/></svg>`,
  threads: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12.186 24h-.007c-3.581-.026-6.336-1.252-8.188-3.644C2.274 18.07 1.5 15.118 1.69 11.597c.307-5.717 4.717-10.334 10.366-10.852 3.197-.294 6.347.747 8.643 2.859 2.247 2.067 3.491 5.034 3.415 8.139-.08 3.253-1.488 6.075-3.864 7.74-2.083 1.46-4.708 2.096-7.59 1.838-2.61-.233-4.72-1.455-5.942-3.44-.816-1.325-1.196-2.898-1.1-4.549.123-2.115.992-3.882 2.513-5.111 1.536-1.24 3.583-1.897 5.92-1.897.636 0 1.288.049 1.938.146 1.488.221 2.808.775 3.924 1.646.06.047.078.13.042.197l-1.03 1.905c-.035.065-.113.093-.182.062-.937-.42-1.97-.687-3.07-.793-.44-.042-.876-.063-1.298-.063-1.63 0-3.041.442-4.08 1.277-.99.797-1.554 1.954-1.637 3.344-.065 1.109.19 2.164.739 3.056.84 1.365 2.302 2.203 4.116 2.365 2.179.195 4.148-.28 5.694-1.375 1.764-1.248 2.809-3.347 2.868-5.76.06-2.457-.92-4.79-2.69-6.398-1.821-1.654-4.298-2.47-6.796-2.238-4.482.417-7.98 4.08-8.223 8.618-.15 2.793.456 5.127 1.802 6.94 1.44 1.94 3.633 2.923 6.52 2.923h.007c2.617 0 4.872-.757 6.702-2.25.068-.055.166-.046.223.02l1.647 1.884c.057.065.049.165-.018.222C18.669 22.99 15.688 24 12.186 24z"/></svg>`
};

function renderSocial(td, r) {
  td.textContent = '';
  const cell = document.createElement('div');
  cell.className = 'social-links-cell';
  let hasAny = false;

  Object.keys(SOCL).forEach(k => {
    const link = r[k];
    if (!isHttp(link)) return;
    hasAny = true;
    const a = document.createElement('a');
    a.href = link;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.className = `social-icon-btn social-${k}`;
    a.title = `${SOCL[k]}: ${link}`;
    a.innerHTML = SOCIAL_ICONS[k] || `<span style="font-size:10px">${k.slice(0,2)}</span>`;
    cell.appendChild(a);
  });

  if (hasAny) td.appendChild(cell);
}

// ---- Hover popup: source pages and extraction evidence for each detail ----
// r.sources comes from the engine ("type|value" -> page URLs). Rows from older saved runs have none and keep their old tooltips.
function setSrc(el, label, value, urls, r, note, copy, prio, evidence) {
  if (!el || ((!urls || !urls.length) && !prio)) return;
  el.dataset.src = JSON.stringify({ label, value, urls: urls || [], cp: r.contactPage || '', note: note || '', copy: !!copy, prio: prio || null, evidence: evidence || [] });
  el.removeAttribute('title'); // the popup replaces the native tooltip, so they never double up
}
// Email priority: highlight the best email of the row, dim the weak ones (r.emailRank comes from the engine)
const prioOf = (r, v) => { const k = r.emailRank && r.emailRank[v]; return k ? { s: k.s, pro: k.pro || [], con: k.con || [], best: v === r.bestEmail } : null; };
// Keyword emails come only from guest-post pages, and only when the email is in the page's own content (not its
// header / footer / menu). 'title': the page's title or main heading is the guest-post invite ("Write for Us") -
// dark green; 'content': the page's text invites guest posts - light green. A keyword in the page URL counts for
// nothing (older saved runs may still carry 'page URL' matches: ignored).
function keywordEmailMatchType(r, email) {
  const sourceUrls = new Set(((r.emailEvidence && r.emailEvidence[email]) || []).map(page => page.url).filter(Boolean));
  if (!sourceUrls.size) return '';
  let titleMatch = false, contentMatch = false;
  ((r.keywordEmailEvidence && r.keywordEmailEvidence[email]) || []).forEach(page => {
    if (!sourceUrls.has(page.url)) return;
    (page.matches || []).forEach(match => {
      if (match.sourceUrl !== page.url) return;
      if (match.matchedIn === 'page title') titleMatch = true;
      else if (match.matchedIn === 'page content') contentMatch = true;
    });
  });
  return titleMatch ? 'title' : contentMatch ? 'content' : '';
}
function markEmailPriority(td, r) {
  td.querySelectorAll('.chip').forEach(c => {
    const matchType = keywordEmailMatchType(r, c.textContent);
    if (matchType) {
      const titleMatch = matchType === 'title';
      c.classList.add(titleMatch ? 'chip-keyword-url-match' : 'chip-keyword-content-match');
      const note = chipNote(c);
      const matchLabel = titleMatch ? 'On a guest-post page - page title / heading (dark green)' : 'On a guest-post page - page content (light green)';
      c.title = [note, matchLabel].filter(Boolean).join(' · ') +
        ' · click to copy: ' + c.textContent;
    }
    const k = r.emailRank && r.emailRank[c.textContent];
    if (!k) return;
    if (c.textContent === r.bestEmail) c.classList.add('chip-best'); // the BEST tag is CSS-only, so the chip text stays the plain email
    else if (k.s < 35) c.classList.add('chip-weak');
  });
}
const chipNote = c => { const t = c.getAttribute('title') || ''; return /^Click to copy/i.test(t) ? '' : t.replace(/\s*·\s*click to copy:.*$/i, ''); };
// The keyword(s) behind a green email, the way the chip colour says it:
// - dark green (a source page's title / heading is the guest-post invite): no keyword list - the keyword is
//   shown on that source page row instead (pageKeywords);
// - light green (a source page's content invites guest posts): at most 2 keywords - one row per keyword, a full
//   phrase ("write for us") before a lone word ("contribute"), the user's keyword order last;
// - not green: nothing.
const MAX_POPUP_KEYWORDS = 2;
function emailKeywordInfo(r, email, sourceUrls) {
  const sources = new Set((sourceUrls || []).map(u => String(u).replace(/\/$/, '')));
  const onSource = u => sources.has(String(u || '').replace(/\/$/, ''));
  const matches = [];
  ((r.keywordEmailEvidence && r.keywordEmailEvidence[email]) || []).forEach(page => {
    (page.matches || []).forEach(m => {
      if (m.keyword && m.sourceUrl === page.url && onSource(page.url)) matches.push({ keyword: m.keyword, where: m.matchedIn || '', url: page.url });
    });
  });
  const type = keywordEmailMatchType(r, email);
  if (type === 'title') return { keywords: [], pageKeywords: matches.filter(m => m.where === 'page title') };
  if (type !== 'content') return { keywords: [], pageKeywords: [] };
  const order = (cur && Array.isArray(cur.pageKeywords) ? cur.pageKeywords : DEFAULT_CONTACT_KEYWORDS).map(k => String(k).toLowerCase());
  const rank = m => (/\s/.test(m.keyword.trim()) ? 0 : 5) + Math.min(4, (order.indexOf(m.keyword.toLowerCase()) + 1 || 40) / 10);
  const seen = new Set(), keywords = [];
  matches.filter(m => m.where === 'page content').sort((a, b) => rank(a) - rank(b)).forEach(m => {
    const k = m.keyword.toLowerCase();
    if (seen.has(k) || keywords.length >= MAX_POPUP_KEYWORDS) return;
    seen.add(k); keywords.push(m);
  });
  return { keywords, pageKeywords: [] };
}
// Source pages: Home, the contact page, the guest-post pages, then the rest
function orderEmailSources(urls, pageKeywords, contactPage) {
  const strip = u => String(u || '').replace(/\/$/, '');
  const kw = new Set((pageKeywords || []).map(k => strip(k.url)));
  const w = u => { try { const p = new URL(u).pathname; if (p === '/') return 0; } catch (e) {} return strip(u) === strip(contactPage) ? 1 : kw.has(strip(u)) ? 2 : 3; };
  return urls.map((u, i) => [u, i]).sort((a, b) => w(a[0]) - w(b[0]) || a[1] - b[1]).map(x => x[0]);
}
// Source pages with a keyword in their address (/guest-posting-services/) where this email sits only in the
// header / footer / menu - the page has no email of its own (engine: r.keywordUrlPages). Not for green emails.
function keywordUrlOnlyPages(r, email, sourceUrls) {
  if (keywordEmailMatchType(r, email)) return [];
  const strip = u => String(u || '').replace(/\/$/, '');
  const sources = new Set((sourceUrls || []).map(strip));
  return ((r.keywordUrlPages && r.keywordUrlPages[email]) || [])
    .filter(p => p && typeof p.url === 'string' && sources.has(strip(p.url)))
    .map(p => ({ url: p.url, keyword: (p.keywords || [])[0] || '', keywords: p.keywords || [] }));
}
// Emails: the details popup opens from the small (?) button next to the email, so the email itself stays a plain click-to-copy chip
function attachEmailInfo(tr, r) {
  const S = r.sources || {};
  tr.cells[2].querySelectorAll('.email-entry').forEach(en => {
    const c = en.querySelector('.chip'), b = en.querySelector('.info-btn');
    if (!c || !b) return;
    const v = c.textContent, evidence = (r.emailEvidence && r.emailEvidence[v]) || [];
    const evidenceUrls = [...new Set(evidence.map(page => page.url).filter(Boolean))];
    const urls = evidenceUrls.length ? evidenceUrls : (S['email|' + v] || []);
    const prio = prioOf(r, v);
    const note = urls.length ? '' : 'No source page URL available.';
    const { keywords, pageKeywords } = emailKeywordInfo(r, v, urls);
    // blue (?): pages with a keyword in their address show this email only in their header / footer (not for a
    // green email - its guest-post page already says more)
    const kwUrlPages = keywordUrlOnlyPages(r, v, urls);
    b.classList.toggle('info-btn-kwurl', kwUrlPages.length > 0);
    b.dataset.src = JSON.stringify({ label: 'Email', value: v, urls: orderEmailSources(urls, pageKeywords.concat(kwUrlPages), r.contactPage), cp: r.contactPage || '', note, copy: false, prio, evidence, keywords, pageKeywords, kwUrlPages });
    b.setAttribute('aria-label', (kwUrlPages.length ? 'Keyword pages without their own email. ' : '') + 'Why this email? Show details for ' + v);
  });
}
function attachSources(tr, r) {
  const S = r.sources;
  if (!S) return;
  [[5, 'phone', 'Phone'], [6, 'wa', 'WhatsApp']].forEach(([i, key, label]) => {
    tr.cells[i].querySelectorAll('.chip').forEach(c => {
      const v = c.textContent;
      setSrc(c, label, v, S[key + '|' + v], r, chipNote(c), true, null, null);
    });
  });
  tr.cells[4].querySelectorAll('a.social-icon-btn').forEach(a => {
    const k = Object.keys(SOCL).find(x => a.classList.contains('social-' + x));
    if (k) setSrc(a, SOCL[k], a.href, S['soc|' + k], r, '', false);
  });
  if (r.address) setSrc(tr.cells[8], 'Address', r.address, S.addr, r, '', false);
}
const srcPop = (() => {
  const el = document.createElement('div');
  el.id = 'src-pop'; el.hidden = true; el.setAttribute('role', 'tooltip');
  document.body.appendChild(el);
  let hideT = null, anchor = null;
  const hide = () => { el.hidden = true; anchor = null; };
  const later = () => { clearTimeout(hideT); hideT = setTimeout(hide, 150); };
  const short = u => { try { const x = new URL(u); return decodeURI(x.host.replace(/^www\./, '') + (x.pathname === '/' ? '' : x.pathname) + x.search); } catch (e) { return u; } };
  const same = (a, b) => a && b && a.replace(/\/$/, '') === b.replace(/\/$/, '');
  function show(t) {
    let d; try { d = JSON.parse(t.dataset.src); } catch (e) { return; }
    anchor = t; el.textContent = '';
    const add = (cls, text) => { const x = document.createElement('div'); x.className = cls; x.textContent = text; el.appendChild(x); return x; };
    add('sp-label', d.label);
    add('sp-value', d.value);
    if (d.prio) {
      add('sp-prio' + (d.prio.best ? ' sp-best' : ''), (d.prio.best ? '★ Best email · ' : 'Priority · ') + d.prio.s + ' / 100');
      d.prio.pro.filter(x => d.label !== 'Email' || !/^Found on \d+ pages$/.test(x))
        .forEach(x => add('sp-why sp-pro', '✓ ' + x));
      d.prio.con.forEach(x => add('sp-why sp-con', '✗ ' + x));
    }
    if (Array.isArray(d.keywords) && d.keywords.length) {
      add('sp-title', d.keywords.length > 1 ? 'Picked for keywords' : 'Picked for keyword');
      d.keywords.forEach(k => {
        const row = add('sp-kw', '');
        const kw = document.createElement('span');
        kw.className = 'sp-kw-word' + (k.where === 'page URL' ? ' sp-kw-url' : /page (title|content)/.test(k.where) ? ' sp-kw-content' : '');
        kw.textContent = '“' + k.keyword + '”';
        row.appendChild(kw);
        if (k.where) {
          const w = document.createElement('span');
          w.className = 'sp-kw-where';
          w.textContent = ' in ' + k.where + (k.url ? ' · ' + short(k.url) : '');
          row.appendChild(w);
        }
      });
    }
    const hasEvidence = Array.isArray(d.evidence) && d.evidence.length > 0;
    const isEmailSource = d.label === 'Email';
    if (d.urls.length) add('sp-title', isEmailSource
      ? (d.urls.length > 1 ? `Source pages (${d.urls.length})` : 'Source page')
      : hasEvidence
        ? (d.urls.length > 1 ? `Evidence locations (${d.urls.length})` : 'Source evidence')
        : (d.urls.length > 1 ? `Found on ${d.urls.length} pages` : 'Found on this page'));
    // a footer email is on every page: the popup lists the important pages and says how many more there are
    const MAX_SOURCE_ROWS = 6;
    const urlKw = Array.isArray(d.pageKeywords) ? d.pageKeywords : [];
    const kwUrl = isEmailSource && Array.isArray(d.kwUrlPages) ? d.kwUrlPages : [];
    if (kwUrl.length) add('sp-note sp-kwurl-note', `Blue: ${kwUrl.length > 1 ? kwUrl.length + ' pages have' : '1 page has'} your keyword in the address but no email of its own - this email is only in the page's header / footer. Check by hand.`);
    d.urls.slice(0, MAX_SOURCE_ROWS).forEach(u => {
      const row = document.createElement(isHttp(u) ? 'a' : 'div');
      row.className = 'sp-url' + (isEmailSource ? ' sp-url-email' : '');
      if (isHttp(u)) { row.href = u; row.target = '_blank'; row.rel = 'noopener noreferrer'; }
      let rowKeywords = isEmailSource ? [...new Set(urlKw.filter(k => typeof k.url === 'string' && same(k.url, u)).map(k => k.keyword))] : [];
      const rowKwUrl = rowKeywords.length ? [] : [...new Set(kwUrl.filter(k => same(k.url, u)).flatMap(k => k.keywords || []))];
      if (rowKeywords.length) {
        row.classList.add('sp-url-keyword-match');
        row.title = 'Guest-post page - its title / heading has: ' + rowKeywords.join(', ');
      } else if (rowKwUrl.length) {
        row.classList.add('sp-url-kwurl');
        row.title = 'Keyword in the page address (' + rowKwUrl.join(', ') + '), but the page has no email of its own - this email is only in its header / footer';
      }
      const tag = (() => {
        try {
          const url = new URL(u);
          if (url.pathname === '/') return 'Home';
          return same(u, d.cp) || CDF.score(url.pathname) >= 9 ? 'Contact' : '';
        } catch (e) { return ''; }
      })();
      const evidence = Array.isArray(d.evidence) ? d.evidence.find(x => x.url === u) : null;
      const metadataOnly = evidence && evidence.kinds.length &&
        evidence.kinds.every(kind => /^Structured metadata/.test(kind));
      if (tag) {
        if (!metadataOnly) row.classList.add('sp-url-important');
        const b = document.createElement('span');
        b.className = 'sp-tag' + (metadataOnly ? '' : ' sp-tag-important');
        b.textContent = tag;
        row.appendChild(b);
      }
      const s = document.createElement('span'); s.className = 'sp-path'; s.textContent = short(u); row.appendChild(s);
      if (rowKeywords.length || rowKwUrl.length) {
        const words = rowKeywords.length ? rowKeywords : rowKwUrl;
        const k = document.createElement('span');
        k.className = 'sp-kw-word sp-row-kw ' + (rowKeywords.length ? 'sp-kw-url' : 'sp-kw-blue');
        k.textContent = '“' + words[0] + '”' + (words.length > 1 ? ' +' + (words.length - 1) : '');
        row.appendChild(k);
      }
      el.appendChild(row);
      if (!isEmailSource && evidence && evidence.kinds.length) {
        const kinds = evidence.kinds.map(kind => kind === 'Structured metadata'
          ? 'Structured metadata (not necessarily visible on page)' : kind);
        add('sp-note', 'Evidence: ' + kinds.join(', '));
      }
    });
    if (d.urls.length > MAX_SOURCE_ROWS) add('sp-note', `+ ${d.urls.length - MAX_SOURCE_ROWS} more page${d.urls.length - MAX_SOURCE_ROWS > 1 ? 's' : ''} with this email`);
    if (d.note) add('sp-note', d.note);
    if (d.copy) add('sp-hint', 'Click to copy');
    el.hidden = false;
    const r = t.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
    let x = Math.min(Math.max(8, r.left), innerWidth - w - 8);
    let y = r.bottom + 8;
    if (y + h > innerHeight - 8) y = Math.max(8, r.top - h - 8);
    el.style.left = x + 'px'; el.style.top = y + 'px';
  }
  document.addEventListener('mouseover', e => {
    const t = e.target.closest && e.target.closest('[data-src]');
    if (t) { clearTimeout(hideT); if (t !== anchor) show(t); }
    else if (e.target.closest && e.target.closest('#src-pop')) clearTimeout(hideT);
    else if (anchor) later();
  });
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('.info-btn');
    if (b) { clearTimeout(hideT); if (b !== anchor || el.hidden) show(b); }
    else if (!(e.target.closest && e.target.closest('#src-pop'))) hide();
  });
  document.addEventListener('focusin', e => {
    const b = e.target.closest && e.target.closest('.info-btn');
    if (b) { clearTimeout(hideT); if (b !== anchor) show(b); }
    else if (!(e.target.closest && e.target.closest('#src-pop'))) hide();
  });
  addEventListener('scroll', hide, true);
  addEventListener('blur', hide);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); });
  return { hide };
})();

// Contact Form column. formStatus comes from the engine: Yes / Likely / No / Unknown ('' = nothing to say, e.g. unreachable or an older saved run)
const FORM_LABEL = { Yes: 'Open Form', Likely: 'Check Form', No: 'No form', Unknown: 'Check manually' };
const FORM_HELP = {
  Yes: 'A contact / enquiry form was found. Click to open it.',
  Likely: 'A form script was found, but the form is built by JavaScript so its fields could not be seen. Click to check it.',
  No: 'The contact page was read completely and has no form on it.',
  Unknown: 'Could not be verified automatically (no contact page found, bot protection, JavaScript-only page ...).'
};
function renderForm(td, r) {
  td.textContent = '';
  const st = r.formStatus;
  if (!FORM_LABEL[st]) return;
  const note = r.formNote || '';
  const el = document.createElement(isHttp(r.formUrl) ? 'a' : 'span');
  el.className = 'form-tag form-' + st.toLowerCase();
  if (el.tagName === 'A') { el.href = r.formUrl; el.target = '_blank'; el.rel = 'noopener noreferrer'; }
  el.title = FORM_HELP[st] + (note ? '\n' + note : '') + (isHttp(r.formUrl) ? '\n' + r.formUrl : '');
  const t = document.createElement('span');
  t.textContent = FORM_LABEL[st];
  el.appendChild(t);
  if (el.tagName === 'A') {
    el.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>');
  }
  td.appendChild(el);
  // Yes / Likely: a short "which form, which page" line. No / Unknown: the reason is long, so it stays in the hover tooltip only.
  if (note && (st === 'Yes' || st === 'Likely')) { const n = document.createElement('div'); n.className = 'form-note'; n.textContent = note.replace(/ \(built by JavaScript.*$/, ''); td.appendChild(n); }
}

// Unreachable: a short reason under the status (the full one stays in Notes and on hover)
function unreachableReason(notes) {
  const n = String(notes || '').split(' · ')[0];
  if (!n) return '';
  const vpn = (/try again with a VPN in ([^;.]+)/.exec(n) || [])[1];
  const rules = [
    [/^Bot protection/i, 'Bot protection'],
    [/^Domain does not exist/i, 'Domain does not exist'],
    [/does not answer from your (?:network|location)/i, vpn ? `No answer from your country - try a VPN in ${vpn}` : 'No answer from your country - try a VPN'],
    [/connection was refused or the secure/i, 'Connection / SSL error'],
    [/^Access refused \(HTTP (\d+)\)/i, m => `Access refused (HTTP ${m[1]})`],
    [/^No website at this address \(HTTP (\d+)\)/i, m => `No homepage (HTTP ${m[1]})`],
    [/^Server error \(HTTP (\d+)\)/i, m => `Server error (HTTP ${m[1]})`],
    [/^Site redirected to (\S+)/i, m => 'Redirects to ' + m[1]],
    [/^Redirect blocked/i, 'Redirect blocked'],
    [/^Timed out/i, vpn ? `Timed out - try a VPN in ${vpn}` : 'Timed out'],
    [/^Site did not respond/i, 'No response'],
    [/^Connection failed/i, 'Connection failed'],
  ];
  for (const [re, text] of rules) { const m = re.exec(n); if (m) return typeof text === 'function' ? text(m) : text; }
  return n.length > 60 ? n.slice(0, 57) + '...' : n;
}

function fill(tr, r) {
  r = effectiveResult(r);
  if (!r) return;
  tr._result = r;
  pill(tr.cells[1], r.status);
  const why = r.status === 'Unreachable' ? unreachableReason(r.notes) : '';
  if (why) {
    const w = document.createElement('div');
    w.className = 'status-reason';
    w.textContent = why;
    w.title = r.notes;
    tr.cells[1].appendChild(w);
  }
  emailChips(tr.cells[2], r);
  markEmailPriority(tr.cells[2], r);
  chips(tr.cells[5], r.phones, 'phone', r.phonesLow || []);
  chips(tr.cells[6], r.whatsapp, 'wa');
  renderSocial(tr.cells[4], r);
  // Contact Form: button/link when a form exists, a quiet tag when none was found / could not be checked
  renderForm(tr.cells[3], r);

  // Contact Page Link
  tr.cells[7].textContent = '';
  if (isHttp(r.contactPage)) {
    const cp = document.createElement('a');
    cp.href = r.contactPage;
    cp.target = '_blank';
    cp.rel = 'noopener noreferrer';
    cp.className = 'contact-page-link';
    cp.title = r.contactPage;
    cp.innerHTML = `<span>Open Page</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>`;
    tr.cells[7].appendChild(cp);
  }

  // Address
  tr.cells[8].textContent = r.address || '';
  if (r.address) {
    tr.cells[8].title = r.address;
  }

  // Notes
  tr.cells[9].textContent = r.notes || '';
  attachSources(tr, r);
  attachEmailInfo(tr, r);
  tr.dataset.s = r.status;
  tr._text = tr.textContent.toLowerCase();
  const deleteRow = tr.cells[0].querySelector('.delete-row-btn');
  if (deleteRow) deleteRow.hidden = r.deleted || r.emails.length > 0 || r.emailsLow.length > 0;
  applyFilter(tr, $('q').value.toLowerCase().trim(), $('f').value); // only this row, not the whole table
}

function hasData(r, filter) {
  if (!r) return false;
  if (filter === 'email') return (r.emails || []).length + (r.emailsLow || []).length > 0;
  if (filter === 'phone') return (r.phones || []).length + (r.phonesLow || []).length > 0;
  if (filter === 'whatsapp') return (r.whatsapp || []).length > 0;
  if (filter === 'form') return r.formStatus === 'Yes' || r.formStatus === 'Likely';
  if (filter === 'social') return Object.keys(SOCL).some(key => isHttp(r[key]));
  if (filter === 'contact-page') return isHttp(r.contactPage);
  if (filter === 'address') return !!(r.address || '').trim();
  return false;
}

function selectedDataFilters() {
  return activeDataFilters;
}

function applyFilter(tr, q, f) {
  const r = tr._result;
  const matchStatus = f === 'all' || (f === 'email' ? hasData(r, 'email') : tr.dataset.s === f);
  const matchData = selectedDataFilters().every(filter => hasData(r, filter));
  const matchQuery = !q || (tr._text || tr.textContent.toLowerCase()).includes(q);
  tr.hidden = !!(r && r.deleted) || !(matchStatus && matchData && matchQuery);
}

function filt() {
  const q = $('q').value.toLowerCase().trim();
  const f = $('f').value;
  [...$('rows').rows].forEach(tr => applyFilter(tr, q, f));
  const selected = selectedDataFilters().length;
  $('data-filter-trigger-label').textContent = selected ? `Filter rows (${selected})` : 'Filter rows';
  updateExportButtons();

  // Toggle search clear button
  const qClear = $('q-clear');
  if (qClear) {
    if (q.length > 0) qClear.classList.add('has-text');
    else qClear.classList.remove('has-text');
  }
}

function stats() {
  const rs = results.filter(Boolean).map(effectiveResult).filter(r => !r.deleted);
  $('s-done').textContent = rs.length;
  $('s-found').textContent = rs.filter(has).length;
  $('s-mail').textContent = rs.reduce((n, r) => n + r.emails.length, 0);
  $('s-tel').textContent = rs.reduce((n, r) => n + r.phones.length, 0);
  $('s-wa').textContent = rs.reduce((n, r) => n + r.whatsapp.length, 0);
}

// Rows a retry should pick up: never reached the site, or cut off by Stop / a closed tab
const failedIdx = () => (cur ? cur.rows.reduce((a, tr, k) => (!resultEditFor(cur.domains[k]).deleted && (tr.dataset.s === 'Unreachable' || tr.dataset.s === 'Stopped') ? a.concat(k) : a), []) : []);

function visibleResults() {
  return results.reduce((list, raw, k) => {
    const row = cur && cur.rows[k];
    if (!raw || (row && row.hidden)) return list;
    const r = effectiveResult(raw);
    if (!r.deleted) list.push(r);
    return list;
  }, []);
}

function updateExportButtons() {
  const disabled = domainRunning || !visibleResults().length;
  if ($('dl')) $('dl').disabled = disabled;
  if ($('csv')) $('csv').disabled = disabled;
}

function setRunning(on) {
  domainRunning = on;
  $('start').disabled = on || opportunityRunning;
  $('excluded-domains').disabled = on || opportunityRunning;
  $('excluded-domains-save').disabled = on || opportunityRunning;
  $('stop').disabled = !on;
  $('mx-toggle').disabled = on || opportunityRunning; // read once when a run starts
  updateExportButtons();
  $('op-start').disabled = on || opportunityRunning;
  $('op-stop').disabled = !opportunityRunning;
  $('op-queries').disabled = on || opportunityRunning;
  $('op-max-sites').disabled = on || opportunityRunning;
  $('op-serp-pages').disabled = on || opportunityRunning;
  $('op-load-samples').disabled = on || opportunityRunning;
  updateOpportunityActions();
  $('contact-keywords').disabled = on || opportunityRunning;
  $('retry').disabled = on || opportunityRunning;
  $('resume').disabled = on || opportunityRunning;
  $('discard').disabled = on || opportunityRunning;
  $('reset-result-edits').disabled = on || opportunityRunning;
  document.querySelectorAll('.email-edit-btn').forEach(button => { button.disabled = on || opportunityRunning; });

  const n = on ? 0 : failedIdx().length;
  $('retry').hidden = !n;
  $('retry-count').textContent = n;

  const dot = $('stat-dot');
  if (dot) {
    if (on) dot.classList.add('running');
    else dot.classList.remove('running');
  }
  updateToolSelectorDisabled();
}

// Phone / WhatsApp numbers are shown without the leading "+". Runs saved by an older version still have it, so fix them on restore
// (the hover-popup keys follow the shown value, so they are renamed too). WhatsApp group links are not numbers and stay as they are.
function noPlusRow(r) {
  if (!r) return;
  const np = v => (typeof v === 'string' && v.charAt(0) === '+' ? v.slice(1).trim() : v);
  const keyMap = {};
  [['phones', 'phone|'], ['phonesLow', 'phone|'], ['whatsapp', 'wa|']].forEach(([f, k]) => {
    if (!Array.isArray(r[f])) return;
    r[f].forEach(v => { if (np(v) !== v) keyMap[k + v] = k + np(v); });
    r[f] = [...new Set(r[f].map(np))];
  });
  if (r.sources) Object.keys(keyMap).forEach(o => { if (r.sources[o]) { r.sources[keyMap[o]] = r.sources[o]; delete r.sources[o]; } });
}

// init(tr, k) fills a row before it's attached (filling 5,000 restored rows is ~35% faster that way)
function buildRows(list, init) {
  $('rows').innerHTML = '';
  $('empty').hidden = true;
  const frag = document.createDocumentFragment();
  const rows = list.map(d => {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td>';
    ['domain', 'status', 'emails', 'form', 'social', 'phones', 'whatsapp', 'contact-page', 'address', 'notes'].forEach((name, index) => {
      tr.cells[index].dataset.column = name;
    });

    // Favicons load lazily, so 5,000 rows don't fire 5,000 requests.
    const domainWrap = document.createElement('div');
    domainWrap.className = 'domain-cell';
    const img = document.createElement('img');
    img.className = 'domain-favicon';
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.addEventListener('error', () => { img.style.display = 'none'; });
    img.src = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(d)}&sz=32`;
    const name = document.createElement('a');
    name.className = 'domain-name';
    name.href = 'https://' + d;
    name.target = '_blank';
    name.rel = 'noopener noreferrer';
    name.textContent = d;
    name.title = d;
    const deleteRow = document.createElement('button');
    deleteRow.type = 'button';
    deleteRow.className = 'email-edit-btn delete-row-btn';
    deleteRow.appendChild(makeRemoveIcon());
    deleteRow.title = 'Remove this domain result';
    deleteRow.setAttribute('aria-label', 'Remove result for ' + d);
    deleteRow.hidden = true;
    deleteRow.disabled = domainRunning;
    domainWrap.append(img, name, deleteRow);
    tr.cells[0].appendChild(domainWrap);
    tr.dataset.s = 'Queued';
    pill(tr.cells[1], 'Queued');
    frag.appendChild(tr);
    return tr;
  });
  if (init) rows.forEach(init);
  $('rows').appendChild(frag);
  return rows;
}

const setStatus = (tr, s) => { pill(tr.cells[1], s); tr.dataset.s = s; };

async function run() {
  if (opportunityRunning) return;
  const inputDomains = parseList();
  if (!inputDomains.length) {
    toast('No valid domains found in input', true);
    $('domains').focus();
    return;
  }
  const list = inputDomains.filter(domain => !isDomainExcluded(domain));
  const skipped = inputDomains.length - list.length;
  if (!list.length) {
    toast(`All ${inputDomains.length} domains are excluded. Edit the exclusion list to include them.`, true);
    return;
  }
  if (skipped) toast(`Skipped ${skipped} excluded ${skipped === 1 ? 'domain' : 'domains'}; scanning ${list.length} remaining`);
  const pageKeywords = parseContactKeywords();
  if (pageKeywords.length > 100 || pageKeywords.some(keyword => keyword.length > 200)) {
    toast('Use at most 100 keywords, each no longer than 200 characters', true);
    $('contact-keywords').focus();
    return;
  }
  setRunning(true);
  const mode = $('mode').value;
  results = [];
  cur = { id: Date.now().toString(36), domains: list, mode, pageKeywords, rows: buildRows(list) };
  await store.start({ id: cur.id, domains: list, mode, pageKeywords, startedAt: Date.now() });
  VefogixUsage.track('scan', list.length, mode);
  await scanQueue(list.map((d, k) => k), false);
}

// Scans the given row indexes of the current run (all of them, the unfinished ones, or the failed ones)
async function scanQueue(idx, retry) {
  // Any unexpected exception must not leave the UI locked in the "running" state
  try {
    await scanQueueInner(idx, retry);
  } catch (e) {
    if (renderCleanup) { try { await renderCleanup(); } catch (err) { /* ignore */ } renderCleanup = null; }
    $('stat').textContent = 'Scan error: ' + ((e && e.message) || e);
    toast('Scan stopped by an unexpected error: ' + ((e && e.message) || e), true);
    setRunning(false);
  }
}
let renderCleanup = null;

async function scanQueueInner(idx, retry) {
  if (!cur || !idx.length) return;
  const { domains: list, mode, rows } = cur;
  const pageKeywords = Array.isArray(cur.pageKeywords) ? cur.pageKeywords : DEFAULT_CONTACT_KEYWORDS;
  stopFlag = false;
  $('resume-banner').hidden = true;
  idx.forEach(k => setStatus(rows[k], 'Queued'));
  setRunning(true);
  // On a laptop screen the table starts below the fold: bring it up so the live results are visible
  const card = document.querySelector('.results-card');
  if (card.getBoundingClientRect().top > innerHeight - 200) card.scrollIntoView({ behavior: 'smooth', block: 'start' });

  const renderer = mode === 'fast' ? null : CDF.chromeRenderer(3);
  renderCleanup = renderer ? () => renderer.close() : null;
  const mx = mxOn() ? CDF.mxChecker() : null; // one DNS cache for the whole run
  runCtl = new AbortController();
  // A resume carries on the run's count; a retry counts only the rows it retries
  const base = retry ? 0 : list.length - idx.length, total = retry ? idx.length : list.length;
  let i = 0, done = 0;
  const upd = () => {
    $('fill').style.width = ((base + done) / total * 100) + '%';
    $('stat').textContent = retry ? `Retrying failed · ${done} / ${total}` : `${base + done} / ${total} domains scanned`;
    stats();
  };
  upd();

  // A row that didn't get a new result keeps its old one (retry), otherwise it's Stopped
  const settle = k => (results[k] ? fill(rows[k], results[k]) : setStatus(rows[k], 'Stopped'));

  const worker = async () => {
    while (!stopFlag && i < idx.length) {
      const k = idx[i++];
      pill(rows[k].cells[1], 'Scanning');
      let r;
      try {
        r = await CDF.scan(list[k], { mode, signal: runCtl.signal, render: renderer && renderer.render, mxCheck: mx, pageKeywords });
      } catch (e) {
        r = Object.assign(blank(list[k], 'Unreachable'), { notes: 'Error: ' + ((e && e.message) || e) });
      }
      if (stopFlag) { // cut off by Stop mid-crawl: a partial "No contacts" / "Unreachable" would hide it from Retry
        settle(k);
        continue;
      }
      results[k] = r;
      store.put(k, r);
      fill(rows[k], r);
      done++;
      upd();
    }
  };

  await Promise.all(Array.from({ length: Math.min(CDF.WORKERS[mode] || 10, idx.length) }, worker));
  if (renderer) await renderer.close();
  renderCleanup = null;
  await store.flush();
  idx.forEach(k => { if (rows[k].dataset.s === 'Queued') settle(k); });
  stats();
  if (retry) {
    const ok = idx.filter(k => results[k] && results[k].status !== 'Unreachable').length;
    $('stat').textContent = (stopFlag ? 'Retry stopped · ' : 'Retry finished · ') + `${ok} of ${total} recovered`;
  } else {
    $('stat').textContent = (stopFlag ? 'Stopped · ' : 'Finished · ') + `${base + done} / ${total} domains`;
  }
  setRunning(false);
  VefogixUsage.track(retry ? 'retry' : stopFlag ? 'scan-stopped' : 'scan-finished', idx.length);
  if (!stopFlag) toast(retry ? 'Retry completed' : 'Scanning completed successfully!');
}

// On page load: bring back the last run. Unfinished ones get a Resume / Discard banner.
async function restore() {
  const saved = await store.load().catch(() => null);
  if (!saved || !saved.meta.domains || !saved.meta.domains.length) return;
  if (cur || $('start').disabled) return; // a new scan started while we were loading
  const { meta } = saved, list = meta.domains;
  results = saved.results;
  // A run saved by an older version kept "No contacts" for rows with only social / address / contact page
  results.forEach(r => { if (r && r.status !== 'Unreachable') r.status = CDF.statusOf(r); });
  results.forEach(noPlusRow);
  const pageKeywords = Array.isArray(meta.pageKeywords) ? meta.pageKeywords : DEFAULT_CONTACT_KEYWORDS;
  $('contact-keywords').value = pageKeywords.join('\n');
  cur = { id: meta.id, domains: list, mode: meta.mode, pageKeywords, rows: buildRows(list, (tr, k) => (results[k] ? fill(tr, results[k]) : setStatus(tr, 'Stopped'))) };

  if (!$('domains').value.trim()) {
    $('domains').value = list.join('\n');
    $('domains').oninput();
  }
  const opt = document.querySelector(`#custom-select-mode .custom-dropdown-option[data-value="${meta.mode}"]`);
  if (opt) opt.click(); // show the mode Resume / Retry will use

  const done = results.filter(Boolean).length, left = list.length - done;
  $('fill').style.width = (done / list.length * 100) + '%';
  stats();
  if (left) {
    const when = new Date(meta.startedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const modeName = { smart: 'Smart', fast: 'Fast', deep: 'Deep' }[meta.mode] || meta.mode;
    $('resume-done').textContent = done.toLocaleString();
    $('resume-total').textContent = list.length.toLocaleString();
    $('resume-meta').textContent = `${modeName} mode · started ${when}`;
    $('resume-left').textContent = left.toLocaleString();
    $('resume-banner').hidden = false;
    $('stat').textContent = `Paused · ${done} / ${list.length} domains`;
  } else {
    $('stat').textContent = `Restored · ${list.length} domains`;
  }
  setRunning(false);
}

// Empties the table and forgets the current run (the domain list stays)
function resetResults() {
  $('rows').innerHTML = '';
  results = [];
  cur = null;
  $('resume-banner').hidden = true;
  $('fill').style.width = '0';
  $('stat').textContent = 'Ready';
  $('empty').hidden = false;
  stats();
  setRunning(false);
}

function sheet(forCsv = false) {
  // Excel runs cells starting with = + - @ as formulas when it opens a CSV ("+91 98765..." -> #NAME?).
  // A leading tab keeps them as text; .xlsx stores typed strings, so it needs no guard.
  const safe = v => (forCsv && typeof v === 'string' && /^[=+\-@]/.test(v) ? '\t' + v : v);
  // Each email goes in ONE email column only: Best email > Guest-post keyword-matched > Emails > Other (low).
  // Only selected columns claim an email, so with "Best email" switched off it still shows under Emails.
  const on = key => exportColumns[key] !== false;
  const emailColumns = r => {
    const taken = new Set(), out = {};
    const claim = (key, list) => {
      const keep = [];
      for (const email of list || []) {
        const k = String(email).toLowerCase();
        if (!email || taken.has(k)) continue;
        if (on(key)) taken.add(k);
        keep.push(email);
      }
      out[key] = keep.join(', ');
    };
    claim('best-email', r.bestEmail ? [r.bestEmail] : []);
    claim('keyword-emails', r.keywordEmails);
    claim('emails', r.emails);
    claim('low-emails', r.emailsLow);
    return out;
  };
  const rs = visibleResults().map(r => {
    const ec = emailColumns(r);
    const row = {
      Domain: r.domain,
      Status: r.status,
      'Best email': ec['best-email'],
      Emails: ec.emails,
      'Guest-post keyword-matched emails': ec['keyword-emails'],
      'Guest-post keyword evidence': Object.entries(r.keywordEmailEvidence || {}).map(([email, pages]) =>
        `${email}: ${pages.map(page => {
          const matches = (page.matches || []).map(match =>
            `${match.keyword} via ${match.matchedIn}${match.sourceUrl === page.url ? '' : ` at ${match.sourceUrl}`}`
          );
          return `${(page.keywords || []).join(', ')} (${page.url})${matches.length ? ` [${matches.join('; ')}]` : ''}`;
        }).join(' | ')}`
      ).join('; '),
      'Email labels': r.emails.concat(r.emailsLow || []).map(email =>
        email + ' - ' + emailLabelFor(r, email)
      ).join('; '),
      Phones: r.phones.join(', '),
      WhatsApp: r.whatsapp.join(', '),
      'Other emails (low confidence)': ec['low-emails'],
      'Other phones (low confidence)': (r.phonesLow || []).join(', '),
      Facebook: r.facebook,
      Instagram: r.instagram,
      LinkedIn: r.linkedin,
      'Twitter/X': r.twitter,
      YouTube: r.youtube,
      TikTok: r.tiktok,
      Telegram: r.telegram,
      Pinterest: r.pinterest,
      Threads: r.threads,
      'Contact page': r.contactPage,
      'Contact form': r.formStatus || '',
      'Contact form link': r.formUrl || '',
      Address: r.address,
      Notes: r.notes,
      'Pages scanned': r.pages
    };
    Object.keys(EXPORT_COLUMN_FIELDS).forEach(key => {
      if (exportColumns[key] === false) {
        EXPORT_COLUMN_FIELDS[key].forEach(field => { delete row[field]; });
      }
    });
    for (const k in row) row[k] = safe(row[k]);
    return row;
  });

  const ws = XLSX.utils.json_to_sheet(rs);
  ws['!cols'] = Object.keys(rs[0] || {}).map(k => ({
    wch: /Emails|evidence|Phones|Other|Facebook|Instagram|LinkedIn|Contact|Address|Notes|Twitter|YouTube/.test(k) ? 38 : 20
  }));
  ws['!autofilter'] = { ref: ws['!ref'] };
  return ws;
}

const stamp = () => new Date().toISOString().slice(0, 10);

// ---- Custom Select Dropdown Synchronization System ----
function setupCustomSelects() {
  const wrappers = document.querySelectorAll('.custom-select-wrapper');

  wrappers.forEach(wrap => {
    const trigger = wrap.querySelector('.custom-select-trigger');
    const panel = wrap.querySelector('.custom-dropdown-panel');
    const nativeSelect = wrap.querySelector('select');
    const options = wrap.querySelectorAll('.custom-dropdown-option');

    if (!trigger || !panel || !nativeSelect) return;

    // Toggle panel
    trigger.addEventListener('click', e => {
      e.stopPropagation();
      const isOpen = wrap.classList.contains('is-open');
      // Close other open custom selects
      document.querySelectorAll('.custom-select-wrapper.is-open').forEach(w => {
        if (w !== wrap) {
          w.classList.remove('is-open');
          const t = w.querySelector('.custom-select-trigger');
          if (t) t.setAttribute('aria-expanded', 'false');
        }
      });

      wrap.classList.toggle('is-open', !isOpen);
      trigger.setAttribute('aria-expanded', String(!isOpen));
    });

    // Select option
    options.forEach(opt => {
      opt.addEventListener('click', e => {
        e.stopPropagation();
        const val = opt.dataset.value;
        nativeSelect.value = val;

        // Update active class
        options.forEach(o => {
          o.classList.toggle('is-selected', o === opt);
          o.setAttribute('aria-selected', String(o === opt));
        });

        // Update trigger display
        if (wrap.id === 'custom-select-mode') {
          const title = opt.querySelector('.opt-title').childNodes[0].textContent.trim();
          $('mode-label-text').textContent = title + (val === 'smart' ? ' (recommended)' : '');
          const optIcon = opt.querySelector('.opt-icon-box svg');
          if (optIcon) $('mode-icon-preview').innerHTML = optIcon.outerHTML;
        } else if (wrap.id === 'custom-select-f') {
          const title = opt.querySelector('.opt-title').textContent.trim();
          $('filter-label-text').textContent = title;
          const dot = opt.querySelector('.filter-dot');
          if (dot) {
            const previewDot = $('filter-dot-preview');
            previewDot.className = dot.className;
          }
        }

        // Close dropdown
        wrap.classList.remove('is-open');
        trigger.setAttribute('aria-expanded', 'false');

        // Dispatch change event to notify listeners
        nativeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
    });
  });

  // Close on outside click
  document.addEventListener('click', () => {
    document.querySelectorAll('.custom-select-wrapper.is-open').forEach(w => {
      w.classList.remove('is-open');
      const t = w.querySelector('.custom-select-trigger');
      if (t) t.setAttribute('aria-expanded', 'false');
    });
  });

  // Close on Escape key
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.custom-select-wrapper.is-open').forEach(w => {
        w.classList.remove('is-open');
        const t = w.querySelector('.custom-select-trigger');
        if (t) t.setAttribute('aria-expanded', 'false');
      });
    }
  });
}

let pendingEmailDomain = '';

function refreshResultRow(index) {
  if (!cur || !results[index]) return;
  fill(cur.rows[index], results[index]);
  stats();
  filt();
}

function openManualEmailDialog(domain) {
  pendingEmailDomain = domain;
  $('manual-email-domain').textContent = domain;
  $('manual-email').value = '';
  $('manual-email-source').value = '';
  $('manual-email-dialog').showModal();
  $('manual-email').focus();
}

function showConfirmation(title, message, actionLabel) {
  const dialog = $('confirm-dialog');
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  $('confirm-action').textContent = actionLabel;
  dialog.returnValue = '';

  return new Promise(resolve => {
    const closeOnBackdrop = event => {
      if (event.target === dialog) dialog.close('cancel');
    };
    const onClose = () => {
      dialog.removeEventListener('click', closeOnBackdrop);
      resolve(dialog.returnValue === 'confirm');
    };
    dialog.addEventListener('click', closeOnBackdrop);
    dialog.addEventListener('close', onClose, { once: true });
    dialog.showModal();
    $('confirm-cancel').focus();
  });
}

function initResultEditing() {
  $('manual-email-dialog').addEventListener('click', event => {
    if (event.target === $('manual-email-dialog')) $('manual-email-dialog').close();
  });
  document.addEventListener('click', async event => {
    const target = event.target;
    if (!target || !target.closest) return;
    const addButton = target.closest('.add-email-btn');
    const removeButton = target.closest('.remove-email-btn');
    const deleteRowButton = target.closest('.delete-row-btn');
    if (!addButton && !removeButton && !deleteRowButton) return;
    event.preventDefault();
    event.stopPropagation();
    if (domainRunning || !cur) return;
    const row = target.closest('tr');
    const index = row ? cur.rows.indexOf(row) : -1;
    if (index < 0) return;
    const domain = cur.domains[index];

    if (addButton) {
      openManualEmailDialog(domain);
      return;
    }
    if (removeButton) {
      const email = removeButton.dataset.email;
      if (!await showConfirmation('Remove email?', `Remove ${email} from ${domain}? This email will stay removed from future scans until result edits are reset.`, 'Remove email')) return;
      const saved = updateDomainEdit(domain, edit => {
        edit.removedEmails = (edit.removedEmails || []).concat(email.toLowerCase());
        edit.addedEmails = (edit.addedEmails || []).filter(entry => {
          const value = typeof entry === 'string' ? entry : entry.email;
          return value.toLowerCase() !== email.toLowerCase();
        });
      });
      if (saved) {
        refreshResultRow(index);
        toast('Email removed; it will stay removed until result edits are reset');
      }
      return;
    }
    if (deleteRowButton) {
      if (!await showConfirmation('Remove domain result?', `Remove ${domain} from the results and exports? It will stay hidden from future scans until result edits are reset.`, 'Remove result')) return;
      const saved = updateDomainEdit(domain, edit => { edit.deleted = true; });
      if (saved) {
        refreshResultRow(index);
        toast('Domain result removed; it will stay hidden until result edits are reset');
      }
    }
  });

  $('manual-email-cancel').onclick = () => $('manual-email-dialog').close();
  $('manual-email-form').addEventListener('submit', event => {
    event.preventDefault();
    const email = $('manual-email').value.trim();
    const sourceInput = $('manual-email-source');
    let sourceUrl = sourceInput.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      toast('Enter a valid email address', true);
      $('manual-email').focus();
      return;
    }
    if (sourceUrl) {
      try {
        const parsed = new URL(sourceUrl);
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
          throw new Error('Use a public HTTP or HTTPS page URL');
        }
        sourceUrl = parsed.href;
      } catch (error) {
        toast('Source URL must be a valid HTTP or HTTPS URL', true);
        sourceInput.focus();
        return;
      }
    }
    const index = cur ? cur.domains.findIndex(domain => norm(domain) === norm(pendingEmailDomain)) : -1;
    if (index < 0 || !results[index]) {
      toast('This scan result is no longer available', true);
      $('manual-email-dialog').close();
      return;
    }
    const current = effectiveResult(results[index]);
    if (current.emails.concat(current.emailsLow).some(value => value.toLowerCase() === email.toLowerCase())) {
      toast('That email is already in this result', true);
      return;
    }
    const saved = updateDomainEdit(pendingEmailDomain, edit => {
      edit.removedEmails = (edit.removedEmails || []).filter(value => value !== email.toLowerCase());
      edit.addedEmails = (edit.addedEmails || []).filter(entry => {
        const value = typeof entry === 'string' ? entry : entry.email;
        return value.toLowerCase() !== email.toLowerCase();
      }).concat({ email, sourceUrl });
    });
    if (!saved) return;
    $('manual-email-dialog').close();
    refreshResultRow(index);
    toast('Manual email added; it will stay until result edits are reset');
  });
}

function setupPopoverDismissal() {
  const menus = document.querySelectorAll('#customize-settings, #domain-exclusion-settings, #data-filter-menu, #export-column-menu');
  document.addEventListener('click', event => {
    menus.forEach(menu => {
      if (menu.open && !menu.contains(event.target)) menu.open = false;
    });
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') menus.forEach(menu => { menu.open = false; });
  });
}

function initExportColumnSettings() {
  const inputs = document.querySelectorAll('[data-export-column]');
  inputs.forEach(input => {
    const key = input.dataset.exportColumn;
    input.checked = key === 'domain' || exportColumns[key] !== false;
    input.addEventListener('change', () => {
      const next = Object.assign({}, exportColumns, { [key]: input.checked });
      if (!saveExportColumns(next)) input.checked = key === 'domain' || exportColumns[key] !== false;
    });
  });
  const setOptionalColumns = enabled => {
    const next = Object.assign({}, exportColumns);
    Object.keys(next).forEach(key => { next[key] = key === 'domain' || enabled; });
    if (saveExportColumns(next)) inputs.forEach(input => { input.checked = next[input.dataset.exportColumn]; });
  };
  $('export-columns-clear').onclick = () => setOptionalColumns(false);
  $('export-columns-all').onclick = () => setOptionalColumns(true);
  updateExportColumnLabel();
}

function initCustomization() {
  applyCustomization();
  $('customize-settings').addEventListener('change', event => {
    const input = event.target.closest('[data-custom-setting]');
    if (!input) return;
    if (!saveCustomization(input.dataset.customSetting, input.checked)) input.checked = customization[input.dataset.customSetting] !== false;
  });
  $('clear-data-filters').onclick = () => {
    document.querySelectorAll('[data-result-filter]').forEach(input => { input.checked = false; });
    activeDataFilters = [];
    filt();
  };
  document.querySelectorAll('[data-result-filter]').forEach(input => {
    input.addEventListener('change', () => {
      activeDataFilters = [...document.querySelectorAll('[data-result-filter]:checked')].map(item => item.dataset.resultFilter);
      filt();
    });
  });
  $('reset-result-edits').onclick = () => {
    if (domainRunning) return;
    if (!Object.keys(userEdits).length) {
      toast('There are no saved result edits to reset');
      return;
    }
    showConfirmation('Reset result edits?', 'This restores deleted domain results and emails removed by you, and removes manually added emails. This cannot be undone.', 'Reset edits')
      .then(confirmed => {
        if (!confirmed || !saveResultEdits({})) return;
        if (cur) results.forEach((result, index) => { if (result) fill(cur.rows[index], result); });
        stats();
        filt();
        toast('Result edits reset');
      });
  };
}

// ---- Theme Switcher ----
function initTheme() {
  const saved = localStorage.getItem('cdf_theme');
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const activeTheme = saved || (prefersDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', activeTheme);

  const btn = $('theme-toggle');
  if (btn) {
    btn.onclick = () => {
      const current = document.documentElement.getAttribute('data-theme') || 'dark';
      const next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('cdf_theme', next);
      toast(`${next === 'dark' ? 'Dark' : 'Light'} theme activated`);
    };
  }
}

// ---- Version badge: always the version from manifest.json (the text in app.html is only the fallback) ----
function initVersion() {
  try {
    const v = chrome.runtime.getManifest().version; // full version (3.8.8), not cut to 3.8
    const b = document.querySelector('.pro-badge');
    if (b && v) b.textContent = 'v' + v + ' Pro';
  } catch (e) { /* opened outside the extension: keep the static text */ }
}

// ---- Email domain check (MX over DNS-over-HTTPS) ----
// On by default (a dead or mistyped email domain is flagged instead of handed to the team); every email domain
// found is sent to Cloudflare's DNS resolver. Turning it off is remembered.
const mxOn = () => $('mx-toggle').getAttribute('aria-checked') === 'true';

function initMxToggle() {
  const btn = $('mx-toggle');
  btn.setAttribute('aria-checked', String(localStorage.getItem('cdf_mx') !== 'off'));
  btn.onclick = () => {
    const on = !mxOn();
    btn.setAttribute('aria-checked', String(on));
    localStorage.setItem('cdf_mx', on ? 'on' : 'off');
    toast(on ? 'Email domain check on' : 'Email domain check off');
  };
}

const SUGGESTED_OPPORTUNITY_QUERIES = [
  '"wellness" "guest post" site:.my',
  '"healthcare" "write for us" site:.my',
  '"health guest post" site:.my',
  '"health" "author guidelines" site:.my',
  '"health" "submit an article" site:.my',
  '"health" "contribute" site:.my',
  '"health" "write for us" site:.my',
  '"Guest Post" "Health" site:.at',
  '"Guest Posting" "Health" site:.at',
  '"Write for Us" "Health" site:.at',
  '"Write For Me" "Health" site:.at',
  '"Submit a Guest Post" "Health" site:.at',
  '"Guest Article" "Health" site:.at',
  '"Guest Contributor" "Health" site:.at',
  '"Become a Contributor" "Health" site:.at',
  '"Contribute an Article" "Health" site:.at',
  '"Submit an Article" "Health" site:.at',
  '"Guest Author" "Health" site:.at',
  '"Accepting Guest Posts" "Health" site:.at',
  '"Publish Your Article" "Health" site:.at',
  '"Submit Your Content" "Health" site:.at',
  '"Become a Guest Blogger" "Health" site:.at',
  '"Guest Blogging" "Health" site:.at',
  '"Editorial Guidelines" "Health" site:.at',
  '"Submission Guidelines" "Health" site:.at',
  '"Contributors Wanted" "Health" site:.at',
  '"Looking for Writers" "Health" site:.at',
  '"Guest Post Guidelines" "Health" site:.at',
  '"Sponsored Post" "Health" site:.at',
  '"Paid Guest Post" "Health" site:.at',
  '"Guest Post" "Fitness" site:.at',
  '"Guest Post" "Wellness" site:.at',
  '"Guest Post" "Nutrition" site:.at',
  '"Guest Post" "Medical" site:.at',
  '"Guest Post" "Healthcare" site:.at',
  '"Guest Post" "Mental Health" site:.at',
  '"Guest Post" "Weight Loss" site:.at',
  '"Guest Post" "Healthy Lifestyle" site:.at',
  '"Guest Post" "Yoga" site:.at',
  '"Guest Post" "Beauty" site:.at',
  '"Guest Post" "Diet" site:.at',
  '"Guest Post" "Dental" site:.at',
  '"Guest Post" "Skin Care" site:.at',
  '"Guest Post Guidelines" site:.at',
  '"Submit a Guest Post" site:.at',
  '"Accepting Guest Posts" site:.at',
  '"Become a Contributor" site:.at',
  'inurl:write-for-us health site:.at',
  'inurl:guest-post health site:.at',
  'intitle:"Write For Us" health site:.at',
  'intext:"Guest Post" "Health" site:.at',
  '"Sponsored Articles" "Health"'
];

const DEFAULT_CONTACT_KEYWORDS = [
  'write for us',
  'health guest post',
  'author guidelines',
  'submit an article',
  'contribute',
  'guest posting',
  'write for me',
  'submit a guest post',
  'guest article',
  'guest contributor',
  'become a contributor',
  'contribute an article',
  'guest author',
  'accepting guest posts',
  'publish your article',
  'submit your content',
  'become a guest blogger',
  'guest blogging',
  'guest blogging health',
  'editorial guidelines',
  'submission guidelines',
  'contributors wanted',
  'looking for writers',
  'guest post guidelines',
  'sponsored post',
  'paid guest post',
  'guest post',
  'sponsored articles'
];

function parseContactKeywords() {
  const seen = new Set(), keywords = [];
  $('contact-keywords').value.split(/\r?\n/).forEach(line => {
    const keyword = line.trim();
    const key = keyword.toLowerCase();
    if (keyword && !seen.has(key)) { seen.add(key); keywords.push(keyword); }
  });
  return keywords;
}

function parseOpportunityQueries() {
  const seen = new Set(), queries = [];
  $('op-queries').value.split(/\r?\n/).forEach(line => {
    const query = line.trim();
    const key = query.toLowerCase();
    if (query && !seen.has(key)) { seen.add(key); queries.push(query); }
  });
  return queries;
}

function updateOpportunityQueryCount() {
  const count = parseOpportunityQueries().length;
  $('op-query-count').textContent = `${count} ${count === 1 ? 'query' : 'queries'}`;
}

function setOpportunityStatus(text) {
  let status = $('op-status');
  if (!status) {
    const progress = document.querySelector('.opportunity-progress');
    if (!progress) throw new Error('Opportunity status is unavailable: missing progress indicator.');
    status = document.createElement('div');
    status.id = 'op-status';
    status.className = 'opportunity-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    progress.insertAdjacentElement('afterend', status);
  }
  status.textContent = text;
}

function setOpportunityProgress(value) {
  const progress = $('op-progress-fill').parentElement;
  const n = Math.max(0, Math.min(100, Math.round(value)));
  $('op-progress-fill').style.width = n + '%';
  progress.setAttribute('aria-valuenow', String(n));
}

function updateOpportunityActions() {
  const disabled = domainRunning || opportunityRunning || !opportunityRecords.length;
  $('op-copy').disabled = disabled;
  $('op-send').disabled = disabled;
  $('op-export').disabled = disabled;
}

function setOpportunityRunning(on) {
  opportunityRunning = on;
  $('start').disabled = on || domainRunning;
  $('op-start').disabled = on || domainRunning;
  $('op-stop').disabled = !on;
  $('op-queries').disabled = on || domainRunning;
  $('op-max-sites').disabled = on || domainRunning;
  $('op-serp-pages').disabled = on || domainRunning;
  $('excluded-domains').disabled = on || domainRunning;
  $('excluded-domains-save').disabled = on || domainRunning;
  $('op-load-samples').disabled = on || domainRunning;
  $('contact-keywords').disabled = on || domainRunning;
  updateOpportunityActions();
  $('mx-toggle').disabled = on || domainRunning;
  $('retry').disabled = on || domainRunning;
  $('resume').disabled = on || domainRunning;
  $('discard').disabled = on || domainRunning;
  $('clear').disabled = on || domainRunning;
  $('btn-clear-input').disabled = on || domainRunning;
  updateToolSelectorDisabled();
}

function waitForTabComplete(tabId, timeout, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    const onRemoved = id => {
      if (id === tabId) finish(new Error('Google search tab was closed.'));
    };
    const onAbort = () => finish(new DOMException('Discovery stopped', 'AbortError'));
    const timer = setTimeout(() => finish(new Error('Google search page timed out')), timeout);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// Injected into the Google results tab; intentionally reads only organic result links.
async function scrapeGoogleResults(excludedDomains) {
  if (!Array.isArray(excludedDomains)) throw new Error('Domain exclusions could not be loaded.');
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const body = () => (document.body && document.body.innerText || '').slice(0, 12000);
  const isBlocked = () => {
    const text = (document.title + ' ' + body()).toLowerCase();
    return /unusual traffic|automated quer(?:y|ies)|our systems have detected|sorry\/index|before you continue to google|consent\.google/.test(text) ||
      /google\.[a-z.]+\/sorry/i.test(location.href);
  };
  for (let i = 0; i < 6 && !document.querySelector('a h3'); i++) {
    if (isBlocked()) return { blocked: true, reason: 'Google verification or consent is required.' };
    await wait(500);
  }
  if (isBlocked()) return { blocked: true, reason: 'Google verification or consent is required.' };

  const results = [], seen = new Set();
  let organicCount = 0;
  const excluded = excludedDomains;
  const isPublicHost = host => host.includes('.') && !host.includes(':') &&
    !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) &&
    !/(^|\.)((localhost|local|internal|test|invalid|example|onion))$/i.test(host);
  for (const a of document.querySelectorAll('a')) {
    const h3 = a.querySelector('h3');
    if (!h3) continue;
    organicCount++;
    let u;
    try { u = new URL(a.href, location.href); } catch (e) { continue; }
    if (u.hostname === location.hostname && u.pathname === '/url') {
      const target = u.searchParams.get('q') || u.searchParams.get('url');
      try { if (target) u = new URL(target); } catch (e) { continue; }
    }
    if (!/^https?:$/.test(u.protocol)) continue;
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    u.hash = '';
    if (!isPublicHost(host) || u.username || u.password || /^google\.[a-z.]+$/i.test(host) ||
      excluded.some(d => host === d || host.endsWith('.' + d)) || seen.has(u.href)) continue;
    seen.add(u.href);
    results.push({ url: u.href, title: (h3.innerText || h3.textContent || '').trim().slice(0, 240) });
    if (results.length >= 10) break;
  }
  return { blocked: false, results, organicCount };
}

function isGoogleVerificationPage() {
  const text = ((document.title || '') + ' ' + (document.body && document.body.innerText || '').slice(0, 12000)).toLowerCase();
  return /unusual traffic|automated quer(?:y|ies)|our systems have detected|sorry\/index|before you continue to google|consent\.google/.test(text) ||
    /google\.[a-z.]+\/sorry/i.test(location.href);
}

async function waitForGoogleVerification(tabId, signal) {
  const deadline = Date.now() + GOOGLE_VERIFICATION_WAIT_MS;
  let pollErrors = 0;
  while (!signal.aborted && Date.now() < deadline) {
    let tab = null;
    try { tab = await chrome.tabs.get(tabId); } catch (e) { tab = null; }
    if (!tab) {
      const closed = new Error('The Google verification tab was closed. Discovery stopped; collected domains are kept.');
      closed.code = 'GOOGLE_TAB_CLOSED';
      throw closed;
    }
    if (typeof tab.url === 'string' && tab.url && !/^https:\/\/(?:[a-z0-9-]+\.)*google\.[a-z.]+(?:\/|$)/i.test(tab.url)) {
      const away = new Error('The Google verification tab navigated away from Google. Discovery stopped; collected domains are kept.');
      away.code = 'GOOGLE_TAB_CLOSED';
      throw away;
    }
    if (tab.status === 'complete') {
      try {
        const [check] = await chrome.scripting.executeScript({ target: { tabId }, func: isGoogleVerificationPage });
        pollErrors = 0;
        if (check && check.result === false) return;
      } catch (e) {
        // Google is mid-redirect right after the check is solved ("frame was removed" etc.): keep polling.
        if (++pollErrors > 30) throw new Error('Could not read the Google tab while waiting for verification: ' + ((e && e.message) || e));
      }
    }
    await pauseDiscovery(1000, signal);
  }
  if (signal.aborted) throw new DOMException('Discovery stopped', 'AbortError');
  const error = new Error('Timed out waiting for Google verification. The batch stopped and collected domains remain listed. The Google tab is still open; solve the check before rerunning.');
  error.code = 'GOOGLE_VERIFY_TIMEOUT';
  throw error;
}

async function readGoogleResults(tabId, signal, onVerification, excludedDomains) {
  let [injected] = await chrome.scripting.executeScript({ target: { tabId }, func: scrapeGoogleResults, args: [excludedDomains] });
  let page = injected && injected.result;
  if (!page) throw new Error('Could not read the Google search page.');
  while (page.blocked) {
    try {
      const shown = await chrome.tabs.update(tabId, { active: true });
      if (shown && typeof shown.windowId === 'number' && chrome.windows) await chrome.windows.update(shown.windowId, { focused: true, drawAttention: true });
    } catch (e) { /* the wait loop below reports a closed tab */ }
    onVerification();
    await waitForGoogleVerification(tabId, signal);
    for (let attempt = 0; ; attempt++) {
      try {
        [injected] = await chrome.scripting.executeScript({ target: { tabId }, func: scrapeGoogleResults, args: [excludedDomains] });
        break;
      } catch (e) {
        if (attempt >= 3) throw e;
        await pauseDiscovery(1000, signal);
      }
    }
    page = injected && injected.result;
    if (!page) throw new Error('Could not read the Google search page after verification.');
  }
  return page;
}

async function searchGoogle(query, signal, pagesPerQuery, excludedDomains, onPage, onResults, onVerification) {
  if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.scripting) {
    throw new Error('Google search needs the extension to run in Chrome.');
  }
  if (signal.aborted) throw new DOMException('Discovery stopped', 'AbortError');
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
  if (!tab || typeof tab.id !== 'number') throw new Error('Could not open a Google search tab.');
  const tabId = tab.id;
  let keepTab = false;
  opportunityTabId = tabId;
  const loadCtl = new AbortController();
  const abortLoad = () => loadCtl.abort();
  if (signal.aborted) abortLoad();
  else signal.addEventListener('abort', abortLoad, { once: true });
  try {
    for (let pageIndex = 0; pageIndex < pagesPerQuery; pageIndex++) {
      if (signal.aborted) throw new DOMException('Discovery stopped', 'AbortError');
      onPage(pageIndex + 1);
      const searchUrl = new URL('https://www.google.com/search');
      searchUrl.searchParams.set('q', query);
      searchUrl.searchParams.set('num', String(GOOGLE_RESULTS_PER_PAGE));
      if (pageIndex > 0) searchUrl.searchParams.set('start', String(pageIndex * GOOGLE_RESULTS_PER_PAGE));
      const loaded = waitForTabComplete(tabId, GOOGLE_PAGE_TIMEOUT_MS, loadCtl.signal);
      try {
        await chrome.tabs.update(tabId, { url: searchUrl.href });
        await loaded;
      } catch (e) {
        loadCtl.abort();
        await loaded.catch(() => {});
        throw e;
      }
      if (signal.aborted) throw new DOMException('Discovery stopped', 'AbortError');
      const page = await readGoogleResults(tabId, signal, () => {
        keepTab = true;
        onVerification(pageIndex + 1);
      }, excludedDomains);
      keepTab = false;
      const shouldContinue = onResults(Array.isArray(page.results) ? page.results : [], page.organicCount);
      if (!shouldContinue || pageIndex + 1 >= pagesPerQuery) break;
      await pauseDiscovery(jitter(GOOGLE_PAGE_PAUSE_MS), signal);
    }
  } finally {
    signal.removeEventListener('abort', abortLoad);
    if (opportunityTabId === tabId) opportunityTabId = null;
    // The tab stays open only when verification timed out (so the person can solve it); Stop always cleans up.
    if (!keepTab || signal.aborted) await chrome.tabs.remove(tabId).catch(() => {});
  }
}

function pauseDiscovery(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve();
    }
    function stop() {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      reject(new DOMException('Discovery stopped', 'AbortError'));
    }
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

function addOpportunityCandidate(found, query, maxSites, excludedDomains) {
  let u;
  try { u = new URL(found.url); } catch (e) { return null; }
  if (!isHttp(u.href) || u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, ''), hostname = host.replace(/^www\./, ''); // host keeps www. for display / Finder
  if (!hostname.includes('.') || hostname.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) ||
    /(^|\.)((localhost|local|localdomain|internal|intranet|private|test|invalid|example|onion|home|lan|corp|arpa))$/i.test(hostname)) return null;
  if (isDomainExcluded(hostname, excludedDomains)) return null;
  const existing = opportunityRecords.find(x => x.domain === hostname);
  if (existing) {
    if (!existing.queries.includes(query)) existing.queries.push(query);
    existing.row.cells[0].textContent = existing.queries.join(' · ');
    return existing;
  }
  if (opportunityRecords.length >= maxSites) return null;

  u.hash = '';
  const record = {
    domain: hostname,
    host,
    siteUrl: u.origin,
    url: u.href,
    title: found.title || u.href,
    queries: [query],
    row: document.createElement('tr')
  };
  const row = record.row;
  row.insertCell().textContent = query;
  const siteCell = row.insertCell();
  const siteLink = document.createElement('a');
  siteLink.href = record.siteUrl;
  siteLink.target = '_blank';
  siteLink.rel = 'noopener noreferrer';
  siteLink.className = 'opportunity-site-link';
  siteLink.textContent = host;
  siteCell.appendChild(siteLink);
  const pageCell = row.insertCell();
  const pageLink = document.createElement('a');
  pageLink.href = record.url;
  pageLink.target = '_blank';
  pageLink.rel = 'noopener noreferrer';
  pageLink.title = record.url;
  pageLink.className = 'opportunity-source-link';
  pageLink.textContent = record.title;
  pageCell.appendChild(pageLink);
  const copyCell = row.insertCell();
  const copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.className = 'opportunity-copy';
  copyButton.textContent = 'Copy';
  copyButton.setAttribute('aria-label', 'Copy domain ' + hostname);
  copyButton.onclick = async () => {
    try { await navigator.clipboard.writeText(hostname); toast('Domain copied'); }
    catch (e) { toast('Clipboard access is unavailable', true); }
  };
  copyCell.appendChild(copyButton);
  $('op-rows').appendChild(row);
  $('op-empty').hidden = true;
  opportunityRecords.push(record);
  return record;
}

function getOpportunityDomains() {
  return [...new Set(opportunityRecords.map(record => record.host || record.domain))];
}

async function copyOpportunityDomains() {
  const domains = getOpportunityDomains();
  if (!domains.length) { toast('No domains to copy', true); return; }
  try {
    await navigator.clipboard.writeText(domains.join('\n'));
    toast(`Copied ${domains.length} domains`);
  } catch (e) { toast('Clipboard access is unavailable', true); }
}

function sendOpportunityDomainsToFinder() {
  const discovered = getOpportunityDomains();
  if (!discovered.length) { toast('No domains to send', true); return; }
  const merged = $('domains').value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const domainKey = value => norm(value);
  const existing = new Set(merged.map(domainKey));
  discovered.forEach(domain => {
    const key = domainKey(domain);
    if (!existing.has(key)) {
      existing.add(key);
      merged.push(domain);
    }
  });
  $('domains').value = merged.join('\n');
  $('domains').oninput();
  selectTool('domains');
  $('domains').focus();
  toast(`Added ${discovered.length} discovered domains to Domain Finder`);
}

function exportOpportunityDomains() {
  const rows = opportunityRecords.map(record => ({
    'Search queries': record.queries.join(' | '),
    Domain: record.host || record.domain,
    Website: record.siteUrl,
    'Search result page': record.url,
    'Page title': record.title
  }));
  if (!rows.length) { toast('No domains to export', true); return; }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Domains');
  XLSX.writeFile(wb, 'guest_post_domains_' + stamp() + '.xlsx');
  VefogixUsage.track('opportunity-export-domains-xlsx', rows.length);
  toast(`Exported ${rows.length} domains`);
}

async function discoverOpportunities() {
  if (domainRunning || opportunityRunning) return;
  const queries = parseOpportunityQueries();
  if (!queries.length) { toast('Enter at least one Google query', true); $('op-queries').focus(); return; }
  if (queries.length > MAX_OPPORTUNITY_QUERIES || queries.some(q => q.length > 512)) {
    toast(`Use at most ${MAX_OPPORTUNITY_QUERIES} queries, each no longer than 512 characters`, true);
    return;
  }
  const pagesPerQuery = Number($('op-serp-pages').value);
  if (!Number.isInteger(pagesPerQuery) || pagesPerQuery < 1 || pagesPerQuery > MAX_SERP_PAGES) {
    toast(`SERP pages per query must be between 1 and ${MAX_SERP_PAGES}`, true);
    $('op-serp-pages').focus();
    return;
  }
  const maxSites = Number($('op-max-sites').value);
  if (!Number.isInteger(maxSites) || maxSites < 1 || maxSites > 1000) {
    toast('Max unique domains must be between 1 and 1000', true);
    $('op-max-sites').focus();
    return;
  }

  opportunityRecords = [];
  const excludedDomains = opportunityExcludedDomains.slice();
  $('op-rows').textContent = '';
  $('op-empty').hidden = false;
  setOpportunityProgress(0);
  opportunityCtl = new AbortController();
  const signal = opportunityCtl.signal;
  let searchError = '', queriesCompleted = 0, reachedLimit = false;
  const failedQueries = [];
  const isFatal = e => !!e && (e.code === 'GOOGLE_VERIFY_TIMEOUT' || e.code === 'GOOGLE_TAB_CLOSED' || /needs the extension/.test(e.message || ''));
  setOpportunityRunning(true);

  try {
    setOpportunityStatus('Starting Google search…');
    VefogixUsage.track('opportunity-search', queries.length);
    for (let i = 0; i < queries.length && !signal.aborted; i++) {
      const query = queries[i];
      const seenForQuery = new Set();
      let queryError = null, finished = false;
      for (let attempt = 0; attempt <= MAX_QUERY_RETRIES && !finished && !signal.aborted; attempt++) {
        let completedPages = 0;
        try {
          if (attempt > 0) {
            setOpportunityStatus(`Query ${i + 1}/${queries.length} hit a temporary problem (${queryError.message}). Retrying (${attempt}/${MAX_QUERY_RETRIES})…`);
            await pauseDiscovery(jitter(GOOGLE_RETRY_PAUSE_MS), signal);
          }
          await searchGoogle(query, signal, pagesPerQuery, excludedDomains,
            pageNumber => {
              setOpportunityStatus(`Google query ${i + 1}/${queries.length} · results page ${pageNumber}/${pagesPerQuery}: ${query}`);
            },
            (found, organicCount) => {
              let fresh = 0;
              found.forEach(item => {
                if (!seenForQuery.has(item.url)) { seenForQuery.add(item.url); fresh++; }
                addOpportunityCandidate(item, query, maxSites, excludedDomains);
              });
              completedPages++;
              setOpportunityProgress(((i + completedPages / pagesPerQuery) / queries.length) * 100);
              reachedLimit = opportunityRecords.length >= maxSites;
              // No organic results at all, or a page that repeats what we already have = end of Google's list for this query
              const organic = typeof organicCount === 'number' ? organicCount : found.length;
              const endOfResults = organic === 0 || (found.length > 0 && fresh === 0);
              return !reachedLimit && !endOfResults;
            },
            pageNumber => {
              setOpportunityStatus(`Google verification required for query ${i + 1}/${queries.length}, page ${pageNumber}. Solve it in the Google tab that was brought forward; the run resumes by itself (waits up to 5 minutes). Use Stop to cancel.`);
            });
          finished = true;
          queriesCompleted++;
        } catch (e) {
          if (signal.aborted) break;
          queryError = e || new Error('Google search could not be completed.');
          if (isFatal(queryError)) { searchError = queryError.message; break; }
        }
      }
      if (signal.aborted || searchError) break;
      if (!finished) {
        // A transient problem with one query must not cost the remaining queries: record it and carry on.
        failedQueries.push(query);
        setOpportunityStatus(`Query ${i + 1}/${queries.length} failed after ${MAX_QUERY_RETRIES + 1} attempts (${queryError.message}). Continuing with the next query…`);
      }
      if (reachedLimit) break;
      setOpportunityProgress((i + 1) / queries.length * 100);
      if (i + 1 < queries.length) {
        try { await pauseDiscovery(jitter(GOOGLE_QUERY_PAUSE_MS), signal); } catch (e) { break; }
      }
    }

    if (signal.aborted) {
      setOpportunityStatus(`Stopped. ${opportunityRecords.length} unique domains collected.`);
      return;
    }
    if (reachedLimit) setOpportunityProgress(100);
    if (!opportunityRecords.length) {
      const note = searchError || (failedQueries.length ? `${failedQueries.length} queries failed (Google page did not load or could not be read).` : '');
      setOpportunityStatus(note ? `No domains collected. ${note}` : 'No organic website results were found for these queries.');
      if (note) toast(note, true);
      return;
    }

    const outcome = searchError ? 'Stopped early' : 'Finished';
    const issue = searchError ? ` ${searchError}` : '';
    const failedNote = failedQueries.length
      ? ` ${failedQueries.length} ${failedQueries.length === 1 ? 'query' : 'queries'} failed and ${failedQueries.length === 1 ? 'was' : 'were'} skipped: ${failedQueries.slice(0, 5).join(' | ')}${failedQueries.length > 5 ? ' …' : ''}`
      : '';
    setOpportunityStatus(`${outcome}: ${opportunityRecords.length} unique domains from ${queriesCompleted}/${queries.length} queries${reachedLimit ? ' (domain limit reached)' : ''}.${issue}${failedNote}`);
    if (failedQueries.length && !searchError) toast(`${failedQueries.length} queries failed; see the status line`, true);
    VefogixUsage.track('opportunity-search-finished', opportunityRecords.length);
    if (searchError) toast(searchError, true);
  } catch (e) {
    setOpportunityStatus('Discovery failed: ' + ((e && e.message) || 'unexpected error'));
    toast('Opportunity discovery failed; see the status message', true);
  } finally {
    opportunityCtl = null;
    setOpportunityRunning(false);
  }
}

function stopOpportunityDiscovery() {
  if (opportunityCtl) {
    setOpportunityStatus('Stopping opportunity discovery…');
    opportunityCtl.abort();
  }
}

// Sample Domains for Quick Demo Testing
const SAMPLE_DOMAINS = [
  'stripe.com',
  'shopify.com',
  'github.com',
  'airbnb.com',
  'spotify.com',
  'notion.so'
];

function loadSampleDomains() {
  $('domains').value = SAMPLE_DOMAINS.join('\n');
  $('domains').oninput();
  toast('6 Sample domains loaded');
}

// Drag & Drop File Loader onto Textarea
function setupDragAndDrop() {
  const wrap = $('domains-wrapper');
  if (!wrap) return;

  ['dragenter', 'dragover'].forEach(name => {
    wrap.addEventListener(name, e => {
      e.preventDefault();
      e.stopPropagation();
      wrap.classList.add('drag-over');
    });
  });

  ['dragleave', 'drop'].forEach(name => {
    wrap.addEventListener(name, e => {
      e.preventDefault();
      e.stopPropagation();
      wrap.classList.remove('drag-over');
    });
  });

  wrap.addEventListener('drop', async e => {
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    const file = files[0];
    if (!/\.(txt|csv)$/i.test(file.name)) {
      toast('Please drop a .txt or .csv domain list', true);
      return;
    }
    const content = await file.text();
    $('domains').value += ($('domains').value.trim() ? '\n' : '') + content;
    $('domains').oninput();
    toast(`Loaded ${file.name}`);
  });
}

// Keyboard Shortcuts
function setupShortcuts() {
  document.addEventListener('keydown', e => {
    // Ctrl + Enter or Cmd + Enter to run
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      const opportunitySelected = $('tool-opportunity-finder').getAttribute('aria-pressed') === 'true';
      if (opportunitySelected && !$('op-start').disabled) {
        e.preventDefault();
        $('op-start').click();
        return;
      }
      if (!opportunitySelected && !$('start').disabled) {
        e.preventDefault();
        $('start').click();
      }
    }
    // '/' to focus search when not in textarea
    const t = e.target, typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      $('q').focus();
    }
  });
}

// Wire Up UI Events
window.addEventListener('DOMContentLoaded', () => {
  $('tool-domain-scanner').onclick = () => selectTool('domains');
  $('tool-opportunity-finder').onclick = () => selectTool('opportunities');
  selectTool('domains');
  setupCustomSelects();
  initTheme();
  setupPopoverDismissal();
  initExportColumnSettings();
  initCustomization();
  initResultEditing();
  initVersion();
  initMxToggle();
  $('contact-keywords').value = DEFAULT_CONTACT_KEYWORDS.join('\n');
  VefogixUsage.init('contact-finder');
  VefogixUsage.track('open');
  setupDragAndDrop();
  setupShortcuts();
  updateOpportunityQueryCount();

  $('op-queries').oninput = updateOpportunityQueryCount;
  $('op-load-samples').onclick = () => {
    $('op-queries').value = SUGGESTED_OPPORTUNITY_QUERIES.join('\n');
    updateOpportunityQueryCount();
    toast(`Loaded ${SUGGESTED_OPPORTUNITY_QUERIES.length} suggested queries`);
  };
  $('op-start').onclick = discoverOpportunities;
  $('op-stop').onclick = stopOpportunityDiscovery;
  $('excluded-domains-save').onclick = saveExcludedDomains;
  $('excluded-domains').value = opportunityExcludedDomains.join('\n');
  $('op-copy').onclick = copyOpportunityDomains;
  $('op-send').onclick = sendOpportunityDomainsToFinder;
  $('op-export').onclick = exportOpportunityDomains;

  $('dl').onclick = () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet(), 'Contacts');
    XLSX.writeFile(wb, 'contacts_' + stamp() + '.xlsx');
    VefogixUsage.track('export-xlsx', visibleResults().length);
    toast('Downloaded contacts.xlsx');
  };

  $('csv').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + XLSX.utils.sheet_to_csv(sheet(true))], { type: 'text/csv' }));
    a.download = 'contacts_' + stamp() + '.csv';
    a.click();
    VefogixUsage.track('export-csv', visibleResults().length);
    toast('Downloaded contacts.csv');
  };

  $('start').onclick = run;

  $('stop').onclick = () => {
    stopFlag = true;
    if (runCtl) runCtl.abort(); // cancels in-flight requests and render tabs right away
    $('stat').textContent = 'Stopping scan…';
  };

  $('retry').onclick = () => scanQueue(failedIdx(), true);
  $('resume').onclick = () => scanQueue(cur ? cur.domains.map((d, k) => k).filter(k => !results[k]) : [], false);
  $('discard').onclick = async () => {
    await store.discard();
    resetResults();
    toast('Saved scan discarded');
  };

  // Write whatever is still buffered when the tab is hidden or closed
  const flushNow = () => { store.flush(); };
  window.addEventListener('pagehide', flushNow);
  window.addEventListener('pagehide', () => { if (opportunityTabId !== null) chrome.tabs.remove(opportunityTabId).catch(() => {}); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushNow(); });

  $('clear').onclick = () => {
    if ($('start').disabled) return;
    $('domains').value = '';
    $('count').textContent = 'One domain per line';
    store.discard();
    resetResults();
    toast('Cleared all domains and results');
  };

  $('domains').oninput = () => {
    const list = parseList();
    const n = list.length;
    const excluded = list.filter(domain => isDomainExcluded(domain)).length;
    $('count').textContent = n
      ? `${n} valid ${n === 1 ? 'domain' : 'domains'}${excluded ? ` · ${excluded} excluded` : ''}`
      : 'One domain per line';
  };

  $('file').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    $('domains').value += ($('domains').value ? '\n' : '') + await f.text();
    $('domains').oninput();
    toast(`Loaded ${f.name}`);
    e.target.value = '';
  };

  $('q').oninput = filt;
  $('f').onchange = filt;
  updateExportButtons();

  // Search clear button
  const qClear = $('q-clear');
  if (qClear) {
    qClear.onclick = () => {
      $('q').value = '';
      filt();
      $('q').focus();
    };
  }

  // Load sample domain triggers
  const btnSample = $('load-sample');
  if (btnSample) btnSample.onclick = loadSampleDomains;

  const btnEmptySample = $('empty-load-demo');
  if (btnEmptySample) btnEmptySample.onclick = loadSampleDomains;

  // Clear input button
  const btnClearInput = $('btn-clear-input');
  if (btnClearInput) {
    btnClearInput.onclick = () => {
      if ($('start').disabled) return;
      $('domains').value = '';
      $('domains').oninput();
      toast('Domains cleared');
    };
  }

  restore();
});
