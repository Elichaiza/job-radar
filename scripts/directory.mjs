// A long list of Israeli companies (data/directory.json: { name, slug, label },
// slug being the company's LinkedIn name) that no other list here knows. Each
// is looked for once: on its own website when one goes by its name, and on
// the job boards by its name. A company is added to data/companies.json only
// if a board with postings in Israel is found; from then on the collector
// reads it like any other. A company without a board is looked for by its own
// website instead: when a site goes by its name, says it is in Israel and links
// to a careers page, it joins data/career-pages.json, and the collector reads
// its openings from that page. Companies with nothing found are tried again
// after RETRY_DAYS. This runs in its own workflow (directory.yml), not with every collection.
//
//   SHARD=i/n node scripts/directory.mjs --out parts/directory-i.json
//   node scripts/directory.mjs --merge parts

import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findCompany, pool } from '../docs/lib/sources.js';
import { discover } from './discover.mjs';
import { careerPagesText, readJson, writePart } from './parts.mjs';
import { normName } from './sites.mjs';
import { careersLink, fetchPage } from './careers.mjs';
import { htmlToText } from '../docs/lib/classify.js';

const SITES_CACHE = 'data/directory-sites-cache.json';
const PARKED = /domain (name )?(is )?for sale|buy this domain|this domain (is|may be) (for sale|parked|available)|parked free|sedo\.com|hugedomains|afternic|dan\.com|godaddy\.com\/domainsearch|domain has expired/i;
const IN_ISRAEL = /\bisrael\b|tel[- ]aviv|herzliya|haifa|jerusalem|petah[- ]tikva|ra.?anana|netanya|rehovot|yokne.?am|be.?er[- ]sheva|kfar[- ]saba|hod hasharon|ramat[- ]gan|[א-ת]{3}/i;
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

// The company's own website, guessed from its name: { name, url, home, abroad? }
// as data/career-pages.json keeps it, or null. A guessed address may belong to
// someone else, so the site has to go by that name, link to a careers page and
// (outside .il) say it is in Israel; and a site outside .il is marked "abroad",
// so only its openings that mention Israel count.
export async function findSite(name, linkedinSlug = '') {
  const bases = new Set([name.toLowerCase().replace(/\(.*?\)/g, '').split('|')[0], linkedinSlug.toLowerCase()]
    .map((s) => s.replace(/[^a-z0-9]/g, '')).filter((s) => s.length >= 3 && s.length <= 30));
  for (const base of bases) {
    for (const tld of ['co.il', 'com', 'io', 'ai']) {
      const page = await fetchPage(`https://www.${base}.${tld}/`);
      // Sent on to another address: not this company's site.
      if (!page || !hostOf(page.url).includes(base) || page.html.length < 3000 || PARKED.test(page.html.slice(0, 200000))) continue;
      const careers = careersLink(page.html, page.url);
      if (!careers) continue;
      const il = /\.il$/.test(hostOf(page.url));
      if (!il) {
        let text = htmlToText(page.html);
        if (!IN_ISRAEL.test(text)) text = htmlToText((await fetchPage(careers))?.html || '');
        if (!IN_ISRAEL.test(text)) continue;
      }
      return { name, url: page.url, home: true, ...(il ? {} : { abroad: true }) };
    }
  }
  return null;
}

const RETRY_DAYS = 60;
const MINUTES = 45;
const [SHARD, SHARDS] = (process.env.SHARD || '0/1').split('/').map(Number);
// Industries most likely to hire developers go first.
const FIRST = /cyber|software|internet|data|it|security|fintech|crypto|gaming|hardware|telecom|defense|hr/i;

