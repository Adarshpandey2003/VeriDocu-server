// Runs the govt-jobs crawler: walk each SarkariResult listing page, fetch every
// linked detail page, and store the result in `cms_posts` as a draft for an
// admin to review and publish.
//
// Scraped posts are only ever written while they are still drafts — once an
// admin publishes (or edits) one, a later run leaves it alone.
import pool from '../config/database.js';
import { BlockedError, randomDelay } from './base.js';
import { CATEGORY_BY_PATH, fetchHtml, fetchListing, parseDetail } from './sarkariResult.js';

const logger = {
  info: (...args) => console.log('[INFO]', ...args),
  warn: (...args) => console.warn('[WARN]', ...args),
  error: (...args) => console.error('[ERROR]', ...args),
};

// A draft is re-scraped at most once a day; the site edits posts in place as
// dates get extended and links go live.
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_SLUG_ATTEMPTS = 5;

const INSERT_COLUMNS = `
  slug, title, organization, category, status,
  brief_info, important_dates, application_fee, age_limit, vacancy_details,
  eligibility, how_to_apply, important_links, advertisement_no, total_vacancies,
  meta_title, meta_description, source_key, source_url, source_scraped_at`;

function insertValues(record, slug, category, sourceKey) {
  return [
    slug,
    record.title.slice(0, 500),
    record.organization,
    category,
    record.briefInfo,
    JSON.stringify(record.importantDates || {}),
    JSON.stringify(record.applicationFee || {}),
    JSON.stringify(record.ageLimit || {}),
    JSON.stringify(record.vacancyDetails || []),
    record.eligibility,
    record.howToApply,
    JSON.stringify(record.importantLinks || []),
    record.advertisementNo,
    record.totalVacancies,
    record.metaTitle,
    record.metaDescription,
    sourceKey,
    record.sourceUrl,
  ];
}

/**
 * Insert a scraped post, tolerating both unique constraints on the table.
 * Returns null when the post is already stored — the caller's earlier lookup by
 * `source_url` can go stale, since a second run (CLI, admin button, cron) may
 * have written the same page in between.
 */
async function insertPost(record, { slug, category, sourceKey }) {
  // `slug` is globally unique across hand-written and scraped posts, so a
  // collision with an unrelated post falls back to a numbered variant.
  for (let attempt = 1; attempt <= MAX_SLUG_ATTEMPTS; attempt += 1) {
    const candidate = attempt === 1 ? slug : `${slug}-${attempt}`;
    const result = await pool.query(
      `INSERT INTO cms_posts (${INSERT_COLUMNS})
       VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, NOW())
       ON CONFLICT DO NOTHING
       RETURNING id`,
      insertValues(record, candidate, category, sourceKey),
    );
    if (result.rows.length > 0) return result.rows[0].id;

    // Nothing was written: either this page is already stored (done — leave the
    // existing row alone) or an unrelated post owns the slug (try the next one).
    const stored = await pool.query('SELECT id FROM cms_posts WHERE source_url = $1', [record.sourceUrl]);
    if (stored.rows.length > 0) return null;
  }
  throw new Error(`Could not find a free slug for "${slug}"`);
}

async function updateDraft(postId, record) {
  await pool.query(
    `UPDATE cms_posts SET
       title = $2, organization = $3, brief_info = $4,
       important_dates = $5, application_fee = $6, age_limit = $7, vacancy_details = $8,
       eligibility = $9, how_to_apply = $10, important_links = $11,
       advertisement_no = $12, total_vacancies = $13,
       meta_title = $14, meta_description = $15, source_scraped_at = NOW()
     WHERE id = $1 AND status = 'draft'`,
    [
      postId,
      record.title.slice(0, 500),
      record.organization,
      record.briefInfo,
      JSON.stringify(record.importantDates || {}),
      JSON.stringify(record.applicationFee || {}),
      JSON.stringify(record.ageLimit || {}),
      JSON.stringify(record.vacancyDetails || []),
      record.eligibility,
      record.howToApply,
      JSON.stringify(record.importantLinks || []),
      record.advertisementNo,
      record.totalVacancies,
      record.metaTitle,
      record.metaDescription,
    ],
  );
}

/**
 * Crawl one govt-jobs source. Mirrors `runner.runSource`'s contract: creates or
 * reuses the `crawler_runs` row, and always records a terminal status.
 */
