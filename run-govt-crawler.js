// Manual trigger for the govt-jobs crawler, for local runs and first backfills.
//
//   node run-govt-crawler.js                      # all configured categories
//   node run-govt-crawler.js --limit 5            # stop after 5 detail pages
//   node run-govt-crawler.js --category latest-jobs --category result
//
// Posts land in cms_posts as drafts. Requires DATABASE_URL (server/.env).
import dotenv from 'dotenv';

dotenv.config();

import pool from './src/config/database.js';
import { runGovtSource } from './src/crawlers/govtRunner.js';

const args = process.argv.slice(2);

function flagValues(name) {
  const out = [];
  args.forEach((arg, i) => {
    if (arg === `--${name}` && args[i + 1]) out.push(args[i + 1]);
  });
  return out;
}

const limit = parseInt(flagValues('limit')[0], 10);
const categories = flagValues('category');

const { rows } = await pool.query("SELECT * FROM crawler_sources WHERE key = 'sarkariresult'");
if (rows.length === 0) {
  console.error('No "sarkariresult" source row. Start the server once (npm run dev) so migrations run, then retry.');
  await pool.end();
  process.exit(1);
}

// The row is the config; CLI flags override it for this run only, so a quick
// test never has to touch the stored settings.
const source = rows[0];
if (Number.isFinite(limit)) source.max_per_run = limit;
if (categories.length > 0) source.search_queries = categories;

console.log(`Crawling ${source.display_name}: [${source.search_queries.join(', ')}], max ${source.max_per_run} posts`);

const result = await runGovtSource(source, { triggeredBy: 'manual' });
console.log(result);

await pool.end();
