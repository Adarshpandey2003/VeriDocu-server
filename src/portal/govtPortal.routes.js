// Public, server-rendered government-jobs portal.
//
// Mounted by hostname (see config.isPortalHost), so these routes only answer on
// the portal domain and never shadow the API's own paths. Only `published`
// posts are ever exposed — crawler output sits in `draft` until an admin
// approves it.
import express from 'express';
import pool from '../config/database.js';
import {
  CATEGORIES,
  CATEGORY_BY_KEY,
  CATEGORY_KEYS,
  PAGE_SIZE,
  PORTAL_ORIGIN,
  PUBLISHER,
  PUBLISHER_URL,
  SITE_NAME,
  SITE_TAGLINE,
  absoluteUrl,
} from './config.js';
import {
  esc,
  formatDate,
  keyValueTable,
  lastDateOf,
  layout,
  linksTable,
  postListItem,
  richText,
  truncate,
  vacancyTable,
} from './templates.js';

const router = express.Router();

const LIST_COLUMNS = `id, slug, title, organization, category, is_featured,
  total_vacancies, important_dates, published_at, created_at, updated_at`;

// Served from the CDN and revalidated in the background: crawlers and users get
// a cached hit, and an edit is live within ten minutes without a deploy.
function sendPage(res, html, { status = 200, maxAge = 600 } = {}) {
  res.status(status);
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set(
    'Cache-Control',
    maxAge > 0
      ? `public, max-age=0, s-maxage=${maxAge}, stale-while-revalidate=86400`
      : 'no-store',
  );
  // helmet's default policy blocks the inlined stylesheet, so this relaxes
  // exactly that one directive for portal responses.
  res.set(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'",
  );
  res.send(html);
}

// A URL that resolves with and without a trailing slash is two URLs to Google.
router.use((req, res, next) => {
  if (req.path.length > 1 && req.path.endsWith('/')) {
    const query = req.originalUrl.slice(req.path.length);
    return res.redirect(301, req.path.replace(/\/+$/, '') + query);
  }
  next();
});

function organizationLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: SITE_NAME,
    url: PORTAL_ORIGIN,
    parentOrganization: { '@type': 'Organization', name: PUBLISHER, url: PUBLISHER_URL },
  };
}

// ── Home ─────────────────────────────────────────────────────────────────

router.get('/', async (req, res, next) => {
  try {
    // One round trip for all six columns instead of six.
    const { rows } = await pool.query(
      `SELECT * FROM (
         SELECT ${LIST_COLUMNS},
                ROW_NUMBER() OVER (
                  PARTITION BY category
                  ORDER BY is_featured DESC, published_at DESC NULLS LAST, created_at DESC
                ) AS rn
         FROM cms_posts
         WHERE status = 'published'
       ) ranked
       WHERE rn <= 12`,
    );

    const byCategory = Object.fromEntries(CATEGORY_KEYS.map((k) => [k, []]));
    for (const row of rows) {
      if (byCategory[row.category]) byCategory[row.category].push(row);
    }

    const cards = CATEGORIES.map((cat) => {
      const posts = byCategory[cat.key] || [];
      const items = posts.length
        ? posts.map(postListItem).join('')
        : '<li>Nothing published in this section yet.</li>';
      return `<section class="card">
        <h2><a href="/category/${cat.key}" style="color:#fff;text-decoration:none">${esc(cat.heading)}</a></h2>
        <ul>${items}</ul>
        <a class="more" href="/category/${cat.key}">View all ${esc(cat.label)}</a>
      </section>`;
    }).join('');

    const content = `<h1>${esc(SITE_NAME)} — ${esc(SITE_TAGLINE)}</h1>
<p class="lede">Track every central and state government recruitment in one place: online forms, results, admit cards, answer keys, syllabus and admissions. Each notification carries the official dates, fees, eligibility and a direct link to the department's own website.</p>
<div class="grid">${cards}</div>
<p class="note">Details are compiled from official notifications published by the recruiting departments. Always verify eligibility and deadlines on the official website linked in each post before you apply.</p>`;

    sendPage(
      res,
      layout({
        title: `${SITE_NAME} — Latest Govt Jobs, Results & Admit Cards`,
        description: `${SITE_TAGLINE}. Daily updates on central and state government recruitment with official dates, fees, eligibility and apply links.`,
        canonicalPath: '/',
        content,
        structuredData: [
          organizationLd(),
          {
            '@context': 'https://schema.org',
            '@type': 'WebSite',
            name: SITE_NAME,
            url: PORTAL_ORIGIN,
            potentialAction: {
              '@type': 'SearchAction',
              target: { '@type': 'EntryPoint', urlTemplate: `${PORTAL_ORIGIN}/search?q={search_term_string}` },
              'query-input': 'required name=search_term_string',
            },
          },
        ],
      }),
      { maxAge: 300 },
    );
  } catch (err) {
    next(err);
  }
});

