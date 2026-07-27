// Applies the verified ATS configuration for existing company_careers rows.
// Run: node scripts/updateCompanyCareerConfigs.mjs
//
// Idempotent — matches an existing source by company name and updates its
// ats_type / board_key / career_page_url / selectors. Use this after a fresh
// database restore, or to re-apply a config that was changed by hand.
//
// Every entry below was verified end-to-end against the live portal: the URL
// returns jobs, the field map extracts them, and the pipeline ingests them.

import pool from '../src/config/database.js';

const CONFIGS = [
  // ── Oracle Recruiting Cloud (ORC) ─────────────────────────────────────────
  { name: 'Dell Technologies', ats: 'custom-json', enabled: true,
    careerUrl: 'https://iawmqy.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/careers/jobs?location=India&locationId=300000000471053&locationLevel=country&mode=location',
    selectors: {
      apiUrl: 'https://iawmqy.fa.ocs.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=findReqs;siteNumber=CX_1,selectedLocationsFacet=300000000471053,limit=50,sortBy=POSTING_DATES_DESC',
      arrayPath: 'items[].requisitionList',
      urlTemplate: 'https://iawmqy.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/careers/job/{id}',
      fields: { externalId: 'Id', title: 'Title', location: 'PrimaryLocation', employmentType: 'JobFamily' },
    } },
  { name: 'Nokia', ats: 'custom-json', enabled: true,
    careerUrl: 'https://jobs.nokia.com/en/sites/CX_1/jobs?location=India&locationId=300000000471745&locationLevel=country&mode=location',
    selectors: {
      apiUrl: 'https://fa-evmr-saasfaprod1.fa.ocs.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=findReqs;siteNumber=CX_1,limit=50,locationId=300000000471745,sortBy=POSTING_DATES_DESC',
      arrayPath: 'items[].requisitionList',
      urlTemplate: 'https://jobs.nokia.com/en/sites/CX_1/job/{id}',
      fields: { externalId: 'Id', title: 'Title', location: 'PrimaryLocation', employmentType: 'JobFamily' },
    } },

  // ── Workday ───────────────────────────────────────────────────────────────
  { name: 'Ciena',    ats: 'workday', enabled: true, boardKey: 'ciena.wd5.myworkdayjobs.com|Careers',
    careerUrl: 'https://ciena.wd5.myworkdayjobs.com/Careers' },
  { name: 'Broadcom', ats: 'workday', enabled: true, boardKey: 'broadcom.wd1.myworkdayjobs.com|External_Career',
    careerUrl: 'https://broadcom.wd1.myworkdayjobs.com/External_Career' },
  { name: 'Cisco',    ats: 'workday', enabled: true, boardKey: 'cisco.wd5.myworkdayjobs.com|Cisco_Careers' },
  { name: 'Samsung',  ats: 'workday', enabled: true, boardKey: 'sec.wd3.myworkdayjobs.com|Samsung_Careers' },

  // ── Bespoke JSON APIs ─────────────────────────────────────────────────────
  { name: 'Atlassian', ats: 'custom-json', enabled: true,
    careerUrl: 'https://www.atlassian.com/company/careers/all-jobs',
    selectors: {
      apiUrl: 'https://www.atlassian.com/endpoint/careers/listings',
      arrayPath: '',
      fields: { externalId: 'id', title: 'title', description: ['overview', 'responsibilities', 'qualifications'],
                location: 'locations[]', applyUrl: 'portalJobPost.portalUrl', employmentType: 'type' },
    } },
  { name: 'HubSpot', ats: 'custom-json', enabled: true,
    careerUrl: 'https://www.hubspot.com/careers/jobs',
    selectors: {
      apiUrl: 'https://wtcfns.hubspot.com/careers/graphql', method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { query: '{ jobs { id title absolute_url location { name } department { name } } }' },
      arrayPath: 'data.jobs',
      fields: { externalId: 'id', title: 'title', location: 'location.name', applyUrl: 'absolute_url', employmentType: 'department.name' },
    } },
  { name: 'LG Electronics', ats: 'custom-json', enabled: true,
    careerUrl: 'https://globalcareers.lge.com/jobs',
    selectors: {
      apiUrl: 'https://globalcareers.lge.com/api/job/v1/jobs/?page={page}&size=20',
      paging: { start: 1, step: 1, pages: 12 },
      arrayPath: 'data.list',
      urlTemplate: 'https://globalcareers.lge.com/jobs/{id}',
      fields: { externalId: 'id', title: 'title', description: 'content', location: 'location', employmentType: 'jobFamily' },
    } },
  { name: 'Amazon', ats: 'custom-json', enabled: true,
    careerUrl: 'https://www.amazon.jobs/en/',
    selectors: {
      apiUrl: 'https://www.amazon.jobs/en/search.json?normalized_country_code[]=IND&result_limit=50&offset=0&sort=recent',
      arrayPath: 'jobs',
      fields: { externalId: 'id', title: 'title', description: 'description', location: 'normalized_location', applyUrl: 'job_path', employmentType: 'job_schedule_type' },
    } },
  { name: 'AMD', ats: 'custom-json', enabled: true,
    careerUrl: 'https://careers.amd.com/careers-home/jobs',
    selectors: {
      apiUrl: 'https://careers.amd.com/api/jobs?page=1&location=India&stretch=10&stretchUnit=MILES&num=50',
      arrayPath: 'jobs[].data',
      fields: { externalId: 'req_id', title: 'title', description: 'description', location: 'full_location', applyUrl: 'apply_url', employmentType: 'employment_type' },
    } },

  // ── SAP SuccessFactors ────────────────────────────────────────────────────
  { name: 'SAP', ats: 'successfactors', enabled: true,
    careerUrl: 'https://jobs.sap.com/search/?q=&locationsearch=India' },

  // ── SmartRecruiters ───────────────────────────────────────────────────────
  { name: 'ServiceNow',      ats: 'smartrecruiters', enabled: true, boardKey: 'servicenow' },
  { name: 'Western Digital', ats: 'smartrecruiters', enabled: true, boardKey: 'westerndigital' },
  { name: 'Swiggy',          ats: 'smartrecruiters', enabled: true, boardKey: 'swiggy' },
  { name: 'CARS24',          ats: 'smartrecruiters', enabled: true, boardKey: 'cars24' },
  { name: 'CollegeDekho',    ats: 'smartrecruiters', enabled: true, boardKey: 'collegedekho' },
  { name: 'Shipsy',          ats: 'smartrecruiters', enabled: true, boardKey: 'shipsy' },

];

