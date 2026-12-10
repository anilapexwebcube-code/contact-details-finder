# Contact Details Finder v3.1 — Audit Report

**Date:** 2026-10-20 · **Scope:** `app.js` (engine + UI), `app.html`, `manifest.json`

> **Update:** Phase 1 ho gaya (v3.2). Before/after numbers neeche **"F. Phase 1 results"** section me hain.

## Verdict (short me)

**Language problem nahi hai.** Tool slow aur kabhi-kabhi galat isliye hai kyunki:

1. Har domain par **zarurat se 5-10x zyada requests** jaati hain (sitemaps hamesha, 28 guess URLs, failed requests count nahi hote).
2. **Smart mode bahut jaldi browser tabs khol deta hai** — jis bhi site par email/phone nahi mila, wahan 3 pages render hote hain.
3. Phone/email extraction **regex-only** hai — dates, GPS, timestamps phone ban jaate hain; joined text se fake emails bante hain.

Python/Go me rewrite karne se network wait kam nahi hoga — wahi galtiyan wahan bhi hongi. Pehle JS engine fix karo (yahi biggest win hai), language change baad me sirf tab socho jab regularly 10,000+ domains chalane ho.

---

## A. Speed issues

| # | Problem | Kahan | Asar |
|---|---------|-------|------|
| S1 | Sitemap/robots/WP-JSON **har mode me hamesha** fetch hote hain (`deep` hamesha `true`) — 3 sequential stages, har stage 6s timeout tak | `app.js:436`, `app.js:363-388` | Har domain par 6-13 extra requests, worst case +18s |
| S2 | Agar homepage par contact link nahi mila to **28 guess URLs** pool me (ek duplicate bhi: `/contact-us` + `/contact-us/`) | `app.js:333`, `app.js:390` | Zyada tar 404 — fir bhi sab fetch hote hain |
| S3 | `pages` sirf **successful** fetch par badhta hai — failed/404 count nahi hote, to loop tab tak chalta hai jab tak 10 successful pages na mil jaaye | `app.js:392-398` | Ek domain par 40-50 requests possible |
| S4 | Pages 4-4 ke batch me, `Promise.all` — **sabse slow page** poore batch ko rokta hai | `app.js:395` | Har batch me 8s tak wait |
| S5 | Early-exit sirf tab jab email **aur** phone dono mil jaaye — sirf-email wali sites hamesha 10 pages crawl karti hain | `app.js:402` | Bahut saari sites full budget khaati hain |
| S6 | Dead/hanging domain: https (8s + 12s retry) → http (8s + 12s) | `app.js:86-102`, `app.js:343` | Ek dead domain = ~40s tak |
| S7 | Response size ki koi limit nahi — 10-20MB pages poore download + parse | `app.js:95`, `app.js:108` | Memory + CPU spikes |
| S8 | Smart mode me render tab trigger hota hai jab bhi `!has(r)` — yaani har "No contacts" site par 3 rendered pages | `app.js:438-440` | Smart mode ka sabse bada time-sink |
| S9 | Render pass homepage se **dobara shuru** karta hai — fetch pass ne jo contact URL dhunda tha use reuse nahi karta | `app.js:440`, `app.js:344` | Duplicate kaam |
| S10 | Render tab `status` ko 250ms polling, fixed sleeps; minimized window ke tabs me Chrome timers ko ~1s tak throttle karta hai, to 400ms sleeps bhi lambe ho jaate hain. Images/fonts/videos bhi load hote hain | `app.js:134-158` | Har render page 4-15s+ |
| S11 | Pool key full `href` hai, `ukey` nahi — `/contact` aur `/contact/` dono ek hi batch me fetch | `app.js:358-360`, `app.js:393-394` | Duplicate fetch |
| S12 | Har domain complete hone par `filt()` **saari rows** ka `textContent` padhta hai → O(n²) | `app.js:575`, `app.js:578-597` | 1000+ list par UI lag |
| S13 | Har row ka favicon Google se turant load hota hai (lazy nahi) — 5000 rows = 5000 image requests crawl ke saath compete karte hain (aur domain list Google ko jaati hai) | `app.js:640` | Bandwidth waste |
| S14 | Stop button sirf naye kaam rokta hai — chalu fetches timeout tak chalte rehte hain | `app.js:920-923` | Stop slow lagta hai |

## B. Accuracy issues (test se confirm kiye)

Ye sab **real `app.js` code** ko Node me load karke test kiye gaye:

| # | Input | Tool ka output | Hona chahiye |
|---|-------|----------------|--------------|
| A1 | `<a>info@acme.com</a><a>Call us</a>` (visible text join) | `info@acme.comcall` ❌ | `info@acme.com` |
| A2 | `Emailinfo@acme.in` | `emailinfo@acme.in` ❌ | `info@acme.in` |
| A3 | `Offer valid 31.12.2023 - 01.01.2024` | phone: `31.12.2023 - 01.01.2` ❌ | koi phone nahi |
| A4 | `Location: 28.6139 77.2090` (GPS) | phone: `28.6139 77.2090` ❌ | koi phone nahi |
| A5 | `id 1697040000` (timestamp) | phone: `1697040000` ❌ | koi phone nahi |
| A6 | `Best Hotel 2024 1234 rooms` ("ho**tel**" label match) | phone: `2024 1234` ❌ | koi phone nahi |
| A7 | `+91 98765 43210` aur `098765 43210` | 2 alag phones ❌ | 1 phone `+91 98765 43210` |
| A8 | Chhota contact page (<30KB) jisme reCAPTCHA script hai | **"blocked" maan ke skip** ❌ — email miss | page normal parse ho |
| A9 | `facebook.com/profile.php?id=100064` | `facebook.com/profile.php` ❌ (ID gaya) | ID ke saath |
| A10 | `twitter.com/someone/status/12345` | tweet URL profile ki jagah ❌ | `twitter.com/someone` |
| A11 | shopify.com ka apna `instagram.com/shopify` | drop ❌ (BAD list) | rakhna chahiye |
| A12 | URL `contactless-payments`, `touchscreen-guide` | contact score 10 / 6 ❌ | low score |
| A13 | Non-English contact pages: `lien-he`, `kapcsolat`, `otoiawase`, `联系`, `संपर्क` | score 0 ❌ | contact page |
| A14 | Cloudflare `href="/cdn-cgi/l/email-protection#..."` | handle hi nahi hota (sirf `data-cfemail`) ❌ | decode ho |

Code-reading se aur:

- **A15 — Social first-wins:** raw HTML regex (`app.js:288`) anchors se pehle chalta hai, aur pehla match jeet jaata hai (`app.js:204`). Blog post/embed me kisi aur ka Facebook link footer wale asli link ko hara deta hai.
- **A16 — Contact Page column galat ho sakta hai:** requested URL save hota hai, final URL nahi (`app.js:399`). Agar `/contact` → homepage redirect ya soft-404 hai, fir bhi "Contact Page = /contact" dikhega. `/about`, `/advertise`, `/guest-post` (score 5) bhi contact page maan liye jaate hain.
- **A17 — 8-9 digit local numbers miss** (Singapore, HK, Denmark, Norway): bina label ke min 10 digits chahiye (`app.js:318-323`).
- **A18 — Subdomain pages ignore:** `support.acme.com/contact` crawl nahi hota (`app.js:232`).
- **A19 — Bot detection weak:** `BLK` regex text-based hai (`app.js:75`). Cloudflare ka reliable signal `cf-mitigated: challenge` header aur 403/503 status check nahi hota.
- **A20 — Deep mode ≈ Smart mode:** fetch pass dono me same hai (`app.js:436`), sirf render budget alag. UI me "Deep scans sitemaps" likha hai, par wo har mode karta hai.

## C. Chhote security / robustness issues

- Scraped values `innerHTML` se render hote hain (`app.js:485`); `tel:` href ya `chat.whatsapp.com` href me HTML ho sakta hai. MV3 CSP scripts block karta hai, par HTML injection possible hai → `textContent` use karo.
- Favicon ka inline `onerror` MV3 CSP block karta hai — har row par console error, fallback kaam nahi karta (`app.js:640`).
- CSV export: `+91 ...` jaise phones Excel me formula ki tarah treat ho sakte hain → value mangle. Lambe digit numbers scientific notation ban sakte hain (`app.js:910-916`).
- Koi save/resume nahi — tab band/crash = poora run gaya. "Retry failed" option nahi.
- Unreachable ka reason nahi pata (DNS dead vs timeout vs SSL vs 403).

---

## D. Language question: kya rewrite karein?

| Option | Speed | Accuracy | Team ko dena | JS-heavy sites |
|--------|-------|----------|--------------|----------------|
| **JS Chrome extension (current, optimized)** ✅ | ≤5,000 domains ke liye kaafi | Same libraries available (`libphonenumber-js`) | ZIP load — jaise abhi | Asli Chrome tabs (best) |
| Python (asyncio + httpx + selectolax + phonenumbers + Playwright) | High, 100+ parallel | Same | Python + Playwright install karna padega | Playwright Chromium |
| Go single `.exe` (+ local web UI) | Highest | Same (`nyaruka/phonenumbers`) | Ek exe file | chromedp (Chrome chahiye) |

**Recommendation:** Phase 1 = JS me hi engine fix karo. Bottleneck network wait aur galat crawl strategy hai, CPU nahi. Phase 2 (optional) = Go/Python engine sirf tab jab regularly 10k+ domains raat bhar chalane ho ya server par run karna ho.

---

## E. Phase 1 fix plan (JS, same extension)

