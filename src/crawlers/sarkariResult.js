// SarkariResult adapter: scrapes the six govt-job listing pages and each linked
// detail page into the shape `cms_posts` stores (and GovtJobDetailPage renders).
//
// The site is WordPress + GenerateBlocks. Two structures carry everything:
//   * sections — a `<h2..h6 class="gb-headline">` label followed by a sibling
//     `<div class="gb-headline">` holding `<li>Label : Value</li>` pairs.
//   * tables   — vacancy/eligibility grids, "How To Apply", and the links block.
// Both are matched by their visible heading text rather than by generated class
// names (`gb-headline-4259c0c2`), which change whenever the page is re-saved.
import { Agent } from 'undici';
import { BlockedError, absUrl, cleanText, htmlToStructuredText } from './base.js';

export const BASE_URL = 'https://sarkariresult.com.cm';

// Site listing path -> cms_posts.category (must match the table's CHECK values).
export const CATEGORY_BY_PATH = {
  'latest-jobs': 'latest-jobs',
  result: 'results',
  results: 'results',
  'admit-card': 'admit-card',
  'answer-key': 'answer-key',
  syllabus: 'syllabus',
  admission: 'admissions',
  admissions: 'admissions',
};

// Same rationale as runner.js: read-only public pages, no credentials sent.
const dispatcher = new Agent({
  connect: { rejectUnauthorized: false },
  headersTimeout: 20000,
  bodyTimeout: 30000,
});

export async function fetchHtml(url, { timeout = 20000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': process.env.CRAWLER_USER_AGENT ||
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-IN,en;q=0.9',
      },
      signal: controller.signal,
      dispatcher,
    });
    if (res.status === 403 || res.status === 429) {
      throw new BlockedError(`SarkariResult returned ${res.status} for ${url}`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const html = await res.text();
    if (!html || html.length < 500) throw new Error(`Empty response for ${url}`);
    return html;
  } finally {
    clearTimeout(timer);
  }
}

export function listingUrl(path) {
  return `${BASE_URL}/${String(path).replace(/^\/|\/$/g, '')}/`;
}

// Last path segment of a post URL, e.g. ".../upsssc-pet-2026/" -> "upsssc-pet-2026".
export function slugFromUrl(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1].toLowerCase() : null;
  } catch (_) {
    return null;
  }
}

// ── Listing ──────────────────────────────────────────────────────────────

// Category pages render `ul.wp-block-latest-posts__list`; the home page uses
// `ul.latest-posts-last-date`, which appends "– Last Date: <date>" to each item.
export async function parseListing(html, baseUrl = BASE_URL) {
  const cheerio = await import('cheerio');
  const $ = cheerio.load(html);
  const items = [];
  const seen = new Set();

  $('ul.wp-block-latest-posts__list li, ul.latest-posts-last-date li').each((_, li) => {
    const a = $(li).find('a').first();
    const url = absUrl(a.attr('href'), baseUrl);
    const title = cleanText(a.text());
    if (!url || !title) return;
    if (!/sarkariresult\.com\.cm\/[^/]+\/?$/i.test(url)) return; // post pages only

    const slug = slugFromUrl(url);
    if (!slug || seen.has(slug)) return;
    if (CATEGORY_BY_PATH[slug]) return; // a link back to a category page
    seen.add(slug);

    const note = cleanText($(li).text()).replace(title, '').replace(/^[\s–—-]+/, '');
    items.push({ title, url, slug, listNote: note || null });
  });

  return items;
}

export async function fetchListing(path, { limit = 50 } = {}) {
  const html = await fetchHtml(listingUrl(path));
  const items = await parseListing(html, BASE_URL);
  return items.slice(0, Math.max(0, limit));
}

// ── Detail parsing helpers ───────────────────────────────────────────────

const SKIP_LINK_LABEL = /(whatsapp|telegram|join our|follow now|you may also|latest post)/i;
const NOT_A_VALUE = /^(n\/?a|-|--|na)$/i;