// ── Category listing ─────────────────────────────────────────────────────

router.get('/category/:key', async (req, res, next) => {
  try {
    const cat = CATEGORY_BY_KEY[String(req.params.key).toLowerCase()];
    if (!cat) return renderNotFound(res);

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const offset = (page - 1) * PAGE_SIZE;

    const [listResult, countResult] = await Promise.all([
      pool.query(
        `SELECT ${LIST_COLUMNS} FROM cms_posts
          WHERE status = 'published' AND category = $1
          ORDER BY is_featured DESC, published_at DESC NULLS LAST, created_at DESC
          LIMIT $2 OFFSET $3`,
        [cat.key, PAGE_SIZE, offset],
      ),
      pool.query(`SELECT COUNT(*)::int AS n FROM cms_posts WHERE status = 'published' AND category = $1`, [cat.key]),
    ]);

    const total = countResult.rows[0].n;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (page > totalPages && total > 0) return renderNotFound(res);

    const base = `/category/${cat.key}`;
    const prevPath = page > 1 ? (page === 2 ? base : `${base}?page=${page - 1}`) : null;
    const nextPath = page < totalPages ? `${base}?page=${page + 1}` : null;

    const items = listResult.rows.length
      ? `<ul class="postlist">${listResult.rows.map(postListItem).join('')}</ul>`
      : '<p>No notifications published in this section yet.</p>';

    const pager = totalPages > 1
      ? `<nav class="pager" aria-label="Pagination">
           ${prevPath ? `<a href="${esc(prevPath)}" rel="prev">← Previous</a>` : ''}
           <span>Page ${page} of ${totalPages}</span>
           ${nextPath ? `<a href="${esc(nextPath)}" rel="next">Next →</a>` : ''}
         </nav>`
      : '';

    const heading = page > 1 ? `${cat.heading} — Page ${page}` : cat.heading;
    const canonicalPath = page > 1 ? `${base}?page=${page}` : base;

    sendPage(
      res,
      layout({
        title: `${heading} ${new Date().getFullYear()} | ${SITE_NAME}`,
        description: `${cat.blurb} Updated daily with official dates, eligibility and apply links.`,
        canonicalPath,
        activeCategory: cat.key,
        breadcrumbs: [{ name: 'Home', path: '/' }, { name: cat.label, path: base }],
        prevPath,
        nextPath,
        content: `<h1>${esc(heading)}</h1><p class="lede">${esc(cat.blurb)}</p>${items}${pager}`,
        structuredData: [
          {
            '@context': 'https://schema.org',
            '@type': 'CollectionPage',
            name: cat.heading,
            description: cat.blurb,
            url: absoluteUrl(canonicalPath),
            isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: PORTAL_ORIGIN },
          },
        ],
      }),
    );
  } catch (err) {
    next(err);
  }
});

// ── Search ───────────────────────────────────────────────────────────────

// Result pages carry no unique value for the index, so they stay out of it
// while still passing link equity to the posts they list.
router.get('/search', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 80);
    let rows = [];
    if (q) {
      const result = await pool.query(
        `SELECT ${LIST_COLUMNS} FROM cms_posts
          WHERE status = 'published'
            AND (to_tsvector('english', coalesce(title,'') || ' ' || coalesce(organization,''))
                 @@ plainto_tsquery('english', $1)
                 OR title ILIKE $2)
          ORDER BY is_featured DESC, published_at DESC NULLS LAST
          LIMIT 60`,
        [q, `%${q}%`],
      );
      rows = result.rows;
    }

    const body = !q
      ? '<p>Type an exam, department or post name in the search box above.</p>'
      : rows.length
        ? `<ul class="postlist">${rows.map(postListItem).join('')}</ul>`
        : `<p>No published notifications match “${esc(q)}”. Try a shorter phrase, such as the department name.</p>`;

    sendPage(
      res,
      layout({
        title: q ? `Search results for “${q}” | ${SITE_NAME}` : `Search | ${SITE_NAME}`,
        description: `Search government job notifications, results and admit cards on ${SITE_NAME}.`,
        canonicalPath: '/search',
        noindex: true,
        breadcrumbs: [{ name: 'Home', path: '/' }, { name: 'Search', path: '/search' }],
        content: `<h1>${q ? `Search results for “${esc(q)}”` : 'Search'}</h1>${body}`,
      }),
      { maxAge: 60 },
    );
  } catch (err) {
    next(err);
  }
});

