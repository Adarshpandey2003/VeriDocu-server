// Idempotent seed for company career crawler sources.
// Run: node scripts/seedCompanyCareers.mjs
//
// - Upserts a companies row (crawler companies have no owning user).
// - Registers a company_careers source once per career_page_url.
// Working sources are enabled; sources that still need per-site configuration
// (Darwinbox behind Cloudflare, custom SPAs with no public API) are registered
// disabled so an admin can configure `selectors` and enable them later.

import pool from '../src/config/database.js';

const favicon = (domain) => `https://www.google.com/s2/favicons?domain=${domain}&sz=128`;

const SOURCES = [
  // ── Working: Keka (public embed-jobs API) ──────────────────────────────
  { name: 'SquadStack', slug: 'squadstack-ext', domain: 'squadstack.ai',
    careerUrl: 'https://www.squadstack.ai/careers', ats: 'keka', boardKey: 'squadrun', enabled: true },

  // ── Working: custom JSON APIs (config-driven customJson helper) ─────────
  { name: 'Wingify', slug: 'wingify-ext', domain: 'wingify.com',
    careerUrl: 'https://wingify.com/careers/', ats: 'custom-json', enabled: true,
    selectors: {
      apiUrl: 'https://wingify.com/wp-json/api/get-active-jobs',
      arrayPath: '',
      fields: { title: 'title', location: 'jobLocations[].name', applyUrl: 'careerPortalUrl', employmentType: 'departmentName' },
    } },
  { name: 'Leap Finance', slug: 'leapfinance-ext', domain: 'leapfinance.com',
    careerUrl: 'https://careers.leapfinance.com/', ats: 'custom-json', enabled: true,
    selectors: {
      apiUrl: 'https://careers-api-eight.vercel.app/api/jobs',
      arrayPath: 'Jobs',
      fields: { externalId: 'JobId', title: 'JobTitle', description: 'JobDescription', location: 'Location[].Address', employmentType: 'Department' },
    } },
  { name: 'Leverage Edu', slug: 'leverage-edu', domain: 'leverageedu.com',
    careerUrl: 'https://leverageedu.com/work-with-us/', ats: 'custom-json', enabled: true,
    selectors: {
      apiUrl: 'https://api.leverageedu.com/services/ip/careers/get-job-list?category=&job_location=&job_type=',
      arrayPath: 'data[].jobs',
      fields: { externalId: 'career_id', title: 'job_roles', description: 'job_description', location: 'job_location', employmentType: 'job_type' },
    } },

  // ── SAP SuccessFactors ─────────────────────────────────────────────────
  { name: 'IDP Education', slug: 'idp-ext', domain: 'idp.com',
    careerUrl: 'https://jobs.idp.com/search/', ats: 'successfactors', enabled: true },
];

// NOTE: Sources for Darwinbox tenants (PhysicsWallah, Orange Health, Bharti
// Foundation) and ~47 bespoke career SPAs (Google, Meta, Apple, Lenskart,
// Testbook, Zoho, Tech Mahindra, …) were removed after verification: they have
// no reachable public jobs API, so they could never produce listings. Their
// original configuration is archived in scripts/removed-crawler-sources.json.
// Only re-add one here once it has been confirmed to return jobs.

async function seed() {
  let added = 0, skipped = 0;
  for (const s of SOURCES) {
    let { rows } = await pool.query('SELECT id FROM companies WHERE slug = $1', [s.slug]);
    let companyId = rows[0]?.id;
    if (!companyId) {
      const ins = await pool.query(
        `INSERT INTO companies (name, slug, logo_url, verification_status)
         VALUES ($1, $2, $3, 'pending') RETURNING id`,
        [s.name, s.slug, favicon(s.domain)]
      );
      companyId = ins.rows[0].id;
    }

    const exists = await pool.query('SELECT 1 FROM company_careers WHERE career_page_url = $1', [s.careerUrl]);
    if (exists.rows.length) { skipped++; continue; }

    await pool.query(
      `INSERT INTO company_careers
         (company_id, career_page_url, ats_type, board_key, enabled, needs_browser, max_jobs_per_run, selectors)
       VALUES ($1, $2, $3, $4, $5, $6, 30, $7)`,
      [companyId, s.careerUrl, s.ats, s.boardKey || null, !!s.enabled, s.ats === 'darwinbox', s.selectors ? JSON.stringify(s.selectors) : null]
    );
    added++;
    console.log(`+ ${s.name} (${s.ats}${s.enabled ? ', enabled' : ', disabled'})`);
  }
  console.log(`\nDone. Added ${added}, skipped ${skipped} (already present).`);
  process.exit(0);
}

seed().catch((e) => { console.error('SEED ERROR:', e.message); process.exit(1); });