function isMeaningful(value) {
  const v = cleanText(value);
  return Boolean(v) && !NOT_A_VALUE.test(v);
}

// "Application Start : 03 August 2026" -> ["Application Start", "03 August 2026"].
// Labels are short by convention, so a long left side means the colon belongs to
// prose ("Note: candidates must…") and the line is kept whole instead.
function splitPair(line) {
  const text = cleanText(line);
  if (!text) return null;
  const m = text.match(/^(.{2,70}?)\s*[:：]\s*(.+)$/);
  if (!m) return null;
  return [cleanText(m[1]).replace(/^for\s+/i, ''), cleanText(m[2])];
}

// Turn a section's `<li>` lines into a { Label: Value } object. Lines without a
// label are appended to the previous value so nothing is silently dropped.
function pairsFromNodes($, nodes) {
  const out = {};
  let lastKey = null;
  for (const node of nodes) {
    const lis = $(node).find('li').toArray();
    const lines = lis.length
      ? lis.map((li) => cleanText($(li).text()))
      : cleanText($(node).text()).split(/\n+/);
    for (const line of lines) {
      const pair = splitPair(line);
      if (pair && isMeaningful(pair[1])) {
        out[pair[0]] = pair[1];
        lastKey = pair[0];
      } else if (lastKey && cleanText(line) && !pair) {
        out[lastKey] = `${out[lastKey]} ${cleanText(line)}`.trim();
      }
    }
  }
  return out;
}