**Speed**
1. Request budget per domain (attempts count ho, sirf successes nahi) + per-domain time budget (~20s).
2. Sitemap/WP-JSON sirf tab jab homepage par contact link (score ≥ 9) na mile.
3. Guess list 28 → ~6 priority paths, pehla hit milte hi ruk jao.
4. Batch `Promise.all` hata ke sliding pool (per domain 3 parallel), subpage timeout 5s.
5. Smart early-exit: contact page crawl ho gaya + email mila → done.
6. Fast-fail: DNS/SSL error par retry nahi; home race me haara hua request abort.
7. Body streaming with 2MB cap.
8. Smart render sirf jab: shell site / blocked / contact page JS-rendered lage. Render sirf known contact URL ka (homepage se restart nahi).
9. Render tabs me images/fonts/media `declarativeNetRequest` se block; polling ki jagah `tabs.onUpdated`.
10. UI: sirf updated row filter karo; favicons `loading="lazy"`; Stop par global `AbortController`.
11. Concurrency setting (Fast mode me 20-30 workers).

**Accuracy**
1. `libphonenumber-js` — country (TLD/`<html lang>`/address se guess) ke hisaab se validate + E.164 normalize. Dates/GPS/IDs khatam, duplicates khatam.
2. Visible text text-nodes se banao (har node ke beech space) + email TLD validation → `info@acme.comcall` khatam.
3. Cloudflare `/cdn-cgi/l/email-protection#` decode.
4. Bot detection: `cf-mitigated` header + status code + specific challenge signatures. reCAPTCHA wale normal pages skip nahi honge.
5. Social: candidates collect karo, score karo (JSON-LD sameAs > header/footer > handle domain se match > count), profile URL normalize (`/status/...` hatao, `profile.php?id=` rakho).
6. Contact page: final URL use karo, soft-404/home-redirect detect karo, sirf score ≥ 9.
7. Multi-language contact keywords (Hindi, Vietnamese, Japanese, Chinese, Hungarian, Russian, Arabic…).
8. Confidence column: phone/email kahan se mila (`tel:`/JSON-LD = high, text = medium).
9. Optional: email domain MX check (DNS-over-HTTPS) — fake/dead domains filter.

**Proof:** Ek 50-domain benchmark set banake before/after numbers (time, requests/domain, found-rate, false positives) measure karenge. Upar ke speed estimates abhi tak **measured nahi** hain — mera estimate typical lists par 2-4x tez hai, benchmark se confirm hoga.

---

## F. Phase 1 results (v3.2)

### Kya badla

- **`engine.js` (naya):** poora crawler + extractor UI se alag. Wahi file extension me bhi chalti hai aur Node benchmark me bhi.
- **`app.js`:** ab sirf UI. Engine wala purana code hata diya.
- **`vendor/libphonenumber-max.js`:** Google libphonenumber ka JS port (MIT; Google ka phone metadata Apache-2.0). Dono license files `vendor/` me saath hain.
- **`tlds.js`:** IANA ki official TLD list (`info@acme.comcall` jaise fake emails rokne ke liye).
- **`manifest.json`:** version 3.2.0. Nayi permission `declarativeNetRequestWithHostAccess`: render tabs me images/fonts/videos block hote hain.
- **Benchmark + tests:** `01-Tools/contact-details-finder-bench/` (extension ke **bahar**, kyunki `node_modules` me `_` wale folders hain jo Chrome extension folder me reject kar sakta hai).

### Fixture tests (offline, deterministic)

Audit ka har bug + extra edge cases + mock websites:

| | v3.1 | v3.2 |
|---|---:|---:|
| Tests pass | **20 / 48** | **48 / 48** |
| Mock site, contact link homepage par | 10 requests | 4 |
| Mock site, koi contact link nahi | 36 requests | 13 |
| Mock site, email home par, 12 links | 17 requests | 4 |

### Live benchmark (51 real domains, dono 10 parallel, Node)

| Metric | v3.1 Fast | v3.2 Fast | v3.1 Smart | v3.2 Smart |
|---|---:|---:|---:|---:|
| Total time | 326 s | **30 s** | 337 s | **32 s** |
| Avg per domain | 31.8 s | **5.0 s** | 24.6 s | **5.9 s** |
| Requests per domain | 17.4 | **9.9** | 16.7 | **9.6** |
| Domains jo browser tabs kholte | – | – | 19 (har ek 3 pages tak) | **14** (1-2 targeted pages) |
| Junk phones (libphonenumber fail) | 4 | 2* | 3 | 2* |
| Junk emails (galat TLD / placeholder) | 2 | **0** | 2 | **0** |
| Non-profile social URLs | 1 | **0** | 1 | **0** |
| Contact page jo sach me contact URL hai | 27 / 40 | **31 / 35** | | |

\* dono vnexpress.net ke purane format wale numbers hain, jo v3.2 me "low confidence" column me jaate hain.

### Save/resume + "Retry failed" (section C wala gap)

