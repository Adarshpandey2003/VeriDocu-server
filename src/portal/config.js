// Configuration for the public government-jobs portal served on its own
// hostname. Everything here is env-overridable so the subdomain can move
// without a code change.

// Comma-separated so local dev can add `localhost`.
export const PORTAL_HOSTS = String(process.env.GOVT_PORTAL_HOST || 'sarkariresult.veriboard.in')
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

// Absolute origin used for canonical URLs, sitemap entries and OG tags. Must be
// the host you want Google to index — never a preview or localhost URL in prod.
export const PORTAL_ORIGIN = (process.env.GOVT_PORTAL_URL || `https://${PORTAL_HOSTS[0]}`).replace(/\/$/, '');

export const SITE_NAME = process.env.GOVT_PORTAL_NAME || 'Sarkari Result';
export const SITE_TAGLINE = 'Latest government jobs, results, admit cards and answer keys';
export const PUBLISHER = 'VeriBoard';
export const PUBLISHER_URL = process.env.CLIENT_URL || 'https://www.veriboard.in';

// Order matters: this drives the nav, the home page sections and the sitemap.
export const CATEGORIES = [
  { key: 'latest-jobs', label: 'Latest Jobs', heading: 'Latest Government Jobs', blurb: 'Newly released online forms and recruitment notifications from central and state government departments.' },
  { key: 'results', label: 'Results', heading: 'Sarkari Results', blurb: 'Declared results, merit lists and score cards for government examinations.' },
  { key: 'admit-card', label: 'Admit Card', heading: 'Admit Cards', blurb: 'Hall tickets and call letters released for upcoming government exams.' },
  { key: 'answer-key', label: 'Answer Key', heading: 'Answer Keys', blurb: 'Provisional and final answer keys with objection windows.' },
  { key: 'syllabus', label: 'Syllabus', heading: 'Exam Syllabus', blurb: 'Detailed syllabus and exam patterns for government recruitment exams.' },
  { key: 'admissions', label: 'Admissions', heading: 'Admissions', blurb: 'Entrance exams and admission notifications for government institutions.' },
];

export const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);
export const CATEGORY_BY_KEY = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));

export const PAGE_SIZE = 50;

/** True when this request arrived on the portal hostname rather than the API's. */
export function isPortalHost(req) {
  return PORTAL_HOSTS.includes(String(req.hostname || '').toLowerCase());
}

export function absoluteUrl(pathname = '/') {
  return `${PORTAL_ORIGIN}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
}
