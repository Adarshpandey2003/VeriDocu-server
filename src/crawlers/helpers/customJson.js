// Generic config-driven JSON careers helper.
// Many company career SPAs load jobs from a bespoke JSON endpoint. Rather than a
// helper per company, this one is configured per source via company_careers.selectors:
//
//   {
//     "apiUrl":   "https://example.com/api/jobs",   // required
//     "method":   "GET",                             // optional, default GET
//     "headers":  { ... },                           // optional
//     "body":     { ... },                           // optional (POST payload)
//     "arrayPath":"data.jobs",                       // where the array lives ("" = root)
//     "fields": {                                    // dotted paths into each job object
//       "externalId":    "JobId",
//       "title":         "JobTitle",
//       "description":   "JobDescription",           // HTML ok — converted to structured text
//       "location":      "jobLocations[].name",      // "[]" maps over an array, joins names
//       "applyUrl":      "careerPortalUrl",
//       "employmentType":"Department",
//       "skills":        "skillNames"
//     }
//   }

import { htmlToStructuredText } from '../base.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Resolve a dotted path, supporting a single "[]" array-map segment.
// e.g. "jobLocations[].name" → array of names; "data.Jobs" → nested array.
function resolve(obj, path) {
  if (obj == null || !path) return undefined;
  if (path.includes('[]')) {
    const [preRaw, postRaw] = path.split('[]');
    let arr = resolve(obj, preRaw.replace(/\.$/, ''));
    // Some APIs return a stringified JSON array (e.g. "[{\"Address\":\"…\"}]").
    if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { return undefined; } }
    if (!Array.isArray(arr)) return undefined;
    const sub = postRaw.replace(/^\./, '');
    return arr.map((el) => (sub ? resolve(el, sub) : el)).filter((v) => v != null && v !== '');
  }
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/**
 * Fetch the raw job array from a configured JSON endpoint.
 * @param {object} config - the company_careers.selectors object
 */
export async function fetchCustomJson(config) {
  if (!config || !config.apiUrl) throw new Error('custom-json: selectors.apiUrl is required');
  const { apiUrl, method = 'GET', headers = {}, body, paging } = config;

  const fetchOne = async (url, bodyOverride) => {
    const payload = bodyOverride !== undefined ? bodyOverride : body;
    const res = await fetch(url, {
      method,
      headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
      ...(payload ? { body: typeof payload === 'string' ? payload : JSON.stringify(payload) } : {}),
    });
    if (!res.ok) throw new Error(`custom-json ${url} returned ${res.status}`);
    const data = await res.json();
    let arr = config.arrayPath ? resolve(data, config.arrayPath) : data;
    // Flatten one level of nesting (e.g. arrayPath "data[].jobs" yields an array of
    // per-category job arrays that we flatten into a single job list).
    if (Array.isArray(arr) && arr.length && Array.isArray(arr[0])) arr = arr.flat();
    return Array.isArray(arr) ? arr : [];
  };

  // Optional pagination. `paging` = { param, start, step, pages } where {page} in
  // apiUrl/body is substituted with the running offset (or page number).
  // Some portals cap page size, so several small requests are needed to reach India rows.
  if (paging && paging.pages > 1) {
    const { start = 1, step = 1, pages } = paging;
    const out = [];
    for (let i = 0; i < pages; i++) {
      const val = start + i * step;
      const url = apiUrl.replace(/\{page\}/g, String(val));
      const bodyStr = body ? JSON.stringify(body).replace(/"\{page\}"|\{page\}/g, String(val)) : undefined;
      let batch = [];
      try {
        batch = await fetchOne(url, bodyStr ? JSON.parse(bodyStr) : undefined);
      } catch (e) {
        if (i === 0) throw e; // first page must work
        break;                // later pages: stop quietly
      }
      if (batch.length === 0) break;
      out.push(...batch);
    }
    return out;
  }

  return fetchOne(apiUrl);
}

/**
 * Normalize one raw job object into the standard crawler shape using the field map.
 * @param {object} raw
 * @param {object} config - selectors object (uses config.fields)
 * @param {string} careerUrl - fallback apply URL (the source's career_page_url)
 */
export function normalizeJob(raw, config, careerUrl) {
  const f = (config && config.fields) || {};
  const val = (key) => (f[key] ? resolve(raw, f[key]) : undefined);

  let loc = val('location');
  if (Array.isArray(loc)) loc = [...new Set(loc.map(String).filter(Boolean))].join(', ');

  let externalId = val('externalId');

  let applyUrl = String(val('applyUrl') || '');
  // Portals that don't return a job URL (Dell/Uber/LG) build one from the id.
  if (!applyUrl && config?.urlTemplate && externalId != null && externalId !== '') {
    applyUrl = String(config.urlTemplate).replace(/\{id\}/g, encodeURIComponent(String(externalId)));
  }
  if (!applyUrl) applyUrl = String(careerUrl || '');
  // Absolutize relative paths (e.g. Amazon's job_path "/en/jobs/…") against the API origin.
  if (applyUrl.startsWith('/') && config?.apiUrl) {
    try { applyUrl = new URL(applyUrl, config.apiUrl).toString(); } catch { /* keep as-is */ }
  }

  if ((externalId == null || externalId === '') && applyUrl) {
    externalId = applyUrl.split('/').filter(Boolean).pop();
  }

  const title = String(val('title') || '').trim();
  const skills = val('skills');

  // `description` may be a single path or an array of paths to concatenate
  // (e.g. Atlassian splits overview/responsibilities/qualifications).
  let descHtml;
  if (Array.isArray(f.description)) {
    descHtml = f.description.map((p) => resolve(raw, p)).filter(Boolean).join('\n\n');
  } else {
    descHtml = val('description');
  }

  return {
    externalId: externalId ? String(externalId) : (applyUrl || title),
    title,
    location: String(loc || '').trim(),
    description: htmlToStructuredText(descHtml || '').slice(0, 8000) || title,
    applyUrl,
    employmentType: String(val('employmentType') || 'Full-time'),
    requiredSkills: Array.isArray(skills) ? skills.map(String).filter(Boolean) : (skills ? [String(skills)] : []),
    raw,
  };
}
