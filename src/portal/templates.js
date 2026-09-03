// HTML rendering for the public govt-jobs portal.
//
// These pages are server-rendered and ship no JavaScript: the whole document —
// content, headings, structured data — is in the first response, which is what
// makes them cheap to crawl and fast to paint. Every value that reaches the
// output goes through esc().
import { CATEGORIES, PORTAL_ORIGIN, PUBLISHER, PUBLISHER_URL, SITE_NAME, SITE_TAGLINE, absoluteUrl } from './config.js';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => ENTITIES[ch]);
}

export function truncate(value, max) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).replace(/[\s,;:.-]+\S*$/, '')}…`;
}

const TITLE_MAX = 68;

/**
 * Keep the "| Site Name" suffix intact when a title runs long — trimming the
 * headline is fine, but a SERP entry ending in "| Sarkari…" looks broken.
 */
function seoTitle(title) {
  const text = String(title || '').replace(/\s+/g, ' ').trim();
  if (text.length <= TITLE_MAX) return text;
  const cut = text.lastIndexOf(' | ');
  if (cut > 0) {
    const suffix = text.slice(cut);
    if (suffix.length < TITLE_MAX - 15) return truncate(text.slice(0, cut), TITLE_MAX - suffix.length) + suffix;
  }
  return truncate(text, TITLE_MAX);
}

/** JSON-LD has to survive inside a <script>; `<` is the only real hazard. */
function jsonLd(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

export function formatDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' });
}

// Inlined rather than linked: one round trip, no render-blocking request, and
// the whole sheet is smaller than the HTTP headers it would take to fetch it.
const CSS = `
*,*::before,*::after{box-sizing:border-box}
body{margin:0;font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#111827;background:#f8fafc}
a{color:#1d4ed8}
img{max-width:100%;height:auto}
.wrap{max-width:1080px;margin:0 auto;padding:0 16px}
header.site{background:#1e3a8a;color:#fff}
header.site .wrap{display:flex;align-items:center;justify-content:space-between;gap:16px;padding-top:14px;padding-bottom:14px;flex-wrap:wrap}
header.site a{color:#fff;text-decoration:none}
.brand{font-size:22px;font-weight:800;letter-spacing:-.02em}
.brand span{display:block;font-size:11px;font-weight:500;opacity:.8;letter-spacing:.04em;text-transform:uppercase}
.searchbar{display:flex;gap:6px}
.searchbar input{padding:8px 12px;border:0;border-radius:6px;font-size:14px;min-width:190px}
.searchbar button{padding:8px 14px;border:0;border-radius:6px;background:#f59e0b;color:#1f2937;font-weight:700;font-size:14px;cursor:pointer}
nav.cats{background:#1d4ed8}
nav.cats ul{display:flex;flex-wrap:wrap;gap:2px;list-style:none;margin:0;padding:0}
nav.cats a{display:block;padding:10px 14px;color:#e0e7ff;text-decoration:none;font-size:14px;font-weight:600}
nav.cats a:hover,nav.cats a[aria-current]{background:#1e40af;color:#fff}
main{padding:20px 0 40px}
.crumbs{font-size:13px;color:#64748b;margin:0 0 14px}
.crumbs a{color:#64748b}
h1{font-size:26px;line-height:1.25;margin:0 0 8px}
h2{font-size:19px;margin:28px 0 10px;padding-bottom:6px;border-bottom:2px solid #e2e8f0}
h3{font-size:16px;margin:18px 0 8px}
.lede{color:#475569;margin:0 0 18px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden}
.card h2{margin:0;font-size:16px;padding:11px 14px;background:#1e3a8a;color:#fff;border:0;text-align:center}
.card ul{list-style:none;margin:0;padding:8px 14px 4px}
.card li{padding:5px 0;border-bottom:1px dashed #e2e8f0;font-size:14.5px}
.card li:last-child{border-bottom:0}
.card .more{display:block;padding:9px 14px;text-align:center;font-weight:700;font-size:14px;background:#f1f5f9;text-decoration:none}
.postlist{list-style:none;margin:0;padding:0;background:#fff;border:1px solid #e2e8f0;border-radius:10px}
.postlist li{padding:12px 16px;border-bottom:1px solid #f1f5f9}
.postlist li:last-child{border-bottom:0}
.postlist a{font-weight:600;text-decoration:none}
.postlist a:hover{text-decoration:underline}
.meta{display:block;font-size:12.5px;color:#64748b;margin-top:3px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 18px;padding:0;list-style:none}
.chips li{background:#eff6ff;border:1px solid #bfdbfe;color:#1e40af;border-radius:999px;padding:4px 12px;font-size:13px;font-weight:600}
article{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:20px}
table{width:100%;border-collapse:collapse;margin:0 0 6px;font-size:14.5px}
th,td{border:1px solid #e2e8f0;padding:9px 12px;text-align:left;vertical-align:top}
th{background:#f8fafc;font-weight:700;width:40%}
table.links td{width:50%;text-align:center}
table.vac th{width:auto;background:#1e3a8a;color:#fff}
.btn{display:inline-block;padding:5px 16px;background:#dc2626;color:#fff;border-radius:5px;text-decoration:none;font-weight:700;font-size:13.5px}
.note{background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:12px 14px;font-size:13.5px;color:#78350f;margin:22px 0 0}
.pager{display:flex;gap:10px;justify-content:center;align-items:center;margin:22px 0 0;font-size:14px}
.pager a{padding:7px 14px;background:#fff;border:1px solid #cbd5e1;border-radius:6px;text-decoration:none}
footer.site{background:#0f172a;color:#94a3b8;font-size:13.5px;padding:26px 0}
footer.site a{color:#cbd5e1}
footer.site ul{list-style:none;display:flex;flex-wrap:wrap;gap:14px;padding:0;margin:0 0 14px}
.skip{position:absolute;left:-9999px}
.skip:focus{left:8px;top:8px;background:#fff;padding:8px;z-index:0}
@media(max-width:640px){h1{font-size:21px}th{width:45%}article{padding:14px}}
`.replace(/\n+/g, '');

function categoryNav(activeKey) {
  const items = CATEGORIES.map((c) => {
    const current = c.key === activeKey ? ' aria-current="page"' : '';
    return `<li><a href="/category/${c.key}"${current}>${esc(c.label)}</a></li>`;
  }).join('');
  return `<nav class="cats" aria-label="Categories"><div class="wrap"><ul>${items}</ul></div></nav>`;
}

function breadcrumbHtml(trail) {
  if (!trail || trail.length === 0) return '';
  const parts = trail.map((c, i) =>
    i === trail.length - 1
      ? `<span aria-current="page">${esc(c.name)}</span>`
      : `<a href="${esc(c.path)}">${esc(c.name)}</a>`,
  );
  return `<p class="crumbs">${parts.join(' › ')}</p>`;
}

function breadcrumbLd(trail) {
  if (!trail || trail.length < 2) return null;
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: trail.map((c, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: c.name,
      item: absoluteUrl(c.path),
    })),
  };
}

/**
 * Wrap page content in the full document: head tags, structured data, nav.
 * `canonicalPath` is required — a self-referencing canonical on every page is
 * what stops query-string and pagination variants from splitting rankings.
 */
export function layout({
  title,
  description,
  canonicalPath,
  activeCategory = null,
  breadcrumbs = [],
  structuredData = [],
  prevPath = null,
  nextPath = null,
  noindex = false,
  content,
}) {
  const canonical = absoluteUrl(canonicalPath);
  const desc = truncate(description || SITE_TAGLINE, 158);
  const headTitle = seoTitle(title);
  const blocks = [...structuredData, breadcrumbLd(breadcrumbs)].filter(Boolean);

  return `<!doctype html>
<html lang="en-IN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(headTitle)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(canonical)}">
${noindex ? '<meta name="robots" content="noindex,follow">' : '<meta name="robots" content="index,follow,max-image-preview:large,max-snippet:-1">'}
${prevPath ? `<link rel="prev" href="${esc(absoluteUrl(prevPath))}">` : ''}
${nextPath ? `<link rel="next" href="${esc(absoluteUrl(nextPath))}">` : ''}
<meta property="og:type" content="website">
<meta property="og:site_name" content="${esc(SITE_NAME)}">
<meta property="og:title" content="${esc(headTitle)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:locale" content="en_IN">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(headTitle)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="theme-color" content="#1e3a8a">
<link rel="alternate" type="application/rss+xml" title="${esc(SITE_NAME)} — latest updates" href="${esc(absoluteUrl('/feed.xml'))}">
<link rel="icon" href="${esc(PUBLISHER_URL)}/favicon.svg" type="image/svg+xml">
<style>${CSS}</style>
${blocks.map((b) => `<script type="application/ld+json">${jsonLd(b)}</script>`).join('\n')}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="site"><div class="wrap">
<a class="brand" href="/">${esc(SITE_NAME)}<span>by ${esc(PUBLISHER)}</span></a>
<form class="searchbar" action="/search" method="get" role="search">
<label for="q" class="skip">Search notifications</label>
<input id="q" type="search" name="q" placeholder="Search exams, posts…" maxlength="80">
<button type="submit">Search</button>
</form>
</div></header>
${categoryNav(activeCategory)}
<main id="main"><div class="wrap">
${breadcrumbHtml(breadcrumbs)}
${content}
</div></main>
<footer class="site"><div class="wrap">
<ul>${CATEGORIES.map((c) => `<li><a href="/category/${c.key}">${esc(c.label)}</a></li>`).join('')}</ul>
<p>${esc(SITE_NAME)} is published by <a href="${esc(PUBLISHER_URL)}">${esc(PUBLISHER)}</a>. Every notification links to the issuing department's official website — always confirm details there before applying. We are not affiliated with any government body.</p>
<p><a href="${esc(PUBLISHER_URL)}/privacy">Privacy</a> · <a href="${esc(PUBLISHER_URL)}/terms">Terms</a> · <a href="${esc(PUBLISHER_URL)}/contact">Contact</a> · <a href="/sitemap.xml">Sitemap</a></p>
</div></footer>
</body>
</html>`;
}

// ── Content fragments ────────────────────────────────────────────────────

export function postListItem(post) {
  const bits = [];
  if (post.organization) bits.push(esc(post.organization));
  if (post.total_vacancies) bits.push(`${Number(post.total_vacancies).toLocaleString('en-IN')} posts`);
  const last = lastDateOf(post);
  if (last) bits.push(`Last date: ${esc(last)}`);
  const published = formatDate(post.published_at || post.created_at);
  if (published) bits.push(esc(published));
  return `<li><a href="/${esc(post.slug)}">${esc(post.title)}</a>${bits.length ? `<span class="meta">${bits.join(' · ')}</span>` : ''}</li>`;
}

/** Pull whichever "last date" key the notification happens to use. */
export function lastDateOf(post) {
  const dates = post.important_dates;
  if (!dates || typeof dates !== 'object' || Array.isArray(dates)) return null;
  const key = Object.keys(dates).find((k) => /last date/i.test(k));
  return key ? String(dates[key]) : null;
}

export function keyValueTable(obj, headers) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  const rows = Object.entries(obj).filter(([, v]) => v !== null && v !== undefined && String(v).trim());
  if (rows.length === 0) return '';
  return `<table><thead><tr><th scope="col">${esc(headers[0])}</th><th scope="col">${esc(headers[1])}</th></tr></thead><tbody>${rows
    .map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(v)}</td></tr>`)
    .join('')}</tbody></table>`;
}

export function vacancyTable(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const hasCount = rows.some((r) => r && r.count !== null && r.count !== undefined && r.count !== '');
  return `<table class="vac"><thead><tr><th scope="col">Post Name</th>${hasCount ? '<th scope="col">Total</th>' : ''}<th scope="col">Eligibility</th></tr></thead><tbody>${rows
    .map((r) => `<tr><td>${esc(r?.post || '—')}</td>${hasCount ? `<td>${esc(r?.count ?? '—')}</td>` : ''}<td>${esc(r?.qualification || '—')}</td></tr>`)
    .join('')}</tbody></table>`;
}

export function linksTable(links) {
  if (!Array.isArray(links) || links.length === 0) return '';
  const rows = links
    .filter((l) => l && l.url && /^https?:\/\//i.test(l.url))
    .map(
      (l) =>
        `<tr><th scope="row">${esc(l.label || 'Link')}</th><td><a class="btn" href="${esc(l.url)}" target="_blank" rel="noopener">Click Here</a></td></tr>`,
    )
    .join('');
  if (!rows) return '';
  return `<table class="links"><tbody>${rows}</tbody></table>`;
}

/** Crawler text arrives as bullet lines or paragraphs; keep whichever it is. */
export function richText(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const lines = raw.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const bulleted = lines.filter((l) => l.startsWith('•'));
  if (bulleted.length >= 2) {
    return `<ul>${lines
      .map((l) => `<li>${esc(l.replace(/^•\s*/, ''))}</li>`)
      .join('')}</ul>`;
  }
  return lines.map((l) => `<p>${esc(l.replace(/^•\s*/, ''))}</p>`).join('');
}