// Removed after verification (source rows deleted; archived in
// scripts/removed-crawler-sources.json):
//   Uber  — the search API lists India jobs, but postings carry no inline
//           description and uber.com returns 403 to server-side detail fetches,
//           so nothing passes the ingest quality gate.
//   HSBC  — the public jobs API only ever returns China listings (verified
//           across 120 paged results); India roles are not exposed through it.
// Both would need browser-rendered scraping to be viable.

async function run() {
  let updated = 0, missing = [];
  for (const c of CONFIGS) {
    const sets = ['ats_type = $2', 'enabled = $3', 'needs_browser = FALSE'];
    const vals = [c.name, c.ats, c.enabled !== false];
    let i = 4;
    if (c.boardKey)   { sets.push(`board_key = $${i++}`);       vals.push(c.boardKey); }
    if (c.careerUrl)  { sets.push(`career_page_url = $${i++}`); vals.push(c.careerUrl); }
    if (c.selectors)  { sets.push(`selectors = $${i++}`);       vals.push(JSON.stringify(c.selectors)); }
    sets.push(`last_error = $${i++}`); vals.push(c.lastError || null);

    const res = await pool.query(
      `UPDATE company_careers SET ${sets.join(', ')}
       WHERE id = (SELECT cc.id FROM company_careers cc
                   JOIN companies co ON co.id = cc.company_id
                   WHERE co.name = $1 LIMIT 1)`,
      vals
    );
    if (res.rowCount) { updated++; console.log(`✓ ${c.name} (${c.ats}${c.enabled === false ? ', disabled' : ''})`); }
    else missing.push(c.name);
  }
  console.log(`\nUpdated ${updated}/${CONFIGS.length}.`);
  if (missing.length) console.log(`No company_careers row for: ${missing.join(', ')}`);
  process.exit(0);
}

run().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