- **Save:** scan chalte waqt domain list, mode aur har finished result IndexedDB me save hota hai (`app.js` → `store`). Writes batch me jaate hain (100 results ya 1.5 s): 5,000 domains = ~50 transactions. Tab band/reload par bacha hua batch bhi likh diya jaata hai (`pagehide`). Sirf crash par max ~1.5 s ka kaam dobara hoga.
- **Resume:** page khulte hi adhoora run mile to banner: **Resume** (sirf woh domains jinka result nahi hai, usi mode me) ya **Discard**. Purana table + export buttons turant wapas aate hain. Poora hua run bhi reload ke baad table + export ke saath restore hota hai.
- **Retry failed:** run ke baad amber button: sirf `Unreachable` / `Stopped` rows dobara, run wale mode me, rows apni jagah update hoti hain. Retry beech me stop kiya to purana result rehta hai.
- **Chhota fix:** Stop dabane par jo domains beech me the, woh pehle aadhe crawl ke saath "No contacts" ban jaate the (Retry unhe kabhi nahi uthata). Ab woh `Stopped` hote hain.
- **Do tabs:** naya run doosre tab me start ho to purana tab us run me nahi likhta (`localStorage` me run id).
- **Test:** `python -m http.server` + mocked `fetch`, browser me: mid-run reload → Resume ne sirf 16 bache domains fetch kiye; Retry ne sirf 5 dead domains; Stop/Discard/5,000-domain restore bhi check kiye. Engine untouched: `node fixtures.test.js new` → 48/48. Asli extension (chrome-extension:// origin) me abhi run nahi kiya.

**Counts kam kyun dikhte hain (main emails 128 → 101, phones 76 → 44):** v3.1 kisi bhi random page (blog posts, sitemap URLs) se sab kuch utha leta tha. Jin 5 domains par v3.1 ke paas phone tha aur v3.2 ke paas nahi, unme se 4 junk the: `1999-2026 37` (copyright saal), bombas ke product IDs, lemonde ka IP address `103.80.161.29`, aur pinchofyum ke ek blog post ka kisi aur brand ka number. Notion ke 20 "emails" template banane walon ke gmail the. Monzo ke 9 "phones" charity helplines thi. Asli loss: **elcorteingles.es ka phone** (gehre help sub-page par hai).

### Email domain check (MX, default on)

- **Kya karta hai:** sidebar me "Verify email domains" switch (v3.8.8 se default **on**; user ne off kiya to `localStorage` `cdf_mx = off` yaad rehta hai). On ho to har email domain ka MX record Cloudflare DNS-over-HTTPS (`cloudflare-dns.com/dns-query`, JSON) se dekha jaata hai. MX na ho to A/AAAA (RFC 5321 implicit MX). On karne par mile hue email domains Cloudflare ko jaate hain (sirf domain, poora email nahi). Default on isliye kiya kyunki galat/dead domain wale emails (jaise `info@energlaze.in`, asli `info@energlaze.ie`) team tak "main" email ban kar pahunch rahe the.
- **Result:** jis email ke domain par mail server nahi hai (NXDOMAIN, null MX `0 .`, ya MX/A/AAAA kuch nahi), woh **delete nahi hota**: "Other emails (low confidence)" me chala jaata hai (table me laal dashed chip), Notes me `No mail server: <domain>`. Timeout, network error, HTTP error, SERVFAIL ya Stop par email **kabhi neeche nahi jaata**.
- **Speed / requests:** ek run me har domain ek hi baar (cache + parallel scans ek hi chalti lookup share karte hain), timeout 5 s. Resolver blocked ho (8 failures lagatar) to us run me aur nahi poochta. Off ho to ek bhi DNS request nahi, result pehle jaisa.
- **Code:** `engine.js` → `CDF.mxChecker()` + `scan(domain, { ..., mxCheck })` (`true` ya run ka checker). `app.js` har run me naya checker banata hai; switch run ke dauraan lock rehta hai.
- **Test:** fixtures me 12 naye MX cases (mocked DoH, live DNS nahi): `node fixtures.test.js new` → **60/60** (v3.1 ke liye n/a, woh 20/48 hi). Browser me `python -m http.server` + mocked `window.fetch`: off → 0 DNS requests; on → NXDOMAIN aur null-MX wale emails low list + export me, A-record wala domain rakha, DoH down wala rakha, `gmail.com` do sites ke liye ek hi baar; hanging lookup par Stop ~10 ms me. Asli Cloudflare DoH aur chrome-extension:// origin me abhi nahi chalaya.

### Jo verify NAHI hua

- **Asli Chrome extension me run:** benchmark Node me chala. Browser tabs wala render path (`chromeRenderer`) aur image/font blocking real Chrome me test nahi hua, kyunki yahan se extension load nahi ho sakta.
- **Node vs Chrome:** Node ka TLS fingerprint alag hai, isliye kuch Cloudflare sites (shoutmeloud, budgetbytes, bluebottlecoffee…) Node ko block karti hain. Extension ke andar ye shayad khul jaayengi. lemonde.fr baar-baar benchmark chalane ke baad hamare IP ko 406 dene laga, dono engines ke liye.
- **20 parallel (Fast default):** 51 domains par fayda nahi dikha (sabse slow domain total time decide karta hai). Faayda 1000+ lists par aana chahiye. Measure nahi kiya.

### Abhi bhi baaki (Phase 2 ideas)

- ~~Results save/resume + "Retry failed" button~~ ho gaya (upar dekho).
- ~~Optional email MX check (DNS-over-HTTPS)~~ ho gaya (upar dekho).
- 10k+ domains regularly chalane ho to Go/Python CLI engine.


---

## G. v3.7 changes

- **Version:** `manifest.json` 3.7.0. Screen par badge ab `manifest.json` se khud padhta hai (`app.js` → `initVersion`), isliye aage se manifest badlo to screen ka version apne aap badal jayega.
- **Phones / WhatsApp numbers me leading `+` nahi:** `+55 61 3346 7689` → `55 61 3346 7689`. Table, copy, CSV, XLSX sab me. Sirf numbers: WhatsApp group / `wa.me/message` links waise hi rehte hain. Purane saved runs restore hote waqt bhi `+` hat jata hai (`noPlusRow`). Engine ka number detection / validation (libphonenumber) bilkul same hai, sirf output string badli.
- **Contact form detection (naya column "Contact Form" + export me `Contact form`, `Contact form link`):**
  - `Yes` = asli form mila: `<form>` me message box + field, ya enquiry/quote form, ya known plugin (CF7, WPForms, Gravity, Elementor, Fluent, Shopify...), ya Google Forms / Typeform / Jotform / HubSpot ka embed ya unka link. Button `Open Form` usi page / form ka link kholta hai.
  - `Likely` = form script mili (HubSpot / Tally ...) par form JavaScript se banta hai, fields nahi dikhe. Button `Check Form`.
  - `No` = dedicated contact page poora padha gaya aur usme koi form nahi.
  - `Unknown` ("Check manually") = pakka nahi bata sakte: koi contact page nahi mila, bot protection / slow page, JavaScript-only contact page, ya contact page par koi bahari frame.
  - Newsletter, search, login, checkout, blog comment aur product review forms ko contact form nahi maana jata. reCAPTCHA ka hidden textarea ignore hota hai.
  - Smart / Deep mode me JavaScript-only contact page par form na mile to wo page browser tab me bhi kholkar dekha jata hai (Fast mode me nahi).
  - Sirf form wali site ab `No contacts` ki jagah `Found` hoti hai (form bhi ek contact hai).
- **Test (headless Chrome, mocked websites):** 23 form-classification cases pass; purana (v3.2) aur naya engine 42 scans (3 modes x 14 mock sites) par compare kiye: emails, social, contact page, address, notes sab same. Sirf `+` hata aur form-only site ka status `Found` hua. Asli websites par live test nahi hua (yahan network nahi tha).

## H. v3.7.5 source audit and v3.8.0 discovery feature

### Audit findings

- **Privacy — existing telemetry:** `vefogix-usage.js` obtains the signed-in Chrome account email and sends it, the extension/install identifiers, version, and usage events to Vefogix Studio. The extension also has `identity` / `identity.email` permissions. The telemetry does not include scanned contact data, but this identity transfer is worth making explicit to users.
- **Privacy — existing favicon requests:** the old results table requests each domain's favicon from Google's `s2/favicons` endpoint. That sends the scanned domain to Google; lazy loading reduces requests but does not remove this disclosure.
- **Accuracy — existing engine error handling:** v3.8.1 now exposes unexpected crawl, browser-render, MX, page-crawl, and site-discovery exceptions in the result notes and `Scan errors` export field. Ordinary network failures and blocked pages can still result in partial data and must be checked at their sources.
- **Robustness — fixed in v3.8.0:** `readBody()` previously appended an entire streamed chunk before checking the byte cap. A server sending a chunk larger than the cap could exceed the intended memory limit. It now truncates each chunk to the remaining allowance.
- **Browser side effects — existing renderer:** the rendered-page helper clicks controls whose text resembles “show/reveal phone/email/contact.” This may activate page behavior; the normal Fast mode does not use this renderer.
- Third-party minified libraries (`xlsx.full.min.js`, `vendor/libphonenumber-max.js`) were treated as dependencies, not manually audited line-by-line. Their bundled license files remain present.

### v3.8.0: query-driven opportunity discovery

- A separate **Guest-post opportunity finder** accepts one Google query per line and includes all **52** query examples supplied for Malaysia and Austria.
- Each query is opened in one background browser tab at a time; up to 10 organic result pages are read per query. Results are deduplicated by hostname and explicit non-default port, and capped at 250 unique sites (default 100).
- Localhost, reserved development hostnames, and IP-literal result URLs are excluded. The crawler also validates every URL before fetching it and does not follow HTTP redirects in discovery mode. Hostname checks cannot guarantee that a public-looking domain resolves to a public IP address.
- Each discovered site is scanned using the existing Fast / Smart / Deep crawl budgets. Browser rendering is disabled for this untrusted-result workflow because browser tabs follow redirects; JavaScript-only pages may therefore be missed. The table shows the matched opportunity page, public emails, phones, WhatsApp, contact page/form, social profiles, scan status, and links to the recorded evidence pages. Primary contact values use dark-green highlighting; low-confidence values remain visually distinct.
- Search terms and collected contacts are not added to usage telemetry. Google receives the search query as part of normal Google Search; the existing Vefogix telemetry behavior above is unchanged.
- Google verification/consent pages stop the query sequence and are shown for manual handling; the feature does not attempt to bypass them. The .xlsx export preserves the search page and contact-evidence URLs.
- **Accuracy caveat:** search ranking, site availability, hidden JavaScript content, and the existing extractor mean completeness or 100% accuracy cannot be guaranteed. Verify each contact at its linked source before use.

### Validation

- `node --check app.js` and `node --check engine.js`; manifest JSON parsed successfully.
- Mock checks covered organic-result filtering/deduplication, verification-page stop, search-tab cleanup/cancellation, candidate-row structure/safe text rendering, 52 presets, HTML ID wiring, and the streamed-body cap.
- Google and target-site behavior were not exercised in a live Chrome extension session, so the first live run should be a small query batch.

## I. v3.8.1 code-review fixes

- Discovery now starts the crawler from the complete matched result URL, preserving its scheme, port, path, and query string. Distinct non-default ports remain separate site candidates.
- The discovery crawler uses manual redirect handling and reports blocked redirects. Browser rendering is disabled for this untrusted-result workflow because browser tabs follow redirects before the destination can be checked; Smart/Deep scans can therefore miss JavaScript-only pages. The existing domain-input scanner retains its prior redirect and rendering behavior.
- Discovery input validation rejects IP-literal and reserved/local hostnames before a scan starts. This is hostname-level protection; extension JavaScript cannot guarantee that a public-looking hostname resolves to a public IP address.
- Unexpected engine exceptions are retained (bounded to ten details) in the result notes and exported `Scan errors` field instead of being silently discarded.
- Validation includes syntax/manifest checks and mock tests for manual redirect blocking, exact URL preservation, and surfaced scan errors. No live Chrome/network test was performed.

## J. v3.8.2 tool selector

- Added a two-button tool selector for the existing domain scanner and guest-post opportunity finder. Only the selected tool's panels are shown; the domain scanner remains the default.
- The selection is disabled while either tool is running so its progress and stop controls cannot be hidden mid-run. Switching tools preserves each tool's current inputs and results.
- UI behavior was checked in the browser: each selection displays its panel and hides the other.

## K. v3.8.3 discovery and keyword scanning

- The guest-post finder now stops after Google SERP collection and lists unique domains with their source query and result page. Users can copy the full domain list, copy one domain, export an XLSX, or merge the domains into the Domain Finder input without overwriting existing entries. Collection is capped at 10 organic results per query and 1,000 unique domains per run; Google verification stops the run rather than being bypassed.
- The Domain Finder now starts with the supplied guest-post phrases and allows users to edit/add phrases, one per line. Matching is case-insensitive and punctuation/hyphen tolerant across page URLs, titles, link text, and visible page text. Matching links receive crawl priority within the selected mode's existing page/time budget.
- Emails extracted from a matching page are marked dark green. Their matching phrases and source URLs remain available in the email details popup and contact export. Keyword settings are stored with the run and restored for resume/retry; old saved runs use the defaults.
- These changes do not guarantee complete or error-free results: Google only exposes a limited SERP, sites may block crawling or render content dynamically, and the engine's page/time budgets still apply. Verify emails and contact details at their source before outreach. No live Google/network test was performed.

## L. v3.8.4 accuracy review fixes

- Matching phrases in a crawl link's text or URL now travel with that candidate page. Emails extracted on its destination page retain the match and the actual source link URL, including during browser-rendered extraction; the email details popup and export show where the phrase matched.
- Removed the silent 20-main / 10-low email display limit so extracted email addresses and their keyword evidence remain available in results and export.
- Low-confidence email tooltips now distinguish metadata-only extraction from low-confidence visible text. The Deep mode label says “most thorough” rather than promising maximum accuracy.
- If the page, request, or time budget stops traversal while queued work remains, the result notes disclose that unvisited pages may contain more results.
- Accuracy is still bounded by search result limits, site availability, rendering, and the selected crawl budget; the tool cannot guarantee 100% accuracy or completeness. Verify each contact at its linked source.

## M. v3.8.5 Google discovery reliability

- Google verification no longer immediately terminates a batch. The challenged Google tab is brought forward and the run polls for manual completion for up to five minutes; the user can cancel with Stop. If the check times out or the tab is closed/navigated away, the extension reports the issue and preserves any domains already collected. It does not automate or bypass verification.
- Discovery now supports a selectable 1-10 SERP pages per query (10 organic results requested per page), defaulting to ten pages. It supports up to 100 unique input queries per run and still enforces the user-selected unique-domain cap (maximum 1,000). Google may return fewer results, omit later pages, or require additional verification; collecting every result in Google is not guaranteed.
- Queries and pages remain sequential to limit request bursts. The UI explains the ceilings and expected CAPTCHA wait. A 52-query batch is accepted; at the default ten pages it can request up to 5,200 organic result entries before deduplication, subject to Google's response and the 1,000-domain cap.
- Validation uses mocked Chrome tab/scripting APIs for pagination, a verification page that resolves after manual intervention, cancellation, and timeout handling. No live Google search was performed.

## N. v3.8.6 bug-fix pass (Google discovery reliability)

Reproduced with a mocked Chrome tabs/scripting API (6 scenarios; 4 failed before, 6/6 pass after):

- **One bad query killed the whole batch.** A page-load timeout, a closed tab or an unreadable page on any single query stopped all remaining queries. Now each query is retried up to 2 times, then recorded as failed and skipped; the status line lists the skipped queries. Only Stop, a verification timeout, or the verification tab being closed end the batch (collected domains are always kept).
- **Captcha solved, run still ended.** Polling the Google tab right after the check is solved can hit a mid-redirect page ("frame was removed"); this threw out of the wait loop. Polls now tolerate it (up to 30 s of consecutive errors) and the result read is retried. The whole browser window is focused (not just the tab) when verification is needed.
- **Pagination ran past the end.** An empty or repeated result page no longer triggers the remaining page requests for that query; a page that is only filtered-out sites (e.g. all Reddit/YouTube) still continues.
- **Pacing.** Fixed 0.9 s gaps replaced by randomised 2-4.5 s between pages and 4-8 s between queries to reduce captcha frequency (a 52-query, 10-page run now takes roughly 30-45 min).
- Stop now closes the Google tab; closing the finder page also closes it.
- `/` shortcut no longer steals keystrokes in other inputs (email-edit dialog, numeric fields).
- Domain scan: an unexpected exception no longer leaves the UI stuck in "running"; copy chips report clipboard failures instead of "Copied"; quoted CSV domains (`"example.com"`) are accepted.
- Version strings aligned (manifest, engine, badge).

Not changed, for decision: export columns default to Domain only; `safeRedirects` code path in engine.js has no caller since v3.8.3; `vendor.zip` (2 MB, contains a `.git` copy) should not ship in the extension folder; Vefogix telemetry sends the signed-in Chrome email.

## O. v3.8.7 crawl fixes (keyword pages, redirects, www)

Reproduced by running engine.js in Node (linkedom) against the live sites; old vs new on 11 domains, no regressions:

- **Contribute pages in other languages were never read** (kunnskapensfremtid.no: `bidra.html` holds `mail@futuritas.eu`). Links with no English contact/keyword word were dropped outright, and the default keywords are English. Now: multilingual contribute / write-for-us / guest-post words count in link scoring (bidra, gjesteinnlegg, gastbeitrag, schrijf voor ons, scrivi per noi...), the English keywords also match their translations in page URLs, titles and link text, and plain same-site pages are kept at the lowest priority (shallow first, feeds/logins/tags/pagination skipped) so a small site is read in full while no email is known. Result: No contacts -> Found, flagged as a keyword email.
- **Keyword pages starved the contact page** (vefogix.com: 8 of 8 pages went to "x-write-for-us" category pages, contact page never read). Keyword links now lose a little priority with each keyword page read, so contact/about pages get their turn; page budgets raised (Fast 10, Smart 12, Deep 20). Crawling still continues to keyword pages after an email is found.
- **yourpersonalai.no showed Unreachable.** It 301-redirects (.no -> .net -> ypai.ai, a rebrand) and every redirect to another brand was treated as failure. A homepage redirect is now followed and scanned at the new domain, noted as "Site redirects to ypai.ai (scanned there)"; parking / domain-sale / big-platform targets are still refused (the note names the target).
- **www. was stripped from input domains.** The Finder list and Google-discovery domains now keep `www.` as typed/found; `www.x.com` and `x.com` are still treated as one site for de-duplication and saved edits. The engine tries both `https://x.com` and `https://www.x.com` either way.

## P. v3.8.8 query-string pages (WordPress plain permalinks)

- **www.sspd.no showed No contacts** although its Contact page holds `b.e.dahl@odont.uio.no`. The site uses WordPress plain permalinks (`/?page_id=13`), and the page-identity key dropped the whole query string, so every `?page_id=N` link collapsed into the homepage key and was skipped as already visited. The key now keeps page-identifying parameters (`page_id`, `p`, `id`, `option`/`view`/`Itemid`, `route`, ...) and still drops tracking/sorting parameters. Result: No contacts -> Found (3 emails, contact page `?page_id=13`). No change on the earlier regression domains.
- **Unrelated emails were listed** (www.sspd.no: 5 emails; 2 of them, a university researcher and a Swedish event-registration desk, came from the News page and have nothing to do with the site). The engine kept every address it saw. A new outreach filter now shows only emails that reach the site itself:
  - kept: the site's own domain (or the same brand on another TLD), emails on a write-for-us / keyword page, and other-domain emails the site gives as its own - on the contact page, homepage/footer, an About / board / imprint page (a society's President and Secretary at their university address, a blogger's Gmail), or on 5+ pages. Contact / About pages only count near the top of the site (at most 2 folders deep), so deep directories of other people ("/om-oss/.../kontaktopplysninger-om-landets-stottekolleger/...") don't;
  - skipped: other-domain addresses that only appear in news, articles, event pages or deep directories, platform/vendor addresses (ad networks, apple.com...), and privacy@ / dpo@ / jobs@ / billing@-type addresses when a better one exists;
  - a staff directory shows the top 8 by priority (role addresses first) instead of 30+ names; keyword-page emails always stay;
  - the row note says how many were skipped; the skipped list is in the result as `emailsSkipped` (not shown).
- **Email labels show the person's position** when the page names it right before them: President / chair, Vice president, Secretary, Treasurer, Editor(-in-chief), Founder, Owner, CEO / director, Publisher, Board member (English + Nordic/German/French words).
- `contact@www.example.com` is read as `contact@example.com`.

Result on sspd.no: `b.e.dahl@odont.uio.no` (Secretary, also on the Contact page - best), `carl.hjortsjo@odont.uio.no` (President), `paularne@hordviks.no` (Treasurer); the 2 News-page addresses skipped. Checked on 25 domains (blogs, guest-post sites, associations): own-domain contacts unchanged; third-party, vendor and privacy@-type addresses dropped (legeforeningen.no: 20+ personal Gmail/Hotmail addresses of doctors in a support-colleague directory).
- **Email domain check default on.** Mistyped / dead email domains (a page saying `info@energlaze.in` - the domain does not exist; the company is `energlaze.ie`) were shown as normal emails because the MX check was off by default. It is now on by default; a user who turns it off keeps it off.
- **Export: every email in one column only.** The same address used to appear under Best email, Guest-post keyword-matched emails and Emails at once. Now each email goes in the first selected column of: Best email > Guest-post keyword-matched emails > Emails > Other emails (low confidence). A column that is switched off in "Export columns" claims nothing, so its emails still show in the next one. "Email labels" (email - label pairs) and the keyword evidence still name every email, since they describe emails rather than list them.
- **Version badge showed "v3.8 Pro".** The badge read the manifest version and cut it to two parts; it now shows the full version (v3.8.8 Pro).

## Q. v3.8.9 Japanese sites (1000-domain list, Book1.xlsx)

- **Do these sites really have no email?** Mostly yes. On an 80-domain random sample (smart mode), 25 gave a main email. An independent check of every other reachable site (homepage + up to 10 contact / company / about / privacy pages, looking for plain, full-width `＠`, `(at)`, `★`-style emails) found that almost all of them publish **only a contact form** (お問い合わせフォーム), which the tool already reports as "Contact form: Yes". Several show the address only as an image (kagoya.jp, fujitv.co.jp, itsc.ynu.ac.jp, bayfm.co.jp) - not readable without OCR. Form placeholders like "（例）info@onca.co.jp" and samples (`taro＠servantworks.jp`, `sample@...`, `info@example.com`) are rightly ignored.
- **Real misses fixed:** Japanese law makes a business publish its details on 特定商取引法に基づく表記 / 会社概要 / 運営者情報 pages, and the privacy policy names a contact desk (お客さま相談室) - these often carry the email when the contact page is a form. They were never given priority, and "お問合わせ" (a common spelling) was not recognised. Added: 問合わせ, 特定商取引, 特商法, 運営者情報, 運営会社, 会社概要, 会社情報, 企業情報, サイト運営, 当サイトについて, プライバシー, 個人情報 and romaji toiawase / tokusho / tokutei / gaiyo. trky.jp -> `info@trky.jp` (特定商取引法 page), bridal-biz.jp -> `info@bleu-c.jp` (operator, privacy page), comtri.jp -> `info@comtri.jp`. Sample: 25 -> 28 sites with a main email, no new unrelated emails.
- Technical / legal role words now also count inside an address (`iret-legal@`, `site-privacy@`), so they are not picked as the Best email.
- **Email order in the table:** Best email first, then keyword emails matched in the page URL (dark green), then those matched in the page title / content (light green), then the rest; low-confidence emails come after the main ones of the same colour.
- **Email "?" popup shows the keyword:** a "Picked for keyword(s)" section lists each guest-post keyword the email was picked for, where it matched (page URL / page title / page content / link text) and on which page, coloured like the chip.
- **"Unreachable" checked (34 Japanese domains).** Tested directly from the user's connection and, for some, from a Japan location: 2 domains do not exist (no DNS), 2 have no homepage (404), 15 refuse access (403/401 or a bot "Security check"), 12 do not answer at all from India but load from Japan (country block - e.g. www.jsme.or.jp, tamaliver.jp), 2 return 503. One was wrong: **www.jinsekigun.jp** is a normal town-office page that loads Imperva's `_Incapsula_Resource` script, which was taken as a bot check. A page with a real title and links is no longer treated as a challenge page (a real Incapsula challenge still is). It is now Found (contact form + phone).
- **Unreachable notes say why:** "Domain does not exist (no DNS record)", "Access refused (HTTP 403) - blocks automated visitors or visitors from your country", "No website at this address (HTTP 404)", "Server error (HTTP 503)", "Domain exists but the site does not answer from your location - often a country block ... try with a VPN of that country", "Bot protection detected". The DNS check uses the same Cloudflare DNS-over-HTTPS resolver as "Verify email domains" and only runs when that switch is on.
- **CSP errors on the extension's Errors page** ("Executing inline event handler violates the following Content Security Policy directive 'script-src 'self''", stack in `extract`). Reproduced in a page with the same CSP: Chrome logs one error per `onclick=` / `onerror=` attribute even inside an inert `DOMParser` document - nothing ever ran, it was blocked. The engine now renames `on*=` attributes to `data-cdf-on*=` before parsing (emails inside them are still read from the raw HTML), so no errors are logged.

## R. v3.8.10 emails built by JavaScript variables (www.medchem.be)

- **www.medchem.be showed no email** although its footer shows `info@LDOrganisation.com`. The address is not in the HTML: a script builds it, `var parain = "info"; var marin = "LDOrganisation.com"; document.write('<a href="mailto:' + parain + '@' + marin + '">')`. The engine only read the all-literal form (`"info" + "@" + "site.com"`). It now resolves simple string variables in inline scripts; when the script writes a `mailto:` link the email counts as a normal (structured) email. Result: Found, Best `info@ldorganisation.com` (LD Organisation runs the site).
- **Same organisation, other addresses:** once an other-domain email is accepted as the site's contact, other addresses at that same domain are kept too (e.g. `secretariat@ldorganisation.com` on an inner page) - never for Gmail / Outlook-type or platform domains, and privacy@ / gdpr@-type addresses still drop when a better one exists.
- **www.lagrangebalneo.be: email found but hidden as "unrelated".** The footer's "Contacter par email" link is empty in the HTML (`<a class="dynamic-mail-to">`, filled later by the booking platform's script), but the legal notice ("Ce site est édité par : La Grange ... Mail : lagrangebalneo&#64;gmail&#46;com") has it and the engine read it. The outreach filter then dropped it: a Gmail address on a page it did not know as the site's own. Legal-notice pages - which by law name the site's publisher - now rank like About pages (mentions légales, informations légales, legal notice / information, site notice, aviso / nota legal, note legali, wettelijke vermelding, juridische informatie, colofon, nota prawna, informacje prawne, pravni). Result: Best `lagrangebalneo@gmail.com` in Smart and Fast. A long article slug that merely mentions "legal notice" is still not counted.