function textFromNodes($, nodes) {
  return nodes
    .map((n) => htmlToStructuredText($(n).html() || ''))
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function columnRole(label) {
  const t = String(label).toLowerCase();
  if (/(total|no\.? of|number of|vacanc|seat)/.test(t)) return 'count';
  if (/(eligib|qualif|education|criteria|detail)/.test(t)) return 'qualification';
  if (/(post|exam name|name of|designation|trade|branch|category|subject)/.test(t)) return 'post';
  return null;
}

function toCount(text) {
  const m = String(text).replace(/,/g, '').match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

function readTable($, table) {
  return $(table)
    .find('tr')
    .toArray()
    .map((tr) =>
      $(tr)
        .find('th,td')
        .toArray()
        .map((cell) => ({
          text: cleanText($(cell).text()),
          html: $(cell).html() || '',
          href: $(cell).find('a').attr('href') || null,
        })),
    )
    .filter((row) => row.length > 0);
}

// A links table is a run of "<label> | Click Here" rows.
function linkRows(rows, baseUrl) {
  const links = [];
  for (const row of rows) {
    if (row.length < 2) continue;
    const label = row[0].text;
    const url = absUrl(row[1].href || row[0].href, baseUrl);
    if (!label || !url) continue;
    if (SKIP_LINK_LABEL.test(label) || SKIP_LINK_LABEL.test(row[1].text)) continue;
    links.push({ label, url });
  }
  return links;
}

function vacancyRows(rows) {
  // A caption row (single cell spanning the table) is a title, not data.
  const body = rows.filter((r) => r.length >= 2);
  if (body.length === 0) return [];

  let header = null;
  const roles = body[0].map((c) => columnRole(c.text));
  const looksLikeHeader = roles.some(Boolean) && body[0].every((c) => c.text.length <= 60);
  if (looksLikeHeader) header = roles;

  const data = looksLikeHeader ? body.slice(1) : body;
  if (data.length === 0) return [];

  const out = [];
  for (const row of data) {
    let post = null;
    let count = null;
    let qualification = null;

    if (header) {
      row.forEach((cell, i) => {
        const role = header[i];
        if (role === 'post' && !post) post = cell.text;
        else if (role === 'count' && count === null) count = toCount(cell.text);
        else if (role === 'qualification' && !qualification) qualification = cell.text;
      });
    }

    if (!post) post = row[0].text;
    if (qualification === null) {
      // Without headers: the last column is the description, and a purely
      // numeric middle column is the vacancy count.
      const rest = row.slice(1);
      const numeric = rest.find((c) => /^\s*[\d,]+\s*$/.test(c.text));
      if (numeric && count === null) count = toCount(numeric.text);
      const desc = rest.filter((c) => c !== numeric).map((c) => c.text).filter(Boolean).join(' — ');
      qualification = desc || null;
    }

    if (!post && !qualification) continue;
    out.push({ post: post || null, count, qualification: qualification || null });
  }
  return out;
}

// ── Detail page ──────────────────────────────────────────────────────────

const SECTION_MATCHERS = [
  ['dates', /important date|date of|schedule/i],
  ['fee', /application fee|exam fee|fee\b/i],
  ['age', /age limit|age as on/i],
  ['vacancy', /vacancy|post detail|examination detail|eligibility|qualification|recruitment detail/i],
  ['totalPost', /^total post/i],
  ['howTo', /how to (fill|apply|check|download|register)/i],
];

function sectionKind(heading) {
  for (const [kind, re] of SECTION_MATCHERS) {
    if (re.test(heading)) return kind;
  }
  return null;
}

/**
 * Parse a SarkariResult post page into a `cms_posts`-shaped record.
 * Missing sections come back as empty objects/arrays rather than throwing —
 * result and admit-card pages legitimately carry fewer of them than job pages.
 */
export async function parseDetail(html, url) {
  const cheerio = await import('cheerio');
  const $ = cheerio.load(html);

  const title = cleanText($('h1').first().text()) || cleanText($('title').text());
  if (!title) throw new Error(`No title found at ${url}`);

  // Walk the headline blocks in document order, attaching each value div to the
  // heading above it.
  const sections = [];
  $('.gb-headline').each((_, el) => {
    const tag = String(el.tagName || '').toLowerCase();
    if (/^h[2-6]$/.test(tag)) {
      sections.push({ heading: cleanText($(el).text()), nodes: [] });
    } else if (tag === 'div' && sections.length) {
      sections[sections.length - 1].nodes.push(el);
    }
  });

  const importantDates = {};
  const applicationFee = {};
  const ageLimit = {};
  let totalFromSection = null;
  let howToApply = '';
  const eligibilityParts = [];

  for (const section of sections) {
    const kind = sectionKind(section.heading);
    if (!kind || section.nodes.length === 0) continue;
    if (kind === 'dates') Object.assign(importantDates, pairsFromNodes($, section.nodes));
    else if (kind === 'fee') Object.assign(applicationFee, pairsFromNodes($, section.nodes));
    else if (kind === 'age') Object.assign(ageLimit, pairsFromNodes($, section.nodes));
    else if (kind === 'totalPost') {
      const raw = cleanText($(section.nodes[0]).text());
      if (isMeaningful(raw)) totalFromSection = toCount(raw);
    } else if (kind === 'howTo' && !howToApply) {
      howToApply = textFromNodes($, section.nodes);
    }
    // `vacancy` sections wrap a table, which the table pass below reads directly.
  }

  const importantLinks = [];
  const vacancyDetails = [];
  const seenLinks = new Set();

  for (const table of $('table').toArray()) {
    const rows = readTable($, table);
    if (rows.length === 0) continue;
    const caption = rows[0].map((c) => c.text).join(' ').trim();

    if (/important question|frequently asked|^faq/i.test(caption)) continue;
    if (SKIP_LINK_LABEL.test(caption) && rows.length <= 2) continue;

    const links = linkRows(rows, url);
    // Two or more "Click Here" rows means this is the links block, not a grid
    // that happens to contain a link.
    if (links.length >= 2) {
      for (const link of links) {
        if (seenLinks.has(link.url)) continue;
        seenLinks.add(link.url);
        importantLinks.push(link);
      }
      continue;
    }

    if (/how to (fill|apply|check|download|register)/i.test(caption)) {
      if (!howToApply) howToApply = htmlToStructuredText(rows[rows.length - 1].map((c) => c.html).join('\n'));
      continue;
    }

    if (/mode of selection|selection process/i.test(caption)) {
      const value = rows.slice(1).map((r) => r.map((c) => c.text).join(' ')).join(' ').trim();
      if (value) eligibilityParts.push(`Mode of Selection: ${value}`);
      continue;
    }

    if (/vacancy|post detail|eligibility|qualification|exam name|recruitment detail|age limit/i.test(caption)) {
      for (const row of vacancyRows(rows)) vacancyDetails.push(row);
      continue;
    }
  }

  // Eligibility text mirrors the vacancy grid so the field is never empty when
  // the grid has content — the detail page renders both.
  for (const row of vacancyDetails) {
    if (row.qualification) {
      eligibilityParts.unshift(row.post ? `${row.post}: ${row.qualification}` : row.qualification);
    }
  }

  const pageText = cleanText($('body').text());
  const advMatch = pageText.match(/Adv(?:t|ertisement)?\.?\s*(?:No|Number)\.?\s*[:\-]?\s*([A-Za-z0-9][A-Za-z0-9/\-().]{2,40})/i);

  // "India Post GDS Online Form 2026 (23,757 Posts)" -> 23757
  const titleCount = title.match(/\(([\d,]+)\s*posts?\)/i);
  const totalVacancies = totalFromSection
    ?? (titleCount ? toCount(titleCount[1]) : null)
    ?? (vacancyDetails.some((v) => v.count) ? vacancyDetails.reduce((sum, v) => sum + (v.count || 0), 0) : null);

  const metaDescription = cleanText(
    $('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || '',
  );

  return {
    slug: slugFromUrl(url),
    sourceUrl: url,
    title,
    organization: deriveOrganization(title, importantLinks),
    briefInfo: metaDescription || null,
    importantDates,
    applicationFee,
    ageLimit,
    vacancyDetails,
    importantLinks,
    eligibility: eligibilityParts.join('\n\n') || null,
    howToApply: howToApply || null,
    // The number often sits inside a sentence — "(Advt. No. 01/UPTET/2026)" —
    // so trailing punctuation from the wrapper has to come back off.
    advertisementNo: advMatch ? advMatch[1].replace(/[).,;:\-]+$/, '') || null : null,
    totalVacancies,
    metaTitle: cleanText($('meta[property="og:title"]').attr('content')) || title,
    metaDescription: metaDescription || null,
  };
}

// The site never labels the recruiting body, so derive it: strip the post-type
// words and year off the title ("UPSSSC PET Online Form 2026" -> "UPSSSC PET"),
// falling back to the official-website domain ("upsssc.gov.in" -> "UPSSSC").
const TITLE_TAIL = /\b(online\s+form|online\s+apply|apply\s+online|recruitment|vacancy|result|admit\s+card|answer\s+key|syllabus|admission|notification|exam\s+date|score\s*card|merit\s+list|cut\s*off|important\s+notice|final|revised)\b.*$/i;

export function deriveOrganization(title, importantLinks = []) {
  let name = cleanText(String(title).replace(/\([^)]*\)/g, ''))
    .replace(TITLE_TAIL, '')
    .replace(/\b(19|20)\d{2}\b/g, '')
    .replace(/[-–—:,]+\s*$/, '')
    .trim();

  if (name.length < 2) {
    const official = importantLinks.find((l) => /official\s*(web)?site/i.test(l.label));
    if (official) {
      try {
        const host = new URL(official.url).hostname.replace(/^www\./, '');
        const label = host.split('.')[0];
        if (label) name = label.length <= 8 ? label.toUpperCase() : label;
      } catch (_) { /* fall through */ }
    }
  }

  return (name || cleanText(title)).slice(0, 180);
}

export default { BASE_URL, CATEGORY_BY_PATH, fetchListing, fetchHtml, parseListing, parseDetail };