// ── robots.txt / sitemap.xml / feed.xml ──────────────────────────────────

router.get('/robots.txt', (req, res) => {
  res.type('text/plain');
  res.set('Cache-Control', 'public, max-age=3600');
  res.send(`User-agent: *
Allow: /
Disallow: /search

Sitemap: ${absoluteUrl('/sitemap.xml')}
`);
});

router.get('/sitemap.xml', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT slug, updated_at, published_at FROM cms_posts
        WHERE status = 'published'
        ORDER BY published_at DESC NULLS LAST
        LIMIT 45000`,
    );

    const entry = (path, lastmod, priority, changefreq) =>
      `<url><loc>${esc(absoluteUrl(path))}</loc>${lastmod ? `<lastmod>${new Date(lastmod).toISOString().slice(0, 10)}</lastmod>` : ''}<changefreq>${changefreq}</changefreq><priority>${priority}</priority></url>`;

    const urls = [
      entry('/', rows[0]?.published_at, '1.0', 'hourly'),
      ...CATEGORIES.map((c) => entry(`/category/${c.key}`, rows[0]?.published_at, '0.9', 'daily')),
      ...rows.map((r) => entry(`/${r.slug}`, r.updated_at || r.published_at, '0.8', 'weekly')),
    ].join('');

    res.type('application/xml');
    res.set('Cache-Control', 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
  } catch (err) {
    next(err);
  }
});

router.get('/feed.xml', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT slug, title, brief_info, organization, published_at, created_at FROM cms_posts
        WHERE status = 'published'
        ORDER BY published_at DESC NULLS LAST, created_at DESC
        LIMIT 50`,
    );
    const items = rows
      .map(
        (r) => `<item>
<title>${esc(r.title)}</title>
<link>${esc(absoluteUrl(`/${r.slug}`))}</link>
<guid isPermaLink="true">${esc(absoluteUrl(`/${r.slug}`))}</guid>
<description>${esc(truncate(r.brief_info || r.organization || r.title, 300))}</description>
<pubDate>${new Date(r.published_at || r.created_at).toUTCString()}</pubDate>
</item>`,
      )
      .join('');

    res.type('application/rss+xml');
    res.set('Cache-Control', 'public, max-age=0, s-maxage=1800, stale-while-revalidate=86400');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>${esc(SITE_NAME)}</title>
<link>${esc(PORTAL_ORIGIN)}</link>
<description>${esc(SITE_TAGLINE)}</description>
<language>en-in</language>
${items}
</channel></rss>`);
  } catch (err) {
    next(err);
  }
});

// ── Post detail ──────────────────────────────────────────────────────────

/** ISO-8601 for schema.org, from the free-text dates the notifications carry. */
function toIsoDate(value) {
  if (!value) return null;
  const cleaned = String(value).replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
  const parsed = new Date(cleaned);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

router.get('/:slug', async (req, res, next) => {
  try {
    const slug = String(req.params.slug).toLowerCase();
    const { rows } = await pool.query('SELECT * FROM cms_posts WHERE slug = $1 AND status = $2', [slug, 'published']);
    const post = rows[0];
    if (!post) return renderNotFound(res);

    // A different case in the URL is the same page — send crawlers to one form.
    if (req.params.slug !== slug) return res.redirect(301, `/${slug}`);

    const cat = CATEGORY_BY_KEY[post.category] || { key: post.category, label: post.category, heading: post.category };
    const related = await pool.query(
      `SELECT ${LIST_COLUMNS} FROM cms_posts
        WHERE status = 'published' AND category = $1 AND id <> $2
        ORDER BY published_at DESC NULLS LAST LIMIT 8`,
      [post.category, post.id],
    );

    const chips = [];
    if (post.organization) chips.push(post.organization);
    if (post.total_vacancies) chips.push(`${Number(post.total_vacancies).toLocaleString('en-IN')} vacancies`);
    if (post.advertisement_no) chips.push(`Advt. No. ${post.advertisement_no}`);
    const lastDate = lastDateOf(post);
    if (lastDate) chips.push(`Last date: ${lastDate}`);

    const sections = [
      post.brief_info ? `<p class="lede">${esc(post.brief_info)}</p>` : '',
      chips.length ? `<ul class="chips">${chips.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : '',
      section('Important Dates', keyValueTable(post.important_dates, ['Event', 'Date'])),
      section('Application Fee', keyValueTable(post.application_fee, ['Category', 'Fee'])),
      section('Age Limit', keyValueTable(post.age_limit, ['Criteria', 'Details'])),
      section('Vacancy Details & Eligibility', vacancyTable(post.vacancy_details)),
      section('Eligibility', richText(post.eligibility)),
      section(`How to Apply for ${post.title}`, richText(post.how_to_apply)),
      section('Important Links', linksTable(post.important_links)),
    ]
      .filter(Boolean)
      .join('');

    const relatedHtml = related.rows.length
      ? `<h2>More ${esc(cat.label)}</h2><ul class="postlist">${related.rows.map(postListItem).join('')}</ul>`
      : '';

    const published = formatDate(post.published_at || post.created_at);
    const description = post.meta_description || post.brief_info || `${post.title}: important dates, application fee, age limit, eligibility and apply link.`;

    sendPage(
      res,
      layout({
        title: `${post.meta_title || post.title} | ${SITE_NAME}`,
        description,
        canonicalPath: `/${post.slug}`,
        activeCategory: cat.key,
        breadcrumbs: [
          { name: 'Home', path: '/' },
          { name: cat.label, path: `/category/${cat.key}` },
          { name: post.title, path: `/${post.slug}` },
        ],
        content: `<article>
<h1>${esc(post.title)}</h1>
${published ? `<p class="meta">Published ${esc(published)}${post.updated_at && post.updated_at !== post.published_at ? ` · Updated ${esc(formatDate(post.updated_at))}` : ''}</p>` : ''}
${sections}
<p class="note">Sourced from the official notification issued by ${esc(post.organization || 'the recruiting department')}. Confirm all details on the official website before applying.</p>
</article>
${relatedHtml}`,
        structuredData: [postLd(post, cat, description)],
      }),
    );
  } catch (err) {
    next(err);
  }
});