### R2. v3.8.10 general fixes, so the medchem / lagrange kind of miss does not come back

- **One JavaScript email reader instead of one pattern.** A small evaluator (`jsStrings`) reads the string expressions of inline scripts, `javascript:` links and `onclick`-type handlers, without running them: variables (also `obj.prop`), `+` concatenation in any mix of literals and variables (`'info@' + domain`, `'mailto:' + u + '@' + d`), `+=`, `['info','site.com'].join('@')`, `[...].reverse().join('@')`, `String.fromCharCode(...)`, `"moc.etis@ofni".split('').reverse().join('')`, `.replace('[at]','@')`, `.concat()`, and escaped characters (`\x40`, `\u0040`, `&#64;`, `&#46;`). Every string it can work out is searched for emails. When the expression builds a `mailto:` link (or a short script writes one), the email counts as a normal link email. JSON / template script blocks are skipped. 16 hiding patterns plus 3 negative cases (`"react@" + "18.2.0"`, `"@" + handle`, JSON) are tested.
- **Email links filled in at runtime.** A link that says email / e-mail / courriel / correo / mail us / メール (class, id, title, aria-label or text) but has no address in the HTML (`<a class="dynamic-mail-to">`, `href="#"`, `javascript:`) marks its page. In Smart / Deep, when the site's own address is not known yet, that page (home first) is opened in the browser tab, where the real `mailto:` link exists. In Fast mode the result gets a note: "The site's email link is filled in by JavaScript (page) - use Smart / Deep mode". Share / newsletter / login links are ignored.
- **The filter keeps the site's own outside addresses.** (1) Brand in the address: the local part contains the site's brand (`lagrangebalneo@gmail.com` on lagrangebalneo.be, `lagrange.info@outlook.com` on la-grange.be) or is a long start of it (`lagrange@` for lagrangebalneo.be, 6+ letters, not a role word). These are found wherever the email sits on the site. (2) Owner words just before the address, on a page near the top of the site (depth 2 or less): édité par / éditeur / propriétaire / responsable (de la publication) / published by / publisher / owner / operated by / run by / Herausgeber / Inhaber / verantwortlich / Betreiber / titular / eigenaar / uitgever / titolare / 運営者 / 発行者 and others. The words must be within ~90 characters before the email with no other email in between, so a privacy policy saying "...maintained by AdThrive ... contact us at privacy@site and AdThrive at info@adthrive.com" does not let the ad network's address in. A news post deep in the site that mentions "the venue owner, paul@gmail.com" stays skipped.
- **Single-page extract** (`extractPage`) now treats the page it reads as the home page, so an outside address on that page is not dropped as "unrelated".
- **Checks:** 16/16 JS patterns + 3 negatives; mock sites (runtime link -> render -> `info@` found; Fast-mode note; brand Gmail on a deep page kept; owner-context Gmail kept; deep news-post Gmail skipped); live: www.medchem.be -> `info@ldorganisation.com`, www.lagrangebalneo.be -> `lagrangebalneo@gmail.com`; sspd.no, trky.jp, kunnskapensfremtid.no, lifehack.org, problogger.com, minimalistbaker.com, addictivetips.com, www.legeforeningen.no and 30 Japanese domains unchanged against v3.8.9.

