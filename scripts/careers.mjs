// Jobs read straight from companies' own careers pages, for companies whose
// postings are not on a job board the collector knows. A careers page is plain
// HTML with a link per opening: links whose text reads like a tech job title
// are followed, and the page behind each one is classified like any posting.
// Pages that build their list with JavaScript yield nothing and are skipped.
//
// Many careers pages only send visitors on to a job board; those boards are
// returned so the collector can read the company from its board from then on.
//
// data/career-pages.json: [{ name, url, abroad? }], from the Israeli Tech Map.
// "abroad" marks multinationals, whose postings must mention Israel to count.

import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { classify, htmlToText, isIsrael, isSeniorTitle, isTechTitle } from '../docs/lib/classify.js';
import { fingerprint } from './discover.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const CACHE_DAYS = 30;
const MAX_LINKS_PER_COMPANY = 25;
const MINUTES = 30;
// Sites read at once, each by its own worker (see reader below).
const READERS = 16;
// A reader silent for this long is stuck on a page; no company gets more than COMPANY_MS.
const FREEZE_MS = 30000;
const COMPANY_MS = 150000;
// SHARD=i/n: this copy reads every n-th company (the workflow runs several at once).
const [SHARD, SHARDS] = (process.env.SHARD || '0/1').split('/').map(Number);
const mine = (list) => list.filter((_, i) => i % SHARDS === SHARD);

export async function fetchPage(url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9,he;q=0.8' }, signal: AbortSignal.timeout(12000), redirect: 'follow' });
    if (!res.ok || !/html/i.test(res.headers.get('content-type') || '')) return null;
    const html = await res.text();
    return { url: res.url, html: html.length > 1500000 ? html.slice(0, 1500000) : html };
  } catch { return null; }
}