async function search(out) {
  const directory = await readJson('data/directory.json', []);
  const known = new Set([
    ...await readJson('data/companies.json', []),
    ...await readJson('data/career-pages.json', []),
  ].map((c) => normName(c.name)));
  const checked = await readJson('data/directory-cache.json', {});
  const sitesChecked = await readJson(SITES_CACHE, {});
  const cutoff = Date.now() - RETRY_DAYS * 86400000;
  const due = (cache, c) => !cache[normName(c.name)] || new Date(cache[normName(c.name)]) < cutoff;
  const todo = directory
    .filter((c) => normName(c.name).length >= 2 && !known.has(normName(c.name)))
    .filter((c) => due(checked, c) || due(sitesChecked, c))
    .sort((a, b) => FIRST.test(b.label) - FIRST.test(a.label))
    .filter((_, i) => i % SHARDS === SHARD);

  const deadline = Date.now() + MINUTES * 60000;
  const now = new Date().toISOString();
  const companies = [];
  const cache = {};
  const sites = [];
  const sitesCache = {};
  let tried = 0;
  await pool(todo, 12, async (company) => {
    const { name, slug } = company;
    if (Date.now() > deadline || !/[a-z]/i.test(name)) return;
    tried++;
    if (due(checked, company)) {
      let hit = await discover(name, undefined, 4).catch(() => null);
      // The LinkedIn name is often the board's name too.
      const linkedin = slug.toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (!hit && linkedin.length >= 3) hit = await findCompany(linkedin, undefined, 2).catch(() => null);
      cache[normName(name)] = now;
      if (hit) {
        const { ats, slug: board, token } = hit.company;
        companies.push(token ? { name, ats, slug: board, token } : { name, ats, slug: board });
        console.log(`+ ${name}: ${ats}/${board}, ${hit.israel} in Israel, ${hit.jobs.length} relevant`);
        return;
      }
    }
    // No board: the company's own careers page, if its site can be found.
    if (!due(sitesChecked, company)) return;
    const site = await findSite(name, slug).catch(() => null);
    sitesCache[normName(name)] = now;
    if (!site) return;
    sites.push(site);
    console.log(`+ ${name}: site ${site.url}`);
  });
  console.log(`directory ${SHARD + 1}/${SHARDS}: ${todo.length} to check, ${tried} checked, ${companies.length} boards and ${sites.length} sites found`);
  await writePart(out, { companies, cache, sites, sitesCache });
}

async function merge(dir) {
  const companies = await readJson('data/companies.json', []);
  const cache = await readJson('data/directory-cache.json', {});
  const boards = new Set(companies.map((c) => `${c.ats}/${c.slug}`));
  const names = new Set(companies.map((c) => normName(c.name)));
  const careerPages = await readJson('data/career-pages.json', []);
  const sitesCache = await readJson(SITES_CACHE, {});
  const hosts = new Set(careerPages.map((c) => hostOf(c.url)));
  const pageNames = new Set(careerPages.map((c) => normName(c.name)));
  let added = 0;
  let sitesAdded = 0;
  for (const f of (await readdir(dir)).filter((f) => /^directory-\d+\.json$/.test(f))) {
    const part = JSON.parse(await readFile(path.join(dir, f), 'utf8'));
    Object.assign(cache, part.cache);
    Object.assign(sitesCache, part.sitesCache);
    for (const site of part.sites || []) {
      if (hosts.has(hostOf(site.url)) || pageNames.has(normName(site.name)) || names.has(normName(site.name))) continue;
      hosts.add(hostOf(site.url));
      pageNames.add(normName(site.name));
      careerPages.push(site);
      sitesAdded++;
    }
    for (const c of part.companies) {
      if (boards.has(`${c.ats}/${c.slug}`) || names.has(normName(c.name))) continue;
      boards.add(`${c.ats}/${c.slug}`);
      names.add(normName(c.name));
      companies.push(c);
      added++;
    }
  }
  companies.sort((a, b) => a.name.localeCompare(b.name));
  const file = (p) => new URL(`../${p}`, import.meta.url);
  await writeFile(file('data/companies.json'), JSON.stringify(companies, null, 1) + '\n');
  await writeFile(file('data/directory-cache.json'), JSON.stringify(cache, null, 1) + '\n');
  await writeFile(file('data/career-pages.json'), careerPagesText(careerPages));
  await writeFile(file(SITES_CACHE), JSON.stringify(sitesCache, null, 1) + '\n');
  console.log(`directory: ${added} job boards added, ${companies.length} in all; ${sitesAdded} company sites added, ${careerPages.length} in all`);
}

const arg = (flag) => { const i = process.argv.indexOf(flag); return i === -1 ? null : process.argv[i + 1]; };
if (arg('--merge')) await merge(arg('--merge'));
else await search(arg('--out') || 'parts/directory-0.json');