function section(heading, body) {
  if (!body) return '';
  return `<h2>${esc(heading)}</h2>${body}`;
}

function postLd(post, cat, description) {
  const datePosted = (post.published_at || post.created_at || new Date()).toString();
  const base = {
    '@context': 'https://schema.org',
    headline: truncate(post.title, 110),
    description: truncate(description, 300),
    datePublished: new Date(datePosted).toISOString(),
    dateModified: new Date(post.updated_at || datePosted).toISOString(),
    mainEntityOfPage: { '@type': 'WebPage', '@id': absoluteUrl(`/${post.slug}`) },
    publisher: { '@type': 'Organization', name: PUBLISHER, url: PUBLISHER_URL },
  };

  if (cat.key !== 'latest-jobs') {
    return { ...base, '@type': 'Article', author: { '@type': 'Organization', name: SITE_NAME } };
  }

  // Recruitment notifications are the one category that earns a JobPosting.
  const validThrough = toIsoDate(lastDateOf(post));
  return {
    ...base,
    '@type': 'JobPosting',
    title: truncate(post.title, 110),
    datePosted: base.datePublished,
    ...(validThrough ? { validThrough } : {}),
    ...(post.total_vacancies ? { totalJobOpenings: post.total_vacancies } : {}),
    ...(post.advertisement_no ? { identifier: { '@type': 'PropertyValue', name: 'Advertisement No.', value: post.advertisement_no } } : {}),
    employmentType: 'FULL_TIME',
    hiringOrganization: { '@type': 'Organization', name: post.organization || 'Government of India' },
    jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressCountry: 'IN' } },
    directApply: false,
  };
}

// ── 404 ──────────────────────────────────────────────────────────────────

function renderNotFound(res) {
  return sendPage(
    res,
    layout({
      title: `Page not found | ${SITE_NAME}`,
      description: 'The page you were looking for is not available.',
      canonicalPath: '/',
      noindex: true,
      content: `<h1>Page not found</h1>
<p>That notification may have been removed, or the link may be mistyped.</p>
<p><a href="/">Go to the home page</a> or browse ${CATEGORIES.map((c) => `<a href="/category/${c.key}">${esc(c.label)}</a>`).join(', ')}.</p>`,
    }),
    { status: 404, maxAge: 60 },
  );
}

router.use((req, res) => renderNotFound(res));

// The API's JSON error handler would answer a browser with a JSON blob, so the
// portal renders its own page — and never caches a failure.
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  console.error('[portal]', req.originalUrl, err);
  if (res.headersSent) return;
  sendPage(
    res,
    layout({
      title: `Something went wrong | ${SITE_NAME}`,
      description: 'This page could not be loaded.',
      canonicalPath: '/',
      noindex: true,
      content: '<h1>Something went wrong</h1><p>Please try again in a moment, or <a href="/">go back to the home page</a>.</p>',
    }),
    { status: 500, maxAge: 0 },
  );
});

export default router;