export async function runGovtSource(source, { runId: existingRunId, triggeredBy = 'cron' } = {}) {
  let runId = existingRunId;
  if (!runId) {
    const created = await pool.query(
      `INSERT INTO crawler_runs (source_id, status, triggered_by) VALUES ($1, 'running', $2) RETURNING id`,
      [source.id, triggeredBy],
    );
    runId = created.rows[0].id;
  }

  const configured = Array.isArray(source.search_queries) ? source.search_queries.filter(Boolean) : [];
  const paths = configured.length > 0 ? configured : Object.keys(CATEGORY_BY_PATH);
  const maxPerRun = Math.max(1, source.max_per_run || 40);

  let found = 0;
  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  let processed = 0;
  let failures = 0;
  let status = 'ok';
  let errorText = null;

  const log = (msg) => logger.info(`[crawler:${source.key}] ${msg}`);

  // Two runs over the same listings just race each other for the same pages, so
  // the second one steps aside. The age window keeps a crashed run — whose row
  // stays 'running' forever — from blocking the source permanently.
  const overlapping = await pool.query(
    `SELECT id FROM crawler_runs
      WHERE source_id = $1 AND id <> $2 AND status = 'running'
        AND started_at > NOW() - INTERVAL '30 minutes'
      LIMIT 1`,
    [source.id, runId],
  );
  if (overlapping.rows.length > 0) {
    log('another run is already in progress, skipping');
    await pool.query(
      `UPDATE crawler_runs SET finished_at = NOW(), status = 'skipped', error_text = $2 WHERE id = $1`,
      [runId, 'Another run was already in progress'],
    );
    return { runId, status: 'skipped', found: 0, inserted: 0, updated: 0, skipped: 0, failures: 0 };
  }

  try {
    for (const path of paths) {
      if (processed >= maxPerRun) break;

      const category = CATEGORY_BY_PATH[String(path).toLowerCase().replace(/^\/|\/$/g, '')];
      if (!category) {
        logger.warn(`[crawler:${source.key}] unknown listing path "${path}", skipping`);
        status = status === 'ok' ? 'partial' : status;
        errorText = errorText || `Unknown listing path "${path}"`;
        continue;
      }

      let items;
      try {
        items = await fetchListing(path, { limit: 200 });
      } catch (err) {
        if (err instanceof BlockedError) throw err;
        logger.warn(`[crawler:${source.key}] listing "${path}" failed: ${err.message}`);
        status = status === 'ok' ? 'partial' : status;
        errorText = errorText || err.message;
        continue;
      }

      found += items.length;
      log(`${path}: ${items.length} listed`);

      for (const item of items) {
        if (processed >= maxPerRun) break;

        const existing = await pool.query(
          'SELECT id, status, source_scraped_at FROM cms_posts WHERE source_url = $1',
          [item.url],
        );
        const row = existing.rows[0];

        if (row) {
          // Anything an admin has published is theirs now.
          if (row.status !== 'draft') continue;
          const age = row.source_scraped_at ? Date.now() - new Date(row.source_scraped_at).getTime() : Infinity;
          if (age < REFRESH_AFTER_MS) continue;
        }

        try {
          const html = await fetchHtml(item.url);
          const record = await parseDetail(html, item.url);

          if (row) {
            await updateDraft(row.id, record);
            updated += 1;
          } else {
            const postId = await insertPost(record, {
              slug: record.slug || item.slug,
              category,
              sourceKey: source.key,
            });
            if (postId) inserted += 1;
            else skipped += 1;
          }
          processed += 1;
        } catch (err) {
          if (err instanceof BlockedError) throw err;
          failures += 1;
          logger.warn(`[crawler:${source.key}] ${item.url} failed: ${err.message}`);
          errorText = errorText || err.message;
        }

        // Be a polite guest: the site is a single WordPress box.
        await randomDelay(700, 1800);
      }
    }

    if (failures > 0 && status === 'ok') status = 'partial';
    if (inserted === 0 && updated === 0 && failures > 0) status = 'error';
    log(`done: ${inserted} new, ${updated} refreshed, ${skipped} already stored, ${failures} failed`);
  } catch (err) {
    status = err instanceof BlockedError ? 'blocked' : 'error';
    errorText = err.message || String(err);
    logger.error(`[crawler:${source.key}] run failed: ${errorText}`);
  }

  await pool.query(
    `UPDATE crawler_runs
       SET finished_at = NOW(), status = $1, found_count = $2, new_count = $3, error_text = $4
     WHERE id = $5`,
    [status, found, inserted, errorText, runId],
  );
  await pool.query(
    'UPDATE crawler_sources SET last_run_at = NOW(), last_status = $1, last_error = $2 WHERE id = $3',
    [status, errorText, source.id],
  );

  return { runId, status, found, inserted, updated, skipped, failures };
}

export default { runGovtSource };