### R3. Domain exclusions

- Google result collection excludes large platforms and marketplaces (including Freelancer, Medium, PeoplePerHour, Amazon, Flipkart, Upwork, and Fiverr) by domain and subdomain, so matching keywords do not surface these sites.
- The editable, saved exclusion list is available from the **Excluded domains** control in the header and applies to Opportunity Finder results and newly started Domain Finder scans. Excluded manually supplied domains are skipped with a status notification; existing results remain unchanged.

## S. v3.8.11 audit of the Dec 8 commits, keyword pages, email popup

Audit of the three commits after v3.8.10 (domain exclusions, OpenCart contact route, contact-page rendering). The exclusion feature checked out (applied to both tools, retry / resume reuse the filtered list). Fixed:

- **OpenCart contact route after a rebrand (bug).** The guessed `oldhost/index.php?route=information/contact` was queued as a score-10 contact link. When the old domain answers every URL with a copy of its homepage, it became the result's "contact page" instead of the real `/contact-us`, and because it counted as a strong link the scan also skipped its normal contact guesses and sitemap search. Now it is a low-priority guess, only tried when the new site shows no contact link, and kept only if the page really is OpenCart's contact form (a form posting to `route=information/contact`).
- **Browser renders in Smart mode.** The contact page was opened in a browser tab for every site without an email (about 1 in 3 reachable sites in a 1000-domain list), even when the crawler had already read the full page. It now goes to the browser only when it is (nearly) empty without JavaScript or a script writes an email into it (`document.write` / `innerHTML` with mailto, email-protection markup, a `<noscript>` email notice).
- **Version** bumped to 3.8.11 (the three commits had kept 3.8.10).

**Keyword pages the scan did not find.** A keyword page was found only when a page the crawler read linked to it. Now:
- With keywords set, the sitemap and the WordPress page list are always read (Fast / Smart read them only when the homepage had no contact link), and their addresses and titles are matched against the keywords, so `/write-for-us/` listed only in the sitemap gets keyword priority. Shallow pages rank above deep blog posts. When the homepage already links a contact page, the sitemap is read after those links, not at the same moment: the extra requests in one burst got www.aichi-u.ac.jp to answer HTTP 429 (too many requests) to everything; after a 429 the sitemap is skipped.
- A deep sitemap article whose slug starts with a contact word (`/article/cats/pet-health/contact-dermatitis-in-cats`) no longer counts as a contact page; it is still read while no email is known (petplace.com's only email is a mailto in its article template).
- If no keyword page turns up anywhere, the usual addresses of the user's first keywords are tried (`/write-for-us/`, `/guest-post/`, `/contribute/`...; 3 in Fast / Smart, 5 in Deep) - on English sites only (a Japanese site's `/write-for-us/` is a sure 404 that took a request slot from a real page: bl.takeshobo.co.jp).
- Not keyword pages any more (they used the page budget and turned emails green for the wrong reason): tag / author archives and paged lists (`/author/guest-post/page/3/`), and long article slugs that merely mention a keyword (`why-your-guest-post-gets-rejected`, `contribute-to-pet-welfare-this-holiday-season`) - in the URL and in link text. The site's own domain name no longer makes every page a keyword page (a subdomain still can).
- Checks: mock sites with the page only in the sitemap / linked nowhere - missed before, found now (Fast and Smart). 16 live blogs with a write-for-us page: most link it from the homepage, so both versions reach 14-15 of 16 (marketingprofs.com blocks automated visitors); petplace.com's unlinked page is now reached by the address guess; blog articles that only mention a keyword (makealivingwriting.com) are no longer read as keyword pages. Regression, 41 domains (10 test sites, petplace.com, 30 Japanese), old then new per domain: 38 identical, 3 with extra emails (addictivetips.com `nakodari@`, aichi-u.ac.jp 6 department addresses instead of `webmaster@`, legeforeningen.no one more board address).