// A link's text is bounded: on a big page full of unclosed <a> tags an
// unbounded match scans to the end from every one of them and takes minutes.
const LINK = /<a\b[^>]{0,2000}?href\s*=\s*["']([^"'#][^"']{0,2000})["'][^>]{0,2000}>([\s\S]{0,3000}?)<\/a>/gi;
const stripCode = (html) => html.replace(/<(script|style|noscript|svg|template)\b[\s\S]{0,300000}?<\/\1>/gi, ' ');
// Navigation and footers carry text ("20 years of innovation") that is not about the job.
export const stripChrome = (html) => stripCode(html).replace(/<(nav|header|footer|form)\b[\s\S]{0,100000}?<\/\1>/gi, ' ');
const oneLine = (html) => htmlToText(html).replace(/\s+/g, ' ').trim();

// Links on a careers page that look like openings: [{ title, url }].
export function jobLinks(html, pageUrl) {
  const found = new Map();
  const page = new URL(pageUrl);
  for (const m of stripCode(html).matchAll(LINK)) {
    let url;
    try { url = new URL(m[1].replace(/&amp;/g, '&'), pageUrl); } catch { continue; }
    if (!/^https?:$/.test(url.protocol) || (url.origin + url.pathname === page.origin + page.pathname && !url.search)) continue;
    // A card often wraps the title together with the location and a button.
    const heading = m[2].match(/<(h[1-6]|strong|b)\b[^>]*>([\s\S]*?)<\/\1>/i);
    const title = oneLine(heading ? heading[2] : m[2]);
    if (title.length < 5 || title.length > 90 || !isTechTitle(title) || isSeniorTitle(title)) continue;
    // Product and blog pages use the same words; an opening names a role.
    if (!ROLE.test(title) || /\b(center|portal|docs|documentation|api|community|hub|tools?|program|platform)\b|למפתחים/i.test(title)) continue;
    url.hash = '';
    if (!found.has(url.href)) found.set(url.href, { title, url: url.href });
  }
  return [...found.values()].slice(0, MAX_LINKS_PER_COMPANY);
}

// The homepage's link to the careers page, if it has one on a site we can read.
export function careersLink(html, pageUrl) {
  for (const m of stripCode(html).matchAll(LINK)) {
    const text = oneLine(m[2]);
    if (text.length > 40 || !/\b(careers?|jobs|join us|join our team|open positions|we.re hiring|work with us)\b|קריירה|דרושים|משרות/i.test(`${text} ${m[1].slice(0, 80)}`)) continue;
    try {
      const url = new URL(m[1].replace(/&amp;/g, '&'), pageUrl);
      if (/^https?:$/.test(url.protocol) && !/linkedin\.com|facebook\.com|greenhouse\.io|lever\.co|ashbyhq\.com|comeet\.co|myworkdayjobs\.com/i.test(url.hostname)) return url.href;
    } catch { /* malformed link */ }
  }
  return null;
}

const ROLE =/\b(engineer|developer|programmer|researcher|scientist|analyst|tester|student|intern|qa|devops|sre|administrator|specialist|team member)\b|מפתח|מהנדס|בודק|חוקר|אלגוריתמאי|סטודנט|מתכנת/i;
// What the page of a real opening talks about.
const POSTING = /\b(requirements?|qualifications?|responsibilit\w+|what you.ll do|who you are|about the (role|position|job)|apply now|apply for|submit your (cv|resume)|send (us )?your (cv|resume))\b|דרישות|תיאור התפקיד|תיאור המשרה|קורות חיים/i;

const idOf = (url) => `site:${createHash('sha1').update(url).digest('hex').slice(0, 16)}`;

// One company's site, read inside a worker (see reader below).
// previousJobs: the jobs it had last run; cache: { [job url]: date it was rejected }.
async function readCompany(company, previousJobs, cache) {
  const previous = new Map(previousJobs.map((j) => [j.id, j]));
  const out = { jobs: [], boards: [], rejected: [], page: false, read: 0 };
  const found = [];
  const noteBoards = async (p) => { if (p) found.push(...await fingerprint(`${p.url}\n${p.html}`)); };
  let page = await fetchPage(company.url);
  await noteBoards(page);
  // Only the homepage is known: the careers page is whatever it links to as such.
  if (page && company.home && !found.length) {
    const careers = careersLink(page.html, page.url);
    if (!careers) return out;
    page = await fetchPage(careers);
    await noteBoards(page);
  }
  // One board, not several (a page listing other companies' boards is no clue).
  const distinct = new Set(found.map((b) => `${b.ats}/${b.slug}`));
  if (distinct.size === 1) out.boards.push({ name: company.name, ...found[0] });
  // The site is down: keep what this company had.
  if (!page) { out.jobs.push(...previousJobs); return out; }
  out.page = true;
  for (const link of jobLinks(page.html, page.url)) {
    const id = idOf(link.url);
    if (previous.has(id)) { out.jobs.push(previous.get(id)); continue; }
    if (cache[link.url]) continue;
    const detail = await fetchPage(link.url);
    if (!detail) continue;
    out.read++;
    const text = htmlToText(stripChrome(detail.html));
    // The link has to lead to a page about that job, not to a general page.
    const words = link.title.toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    const aboutJob = text.length > 300 && words.filter((w) => text.toLowerCase().includes(w)).length >= Math.ceil(words.length * 0.7);
    const inIsrael = !company.abroad || isIsrael(text.slice(0, 6000).split(/[\n,.|]/));
    const tags = aboutJob && POSTING.test(text) && inIsrael ? classify({ title: link.title, location: 'Israel', description: text }) : null;
    if (!tags) { out.rejected.push(link.url); continue; }
    out.jobs.push({ id, company: company.name, title: link.title, location: 'Israel', url: link.url, posted: null, source: 'אתר החברה', ...tags });
  }
  return out;
}

// Some pages used to stop the whole process for a quarter of an hour, so most
// of the list was never reached. Each reader is a worker thread that reads one
// company at a time and reports that it is alive; one that goes silent, or
// spends too long on a company, is stopped and replaced, and that company is
// skipped.
if (!isMainThread) {
  setInterval(() => parentPort.postMessage({ tick: true }), 2000);
  parentPort.on('message', async ({ company, previousJobs }) => {
    let result;
    try { result = await readCompany(company, previousJobs, workerData.cache); } catch { result = { failed: 'error' }; }
    parentPort.postMessage({ result });
  });
}

function reader(cache) {
  let worker;
  let onMessage = null;
  const start = () => {
    worker = new Worker(new URL(import.meta.url), { workerData: { cache } });
    worker.on('message', (m) => onMessage?.(m));
    worker.on('error', () => onMessage?.({ dead: true }));
  };
  start();
  return {
    // Resolves to readCompany's result, or { failed: 'froze' | 'slow' | 'crashed' | 'error' }.
    read: (company, previousJobs) => new Promise((resolve) => {
      const began = Date.now();
      let last = began;
      const done = (value) => { clearInterval(timer); onMessage = null; resolve(value); };
      const timer = setInterval(() => {
        const froze = Date.now() - last > FREEZE_MS;
        if (!froze && Date.now() - began < COMPANY_MS) return;
        worker.terminate();
        start();
        done({ failed: froze ? 'froze' : 'slow' });
      }, 1000);
      onMessage = (m) => {
        if (m.tick) last = Date.now();
        else if (m.dead) { start(); done({ failed: 'crashed' }); }
        else done(m.result);
      };
      worker.postMessage({ company, previousJobs });
    }),
    close: () => worker.terminate(),
  };
}

// previousJobs: last run's jobs; cache: { [job url]: ISO date it was rejected },
// and { ['frozen:' + company url]: date } for sites that stopped a reader.
export async function collectCareerPages(previousJobs, cache = {}) {
  let companies;
  try { companies = JSON.parse(await readFile(new URL('../data/career-pages.json', import.meta.url), 'utf8')); } catch { return { jobs: [], cache }; }
  const byCompany = Map.groupBy(previousJobs.filter((j) => j.id.startsWith('site:')), (j) => j.company);
  const now = new Date().toISOString();
  const deadline = Date.now() + MINUTES * 60000;
  const cutoff = Date.now() - CACHE_DAYS * 86400000;
  for (const [url, date] of Object.entries(cache)) if (new Date(date) < cutoff) delete cache[url];
  const jobs = [];
  const boards = [];
  let pages = 0;
  let read = 0;
  let reached = 0;
  const gaveUp = [];

  // Companies with a known careers page are read every run; the long list of
  // homepages starts somewhere else each run and goes as far as time allows.
  const known = mine(companies.filter((c) => !c.home));
  const homes = mine(companies.filter((c) => c.home));
  const start = Math.floor(Math.random() * (homes.length || 1));
  const order = [...known, ...homes.slice(start), ...homes.slice(0, start)];
  const readers = Array.from({ length: Math.min(READERS, order.length) }, () => reader(cache));
  let next = 0;
  await Promise.all(readers.map(async (r) => {
    while (next < order.length) {
      const company = order[next++];
      const had = byCompany.get(company.name) || [];
      // Out of time, or a site that stopped a reader lately: keep what this company had.
      if (Date.now() > deadline || cache[`frozen:${company.url}`]) { jobs.push(...had); continue; }
      reached++;
      const result = await r.read(company, had);
      if (result.failed) {
        jobs.push(...had);
        gaveUp.push(`${company.url} (${result.failed})`);
        if (result.failed === 'froze') cache[`frozen:${company.url}`] = now;
        continue;
      }
      jobs.push(...result.jobs);
      boards.push(...result.boards);
      for (const url of result.rejected) cache[url] = now;
      if (result.page) pages++;
      read += result.read;
    }
  }));
  await Promise.all(readers.map((r) => r.close()));
  if (gaveUp.length) console.log(`careers: gave up on ${gaveUp.join(', ')}`);

  console.log(`career pages${SHARDS > 1 ? ` ${SHARD + 1}/${SHARDS}` : ''}: ${reached} of ${order.length} companies reached, ${pages} pages read, ${read} new postings read, ${jobs.length} kept, ${boards.length} job boards found`);
  return { jobs: [...new Map(jobs.map((j) => [j.id, j])).values()], cache, boards };
}

// node scripts/careers.mjs [--out <file>]: with --out, one shard's part for collect.mjs.
if (isMainThread && process.argv[1]?.replace(/\\/g, '/').endsWith('scripts/careers.mjs')) {
  const at = process.argv.indexOf('--out');
  if (at > 0) {
    const { readJson, writePart } = await import('./parts.mjs');
    const previous = await readJson('docs/data/jobs.json', { jobs: [] });
    await writePart(process.argv[at + 1], await collectCareerPages(previous.jobs, await readJson('data/careers-cache.json', {})));
  } else {
    const { jobs } = await collectCareerPages([], {});
    for (const j of jobs) console.log(`${j.level.padEnd(7)} ${j.category.padEnd(9)} ${j.company} | ${j.title} | ${j.url}`);
  }
}