**Email info popup.**
- Dark green email (a source page's URL has the keyword): no keyword list; the keyword is shown on that source page row, and keyword pages are listed right after Home and Contact.
- Light green email (keyword in a page title / content): at most 2 keywords, one per keyword - page title before content, a phrase ("write for us") before a lone word ("contribute"), then the user's keyword order.
- Not green: no keywords.
- The card never grows past the window (max 560 px, scrolls inside); at most 6 source pages are listed, with "+ N more pages" for a header / footer email.

## T. v3.8.12 keyword emails only from real guest-post pages, never from the footer

Reported on www.vefogix.com: `nova@vefogix.com` sits in the site footer, so it is on every page, and it was shown green (keyword email) because several pages had a keyword in their address ("/guest-posting-services/", "/marketplace/seo/guest-posts/"). A keyword in a URL, or any keyword somewhere on a page, says nothing about guest posts. New rule:

- **Only guest-post pages count.** A page is a guest-post page when (1) its title or main heading names it - "Write for Us", "Guest Post Guidelines", "Submit a Guest Post", "Become a Contributor" (a short heading with a keyword plus an invite word); a heading like "Guest Posting Services" (a seller's page) counts only if the page text also invites submissions; or (2) its own text invites guest posts - "we accept guest posts", "send your pitch to", "our guest post guidelines", "write for us". A keyword in the page address, in a link to the page, or a blog post that merely talks about guest posting does not make a guest-post page.
- **Only emails in the page's own content.** Emails in the header, footer, menu or sidebar (`<footer>`, `<header>`, `<nav>`, `<aside>`, their ARIA roles, and footer / sidebar / widget / copyright / menu classes) are not keyword emails, even on a guest-post page. On a site with no such markup, an email that also appears on 2+ other (non guest-post) pages is treated as the footer address. Links standing alone (menu items) are left out of the invite check, so a "Write for us" menu link on every page does not make every page a guest-post page.
- **Colours.** Dark green: on a guest-post page named by its title / heading (the keyword shows on that source page row). Light green: on a page whose content invites guest posts (popup shows at most 2 keywords). Old saved results with URL matches are no longer coloured.
- The address and link text of a page still decide which pages the crawler reads first - they just no longer make an email green.
- **Checks.** Mock sites (footer email on every page incl. the write-for-us page; a blog post at `/guest-post/` with an author email; a "Resources" page whose text invites guest articles; the same site built with plain `<div>` menus / footers), Fast / Smart / Deep: 6/6 - only the write-for-us email (dark green) and the invite-text email (light green) are keyword emails. Earlier mock suites (sitemap-only / unlinked keyword pages, JS emails, runtime links, OpenCart) unchanged. 17 live blogs, v3.8.11 vs v3.8.12 keyword emails:
  - vefogix.com `nova@` (footer) - no longer green;
  - unboundb2b.com `sales@` and redeagle.tech `hello@` (`<footer>`) - no longer green; redeagle's `editorial@` (in the page) stays;
  - gettingsmart.com `info@` (Contact page with a "write for us" menu link) and yourhealthmagazine.net `support@` (on 6 pages) / `publish@` (print-edition pages) - no longer green; `writeforus@` and the editor's Gmail stay;
  - makealivingwriting.com keeps only `editor@` (the guidelines page), tryforward.io only `info@tryforward.io` (in the page text);
  - techdogs, towardsanalytic, seeresponse, english-efl, petmedaily, bewrit unchanged.
  - All emails found are the same on all 17. Regression on 41 domains: 40 identical; sfrrj.umin.jp stopped answering during the run (timed out afterwards for both versions).

### T2. v3.8.13 blog posts and old saved results

- **Results saved before v3.8.12 kept their old green marking** (screenshot: `nova@vefogix.com` dark green, with "guest post" tags on Home, Contact, seller pages and a blog post, all from URL / title keyword hits). The app now shows keyword marking only for results scanned with the guest-post page rule (`keywordRule: 2`); older results show the emails without green until rescanned.
- **Blog posts / articles are never guest-post pages**, whatever they say about guest posting: WordPress single-post pages, Article / BlogPosting structured data, dated addresses (`/2021/05/...`), `/blog/` or `/news/` slugs of 4+ words, long article slugs. The one exception is a post that is itself titled "Write for Us" / "Guest Post Guidelines" (some sites publish that page as a post).
- Titles like "Write for Us: Read through our guidelines" are now read as "Write for Us" (split at the colon).
- Checks: mocks 6/6 (plus a blog post "How to Write a Guest Post" with "we accept guest posts" and an author email - not green; a "Write for Us" page published as a BlogPosting - green). All 6 vefogix.com pages from the screenshot: not guest-post pages. Live: the write-for-us pages of makealivingwriting, seeresponse, english-efl, petmedaily, towardsanalytic, unboundb2b, gettingsmart, redeagle, tryforward, techdogs recognised; 17-blog keyword emails as in T.

## U. v3.8.14 percent-encoded / base64 emails in scripts (voices.no)

- **voices.no showed no email** although its contact page (an Open Journal Systems journal) shows `hafo@norceresearch.no` twice (Principal and Support Contact). The address is not in the HTML: each box has `<script>document.write(unescape('%3c%61%20%68%72%65%66%3d%22%6d%61%69%6c%74%6f%3a...'))</script>` - the whole `<a href="mailto:...">` link percent-encoded. This is Smarty's standard `{mailto encode="javascript"}`, used by OJS and many other PHP sites, so it is fixed generally: the script reader (`jsStrings`) now also decodes `unescape(...)`, `decodeURIComponent(...)` / `decodeURI(...)` and `atob(...)` (base64), in any mix with the variables, `+`, `fromCharCode`, `split/reverse/join` it already read. Older Smarty's `eval(unescape('%64%6f%63...'))` (the encoded text is itself the `document.write` code) is read too. An email from a decoded `mailto:` link counts as a normal link email.
- Result: voices.no -> Found, `hafo@norceresearch.no`, in Fast, Smart and Deep (one email: both boxes show the same address).
- Checks: JS email tests 20/20 + 3 negatives (new: Smarty `document.write(unescape(...))`, Smarty 2 `eval(unescape(...))`, `decodeURIComponent('mailto%3A...')`, `atob('...')`); mocks unchanged.
- Regression, 45 domains (v3.8.11 then v3.8.14 per domain): voices.no fixed; all others the same. Three differences were not reproducible on a rerun: bl.takeshobo.co.jp and sfrrj.umin.jp (the site times out on and off) were identical, and legeforeningen.no's one board address shows in some runs and not others, depending on page order. The decoding only adds emails.

## V. v3.8.15 other ways of hiding an email

Asked whether a voices.no-type miss can come back, 14 common hiding methods were tested on a test page. 10 were read correctly: Cloudflare protection, HTML entities, `[at]`/`(at)`/"at ... dot" text, CSS-reversed text, percent / entity-encoded `mailto:` links, `data-user`/`data-domain`, the script tricks of R2 and U. Two failed and are fixed:

- **Junk hidden inside the address** (`team<span style="display:none">null</span>@site.com`): visitors see `team@site.com`, the engine read the WRONG address `teamnull@site.com`. A short hidden bit with no "@" (inline `display:none` / `visibility:hidden`, `hidden` attribute) is now skipped when reading page text. An email that is hidden until a click, and larger hidden blocks, are still read.
- **ROT13** (WordPress email-encoder plugins, `data-enc-email="vasb[at]fvgr.pbz"`, or a script that ROT13-decodes a string before writing the `mailto:` link): `data-*` attributes and the strings of scripts that decode ROT13 (`charCodeAt(0) + 13`, `rot13`) are decoded. A decoded address counts only when its encoded form is not a valid email itself, so a plain `data-email="info@site.org"` is never read a second way.
- Still not readable without a browser: an email shown only as an image, and heavy self-decoding scripts (Hivelogic Enkoder-type `eval` loops) - Smart / Deep's browser render can catch the latter when the page shows an email link filled in by script. A site with only a contact form has no email to find.
- Checks: 12/12 hiding methods; 7 negative cases (hidden email shown on click, plain `data-email`, `@handle` data attributes, long hidden block, a script with `+ 13` and a real email, hidden dot in text) unchanged; JS email tests 20/20 + 3 negatives; mocks unchanged.
- Regression, 45 domains (v3.8.11 then v3.8.15): voices.no fixed (U); otherwise only run-to-run variance: legeforeningen.no board addresses and techdogs.com's `amisha.dash@` (an author address on two articles; v3.8.11 finds it too when the scan reaches those articles) depend on which pages are read; sfrrj.umin.jp times out on and off.

## W. v3.8.16 why a domain is Unreachable (36 .bg domains)

A list of 36 Bulgarian (.bg) domains came back Unreachable. Checked one by one (DNS, http, https, and from a server outside the user's network):

| Reason | Domains |
|---|---|
| Site exists and works, but does not answer from the user's network (connection hangs; opens fine from a US server) - a country / network block | 17: *.start.bg (8), *.blog.bg (2), annual / periodicals.uni-sofia.bg, newserver.stil.bas.bg, www.bulstrad.bg, ejournal.vfu.bg, forum.investor.bg |
| Bot protection (security check page) | 8: www.mvr.bg, www.bta.bg, departments.unwe.bg, www.enbook.bg, meik98.bg, www.economic.bg, pcbuild.bg, www.libristo.bg |
| HTTP 403 refused | 2: www.globaltour.bg, journal.nsa.bg (answered normally at first, then refused after repeated test requests) |
| Domain does not exist | 2: bookvilla.bg, medii.parliament.bg |
| Broken site | 5: www.mrrb.bg, ipa-bgrs / ipa-bgtr.mrrb.bg (the ministry's own DNS servers do not answer), condex.bg (redirects to the placeholder `yourdomain.com`), ajaxsearch.partners.agoda.bg (invalid SSL certificate) |
| No homepage (HTTP 404) | www.heidenhain.bg |
| Reachable | epluse.ceec.bg -> Found `epluse@ceec.bg` (temporary failure in the user's run) |

The tool cannot reach a site that ignores the user's network; a VPN in the site's country can. What changed so the result says so:

- **The DNS check runs for every Unreachable domain**, not only with the email (MX) check on, so "does not exist" and "exists but does not answer" are told apart.
- **A hanging connection counts as "no answer"**, also when the browser reports it as a connection error after waiting (8+ s), instead of the vague "Connection failed (DNS / SSL / offline)".
- **Clear reasons with the country:** "Domain exists but the site does not answer from your network (timed out) - usually the site accepts visitors from its own country only; try again with a VPN in Bulgaria" (country from the domain ending: .bg Bulgaria, .jp Japan, .de Germany...; none for .com / .io-type endings); "Domain exists but the connection was refused or the secure (SSL) connection failed ..."; "Domain does not exist (no DNS record)".
- **HTTP 403 homepages are opened once in a browser tab in Smart mode** (Deep already did for fast failures); a real browser with the user's headers often gets in.
- Checks: the 36 domains give the reasons above; JS email tests, hiding-method negatives and mocks unchanged.
- Regression, 45 domains (v3.8.11 then v3.8.16): voices.no fixed (U); problogger.com, legeforeningen.no and techdogs.com differ as in earlier runs (which article / board pages are read); all others identical.

## X. v3.8.17 Unreachable reason in the row, blue (?) for keyword pages without an email

- **Unreachable reason under the status.** The reason was only in the Notes column (far right). It now shows in short under the red "Unreachable" badge - "No answer from your country - try a VPN in Bulgaria", "Bot protection", "Domain does not exist", "Connection / SSL error", "Access refused (HTTP 403)", "No homepage (HTTP 404)", "Server error (HTTP 503)", "Redirects to ..." - with the full note on hover. Notes column and export unchanged.
- **Blue (?) info icon.** When an email's source pages include pages with the user's keyword in their address (`/guest-posting-services/`, `/write-for-us/`) that show no email of their own - the email is there only in the header / footer / menu - its (?) icon is blue. Example: vefogix.com `nova@` (11 such pages), unboundb2b.com `sales@` (its `/write-for-us/` page has no email of its own - worth checking by hand, the page may use a form). Not blue: a green email, or when the keyword page shows any email in its own content (redeagle.tech `/blog/write-for-us` has `editorial@`, so its footer `hello@` stays grey).
- **In the popup** those pages are listed right after Home / Contact as blue rows with the keyword tag, under the note "Blue: N pages have your keyword in the address but no email of its own - this email is only in the page's header / footer. Check by hand."
- Results saved before v3.8.17 have no such data and show no blue.
- Checks: live vefogix.com / unboundb2b.com blue, redeagle.tech / seeresponse.com / gettingsmart.com / techdogs.com not; app helpers (12 reason texts, blue pages filtered to source pages, ordering, green email never blue, old results nothing); dark and light theme look checked on a static copy of the markup with the extension's stylesheet; JS email tests, hiding-method negatives and mocks unchanged.
- Regression, 45 domains (v3.8.11 then v3.8.17): voices.no fixed (U); the rest identical or run-to-run variance seen before (problogger.com, legeforeningen.no, techdogs.com - this time the old version had the extra author address -, diamond.jp one more department address, sfrrj.umin.jp timing out). This version only adds data for the blue icon; it does not change which emails are found.

## Y. v3.8.18 A page titled with the user's own keyword counts as a keyword page

- **Problem:** the user added `engage with us`; `usm.my/engage-with-us` (title "Engage with us", 9 addresses in its content) gave no green email. Since v3.8.12 a page counted only if its title also had a guest-post word ("write for us", "guidelines", "submit", "contribute"...) or its text invited guest posts - so a keyword the user typed that is not guest-post wording was read but never matched. And the site (Joomla) marks every page `"@type":"Article"` in its structured data, so the page was also taken for a blog post.
- **Fix:** when the page title or main heading (before " | Site name") **is** one of the keywords - same words, plural or singular - the page is a keyword page (dark green), also if the site marks it as an article. Seller words (`guest post`, `guest posting`, `guest blogging`, `guest article`, `sponsored ...`, `paid ...`) are excluded: a page titled "Guest Posting Services" is a seller's page and still needs an invitation in its text (vefogix unchanged). Headings that only contain a keyword ("Why engage with us matters") are unchanged.
- **Help text** under the keyword box rewritten: it still said dark green meant a keyword in the page URL (wrong since v3.8.13).
- Checks: usm.my with `engage with us` -> all 9 addresses green from the page title, without the keyword none (as before); vefogix / redeagle / makealivingwriting verdicts unchanged; JS email tests, hiding-method negatives and mocks unchanged.
- Regression (v3.8.17 then v3.8.18): green emails identical on 21 English blogs (vefogix, unboundb2b, redeagle, techdogs, gettingsmart, makealivingwriting...) with the default keywords; found emails identical on 46 domains except diamond.jp and 47news.jp (run-to-run variance seen before).

## Z. v3.8.19 Keyword "contact" and pages headed only by an h2

- **Problem:** with the keyword `contact`, `airhub.com/contact.html` (has `info@airhub.com` in its content) gave no green email. Two reasons: (1) the site uses the same title on every page ("Airhub Technologies Private Limited") and has no `<h1>` - the page heading "Contact Us" is an `<h2>`, which was not read; (2) v3.8.18 wanted the heading to be exactly the keyword, and "Contact Us" has one word more than "contact".
- **Fix:** (1) a page without `<h1>` whose address names a keyword (`/contact.html`) uses its first `<h2>` outside the header / menu / footer as its heading; (2) small filler words (us, me, with, our, the, a, an, page, here, now, today) are left out on both sides before comparing, so "Contact Us" = `contact`, "Advertise with us" = `advertise`. Seller words stay excluded as in Y.
- Checks: airhub.com with `contact` -> `info@airhub.com` green, without it grey; usm.my with `engage with us` still green; with `contact`, lifehack.org contact page addresses green, petplace.com not (its contact page has only a form); JS email tests, hiding-method negatives and mocks unchanged.
- Regression (v3.8.18 then v3.8.19), default keywords: green emails identical on 23 sites (21 English blogs + usm.my + airhub.com).

## AA. v3.8.20 millionairehabits.us: the write-for-us email was not green (layout class "right-sidebar")

Scan of millionairehabits.us (v3.8.19): `hello@` (contact page) BEST, `pitches@` (Write for Us page: "If you're ready to submit your guest post idea, email us at pitches@...") not green, with a **blue** (?) saying the write-for-us page has no email of its own - wrong, the email came from that page. Its reasons said "Looks like a person's name (owner / author)" and "Found on an about / support page", label "General contact".

- **Cause:** the theme (SmartMag) wraps the whole page content in `<div class="main ts-contain cf right-sidebar">`. "right-sidebar" is a layout setting (the page *has* a sidebar on the right), but the header / footer / sidebar test read the word "sidebar" and took the whole content - both emails - as sidebar boilerplate. So the write-for-us page "had no email in its content".
- **Fix:** layout settings on a wrapper (`right-sidebar`, `left-sidebar`, `has-sidebar`, `no-sidebar`, `sidebar-left`, `no-header`, `has-footer`...) no longer count as a sidebar / header / footer, and the walk up from an email stops at the page's content box (`entry-content`, `post-content`, `page-content`...). The same in the guest-page text reader.
- **Labels and priority:** `pitch@ / pitches@ / submissions@ / submit@ / guest@ / contribute@ / contributors@ / writers@ / writeforus@ / editorial@` are "Editorial / guest-post address" (same score as business addresses, no longer "person's name"); an email next to "guest post / write for us / submit your article / pitch us" text is labelled "Guest post / editorial submissions"; an email given in the content of a guest-post page gets "Given on a guest-post page" (+22) instead of "about / support page" - so it becomes BEST over the contact page's general address (millionairehabits `pitches@` 86 vs `hello@` 84).
- Checks: millionairehabits.us -> `pitches@` green (page title "Write For Us"), BEST, no blue; JS email tests, hiding-method negatives and mocks unchanged.
- Regression (v3.8.19 then v3.8.20): green emails identical on 23 other sites; found emails identical on 59 domains (only the order changed where a guest-post address moved up: towardsanalytic `writeforus@`, makealivingwriting `editor@`, yourhealthmagazine `writeforus@` now BEST); diamond.jp, bl.takeshobo.co.jp and 47news.jp differ as in earlier runs.

## AB. v3.8.21 businesstoday.in and properstar.in: details visible in a browser, missed by the tool

User report: both sites show their contact details from the homepage, the tool gave businesstoday.in only a phone and properstar.in "Partial". Not a recent regression: v3.8.4 (first commit) and v3.8.11 give the same.

- **properstar.in (Azure bot check):** the site answers automated visitors with Azure Front Door's JS check ("One moment, we're checking you're not a bot", title "Azure WAF", HTTP 403, 7.8 KB). The check was not recognised, so it was read as the homepage: no links, no contact page, only the social links a later step picked up - "Partial". A real browser passes the check by itself in ~5 s and shows a contact page with a HubSpot form, address and social links. **Fix:** "Azure WAF" title / "Azure WAF JS Challenge" are bot-check signatures (crawler and browser tab).
- **Browser tab for a bot-checked homepage never counted (all sites):** when the crawler never got in, the site name was still empty, and the page the browser tab read was compared with that empty name - so it was always thrown away as "another site". **Fix:** compare with the domain asked for. With both fixes, Smart / Deep read properstar.in in the browser: Found, contact page `/contact`, form "HubSpot", social links (tested with the pages saved from a real browser; Fast mode does not open tabs and reports "Bot protection").
- **businesstoday.in (Next.js page data):** `/contact-us` redirects to `/advertise-with-us`, whose sales team (5 names with `mailto:` links) is only in the page's Next.js data (`self.__next_f.push([1,"<div ...>"])`), drawn by the browser. **Fix:** email links inside HTML carried in a page's JSON data (Next.js `self.__next_f`, `__NEXT_DATA__`, other `application/json` scripts) are read like the page's own email links; bare addresses in data are still not read.
- **businesstoday.in (contact page on the publisher's site):** the homepage's "Contact us" link goes to `www.indiatodaygroup.com/contact.php#businesstoday`. **Fix:** when the site has no contact page of its own and the homepage's own "Contact" link (contact-like address, not social / platform) goes to another site, that page is read after the site's pages and given as the contact page. With `#section` only that section is read (its 2 addresses, not the 20 magazines on the page); without one only a page with at most 5 addresses (aajtak.in -> the same page without `#`: link given, addresses not taken). Note: "Contact page is on <host> (the homepage's "Contact" link goes there)".
- Result businesstoday.in: `business.tvtn@aajtak.com` (BEST), `editor@intoday.com`, 5 sales addresses, contact page = the publisher's section.
- Checks: JS email tests, hiding-method negatives and mocks unchanged.
- Regression (v3.8.20 then v3.8.21), 63 domains: found emails identical except businesstoday.in (+7) and properstar.in (crawler alone: "Bot protection" instead of "No contacts"); bl.takeshobo.co.jp, 47news.jp and gettingsmart.com (ask@ when the privacy page is reached - v3.8.20 the same) vary run to run.
- Seen, not changed: indiatoday.in takes a news story whose address contains "contact-monitoring" as its contact page (same in v3.8.20).

## AC. v3.8.22 wowpe.in: contact form "Check manually", email and phone low confidence

User report (Smart mode): wowpe.in shows `support@enantech.in` and the phone faded (low confidence), the form "Check manually", although the footer links "Contact Us" -> `wowpe.in/ContactUs` (form, Sales@ / Support@ / hr@wowpe.in, phone, WhatsApp). v3.8.20 gives the same.

- **Cause:** wowpe.in is an Angular app: every address answers 200 with the same empty shell. With no links in the shell, the tool tried its own guesses; `/contactus` (lower case) answered the shell and was taken as the contact page ("built by JavaScript - check manually"). The browser tab then opened `/contactus` - blank in the app (route not found) - so no form and no contact-page emails; only the footer, where the email is another domain in plain text and the phone a bare number (low confidence). The real link `/ContactUs` found in the browser was never opened: URL keys ignore case, so it counted as already visited.
- **Fix:** a guessed address (not a link or sitemap entry of the site) whose answer is the homepage's own response - the same bytes, or on an app shell the same title and within 0.5% of its size - is not a page and not the contact page. Those addresses are released when the browser tab reads the site, so the links the browser sees (`/ContactUs`) are opened.
- Result (Smart / Deep, tested with the pages saved from a real browser): Found, contact page `/ContactUs`, form Yes, `sales@wowpe.in` (BEST), `support@wowpe.in`, `support@enantech.in`, phone and WhatsApp full confidence. Fast mode (no browser): "No contacts", "Site is built by JavaScript - use Smart / Deep mode" (was a guessed contact page that is blank in a browser). `hr@wowpe.in` is left out as a careers address when better ones exist (unchanged rule).
- First draft also dropped real links whose shell differs little from the homepage (a1growth.jp/contact, 0.5%): limited to guessed addresses.
- Checks: JS email tests, hiding-method negatives and mocks unchanged; properstar.in browser test unchanged (Found, HubSpot form).
- Regression (v3.8.20 then v3.8.22), 64 domains: found emails identical except businesstoday.in (+7, v3.8.21), properstar.in and wowpe.in without a browser (above); legeforeningen.no, bl.takeshobo.co.jp, sfrrj.umin.jp, trky.jp and 47news.jp vary run to run.

## AD. v3.8.23 Browser tab passes bot checks; contact page opened by a button; agents' phones

User report (Smart, v3.8.21/22): valueninja.in "No contacts / Check manually" although its contact page shows `admin@valueninja.in`; properstar.in still "Unreachable" ("bot protection: wait, it solves itself"). Tested this time in the **real extension** (Chrome 158, temporary profile, extension loaded over the DevTools pipe) - v3.8.22 reproduced "Unreachable" on properstar.in.

- **Bot checks never finished in the tool's browser tab:** the tab was opened as a *background* tab of the tool's minimized window. A background tab is "hidden", and Azure's check (properstar.in) waits until the page is visible - measured: background tab stuck on the check for 20 s (minimized or normal window); active tab of the minimized window: through in ~5 s. **Fix:** the tab opens as the active tab of the tool's own minimized window, and while a page is still at a bot check it is brought to the front each second. Result: properstar.in Found, contact page `/contact`, form Yes.
- **valueninja.in (React app):** the footer "Contact" is a `<button>` that opens `/contact` by script - there is no link to follow. The crawler's guess `/contact` returned the app's shell (skipped since v3.8.22), and the browser tab only opened links. **Fix:** when the page the browser shows has no contact link, the browser tab opens the guessed addresses (`/contact`, `/contact-us`...) instead; a guess counts as the contact page only if the browser shows something there (email, phone, WhatsApp or form) - wowpe.in's `/contactus` is blank in its app. Result: Found, `admin@valueninja.in`, contact page `/contact`.
- **Same-as-homepage test tightened:** v3.8.22 also took near-identical responses (same title, within 0.5%) as the homepage's shell; a1growth.jp/contact (server-rendered, 229 bytes different) was dropped. Now only the same response once per-request tokens (long ids, numbers) are left out.
- **Phones of listings:** properstar.in's page data holds the agents of 20 listings (`"phone":"00493025581803"`), which became the site's phones. Numbers given as `"phone": "..."` in scripts / data are taken only when there are at most 2 different ones (a site's own config); more are records of other people.
- Checks: JS email tests, hiding-method negatives and mocks unchanged.
- Real extension, Smart, v3.8.20 vs v3.8.23, 12 sites: properstar.in Partial -> Found (contact page, form Yes); valueninja.in Partial -> Found (`admin@`); wowpe.in -> `sales@` / `support@wowpe.in`, contact page `/ContactUs`, form Yes; businesstoday.in +7 emails and the publisher's contact page; a1growth.jp, lifehack.org, petplace.com, creately.com, millionairehabits.us, airhub.com, medchem.be, lagrangebalneo.be identical.
- Crawler regression (v3.8.20 vs v3.8.23), 67 domains, emails / phones / contact page / form: changes only on the sites above, dtsi.deloitte.jp (contact page on deloitte.com, form Yes - its homepage "Contact" link, v3.8.21) and sites that vary run to run (gettingsmart, legeforeningen, diamond.jp, takeshobo, sfrrj, trky, 47news, www/non-www of the same contact page).

## AE. v3.8.24 Cloudflare error page on www. taken as the homepage

User report: startupstories.in "No contacts" although its footer links Contact Us (`info@startupstories.in`, address, socials) and Business enquiry (form).

- The homepage is fetched from `https://startupstories.in` and `https://www.startupstories.in` at once; the first good answer wins. `www.` is broken at the origin and Cloudflare answers **522 "Connection timed out"** with a 7 KB error page in ~50 ms - error pages of 5000+ bytes were accepted (some sites show their real page with a 403/500), so the error page won the race against the real 192 KB homepage. Every guessed address on `www.` gave the same 522 page: nothing found.
- **Fix:** Cloudflare's own error pages (status 520-530, or a 5xx with `cf-error-details`) are errors, not pages. In the homepage race, a page sent with an error status wins only if the other address gives nothing better.
- Result (crawler and real extension, Smart): Found, `info@startupstories.in`, contact page `/contact-us`, form Yes (`/business-enquiry`) - the same as the page shows in a browser (no phone on the site).
- Checks: test suites unchanged. Crawler regression v3.8.23 vs v3.8.24, 67 domains: startupstories.in fixed; other changes are run-to-run variance (both homepage addresses answer 200 on creately, techdogs, jetro, assist-centering: www/non-www or another contact page of the same site; legeforeningen, trky, 47news vary as before).
