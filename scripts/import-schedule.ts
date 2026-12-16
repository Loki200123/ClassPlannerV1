// Downloads upcoming class schedules and writes one JSON file per college + term.
//   npx tsx scripts/import-schedule.ts <out-dir> [deanza] [ccsf]
// Runs on GitHub Actions (see .github/workflows/import-schedule.yml). <out-dir> starts as a copy of the
// current schedule-data branch, so a college whose import fails keeps its previous data. Exits with an
// error if any college failed or came back empty, so GitHub emails the repo owner.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FHDA_BANNER,
  normalizeBannerSection,
  parseTermDescription,
  type BannerSection,
  type BannerTerm,
} from '../src/adapters/fhda/banner';
import { CCSF_BANNER, parseCcsfSeats, parseCcsfSections, parseCcsfTermOption } from '../src/adapters/ccsf/schedule';
import type { Section } from '../src/model/types';
import type { ScheduleFile, ScheduleIndex, ScheduleTerm } from '../src/schedule/types';

const USER_AGENT = 'ClassPlannerV1 (student project; github.com/Loki200123/ClassPlannerV1)';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Tiny cookie-keeping client (Banner remembers the chosen term in the session). */
class Client {
  private cookies = new Map<string, string>();
  constructor(private base: string) {}

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('User-Agent', USER_AGENT);
    if (this.cookies.size) headers.set('Cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(this.base + path, { ...init, headers, redirect: 'follow', signal: AbortSignal.timeout(300_000) });
        for (const c of res.headers.getSetCookie()) {
          const [pair] = c.split(';');
          const i = pair.indexOf('=');
          this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
        }
        if (res.ok || attempt >= 3) return res;
      } catch (e) {
        if (attempt >= 3) throw e;
      }
      await sleep(3000 * attempt); // back off on errors
    }
  }

  async text(path: string, init?: RequestInit): Promise<string> {
    const res = await this.request(path, init);
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
    return res.text();
  }
}

const form = (fields: [string, string][]): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
  body: new URLSearchParams(fields).toString(),
});

interface Imported {
  term: ScheduleTerm;
  sections: Section[];
}

// ---------- De Anza (Banner 9 JSON) ----------

async function importDeAnza(): Promise<Imported[]> {
  const PAGE_SIZE = 500;
  const listing = new Client(FHDA_BANNER);
  const terms = JSON.parse(await listing.text('/classSearch/getTerms?searchTerm=&offset=1&max=30')) as BannerTerm[];
  const picked = terms
    .map((t) => ({ raw: t, info: parseTermDescription(t) }))
    .filter((t) => t.info?.college === 'deanza')
    .slice(0, 2); // newest two (e.g. Winter + Spring)
  if (picked.length === 0) throw new Error('No De Anza terms found.');

  const out: Imported[] = [];
  for (const { raw, info } of picked) {
    const termId = `deanza-${info!.year}-${info!.season}`;
    const now = new Date().toISOString();
    const client = new Client(FHDA_BANNER);
    const session = `cp${Date.now()}`;
    await client.text(
      '/term/search?mode=search',
      form([['term', raw.code], ['studyPath', ''], ['studyPathText', ''], ['startDatepicker', ''], ['endDatepicker', ''], ['uniqueSessionId', session]]),
    );
    await sleep(1500);
    const rows: BannerSection[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const q = new URLSearchParams({
        txt_term: raw.code,
        pageOffset: String(offset),
        pageMaxSize: String(PAGE_SIZE),
        sortColumn: 'subjectDescription',
        sortDirection: 'asc',
        uniqueSessionId: session,
      });
      const page = JSON.parse(await client.text(`/searchResults/searchResults?${q}`)) as {
        totalCount: number;
        data: BannerSection[] | null;
      };
      rows.push(...(page.data ?? []));
      console.log(`  De Anza ${info!.label}: ${rows.length}/${page.totalCount}`);
      if ((page.data ?? []).length < PAGE_SIZE || rows.length >= page.totalCount) break;
      await sleep(1500);
    }
    const seen = new Set<string>();
    const sections: Section[] = [];
    for (const s of rows) {
      if (seen.has(s.courseReferenceNumber)) continue;
      seen.add(s.courseReferenceNumber);
      const n = normalizeBannerSection(s, termId, now);
      if (n) sections.push(n);
    }
    const { college: _c, ...term } = info!;
    out.push({ term, sections });
    await sleep(2000);
  }
  return out;
}

// ---------- CCSF (Banner 8 HTML) ----------

const SEASON_START_MONTH = { spring: 1, summer: 6, fall: 8, winter: 1 } as const;

async function importCcsf(): Promise<Imported[]> {
  const client = new Client(CCSF_BANNER);
  const termsHtml = await client.text('/bwckschd.p_disp_dyn_sched');
  const all = [...termsHtml.matchAll(/<OPTION VALUE="(\d+)"[^>]*>([^<]+)/gi)]
    .map((m): ScheduleTerm | null => parseCcsfTermOption(m[1], m[2]))
    .filter((t): t is ScheduleTerm => t !== null);
  // credit terms that haven't started yet; if none, the newest one
  const today = new Date();
  const upcoming = all.filter((t) => new Date(t.year, SEASON_START_MONTH[t.season] - 1, 1) > today);
  const picked = (upcoming.length ? upcoming : all.slice(0, 1)).slice(0, 2);
  if (picked.length === 0) throw new Error('No CCSF credit terms found.');

  const out: Imported[] = [];
  for (const term of picked) {
    const termId = `ccsf-${term.year}-${term.season}`;
    const now = new Date().toISOString();
    const formHtml = await client.text('/bwckgens.p_proc_term_date', form([['p_calling_proc', 'bwckschd.p_disp_dyn_sched'], ['p_term', term.code]]));
    const subjSelect = formHtml.match(/name="sel_subj"[^>]*multiple[\s\S]*?<\/select>/i)?.[0] ?? formHtml.match(/<SELECT[^>]*name="sel_subj"[\s\S]*?<\/select>/i)?.[0] ?? '';
    const subjects = [...subjSelect.matchAll(/VALUE="([^"]+)"/gi)].map((m) => m[1]).filter((v) => v !== 'dummy');
    if (subjects.length === 0) throw new Error(`CCSF ${term.label}: no subjects in the search form.`);
    await sleep(2000);

    const fields: [string, string][] = [
      ['term_in', term.code],
      ...['sel_subj', 'sel_day', 'sel_schd', 'sel_insm', 'sel_camp', 'sel_levl', 'sel_sess', 'sel_instr', 'sel_ptrm', 'sel_attr'].map(
        (k) => [k, 'dummy'] as [string, string],
      ),
      ...subjects.map((s) => ['sel_subj', s] as [string, string]),
      ['sel_crse', ''], ['sel_title', ''], ['sel_schd', '%'], ['sel_insm', '%'], ['sel_from_cred', ''], ['sel_to_cred', ''],
      ['sel_camp', '%'], ['sel_levl', '%'], ['sel_ptrm', '%'], ['sel_instr', '%'], ['sel_attr', '%'],
      ['begin_hh', '0'], ['begin_mi', '0'], ['begin_ap', 'a'], ['end_hh', '0'], ['end_mi', '0'], ['end_ap', 'a'],
    ];
    const listHtml = await client.text('/bwckschd.p_get_crse_unsec', form(fields));
    const sections = parseCcsfSections(listHtml, termId, now);
    console.log(`  CCSF ${term.label}: ${sections.length} sections; fetching seats one at a time…`);

    // seats are only on each section's detail page: one request at a time, with a pause
    let missed = 0;
    for (let i = 0; i < sections.length; i++) {
      try {
        const d = await client.text(`/bwckschd.p_disp_detail_sched?term_in=${term.code}&crn_in=${sections[i].crn}`);
        const seats = parseCcsfSeats(d);
        if (seats) sections[i].seats = seats;
        else missed++;
      } catch {
        missed++;
      }
      if (i % 200 === 199) console.log(`    seats ${i + 1}/${sections.length}`);
      await sleep(400);
    }
    if (missed > sections.length / 4) throw new Error(`CCSF ${term.label}: seats missing for ${missed} sections.`);
    out.push({ term, sections });
    await sleep(2000);
  }
  return out;
}

// ---------- main ----------

const IMPORTERS: Record<string, () => Promise<Imported[]>> = { deanza: importDeAnza, ccsf: importCcsf };

async function main() {
  const outDir = process.argv[2] ?? 'schedule-out';
  const only = process.argv.slice(3);
  const colleges = only.length ? only : Object.keys(IMPORTERS);
  const indexPath = join(outDir, 'index.json');
  const index: ScheduleIndex = existsSync(indexPath)
    ? JSON.parse(readFileSync(indexPath, 'utf8'))
    : { version: 1, updatedAt: '', terms: [] };

  const failed: string[] = [];
  for (const collegeId of colleges) {
    console.log(`Importing ${collegeId}`);
    try {
      const results = await IMPORTERS[collegeId]();
      if (results.some((r) => r.sections.length === 0)) throw new Error(`${collegeId}: a term came back empty — the site may have changed.`);
      const fetchedAt = new Date().toISOString();
      index.terms = index.terms.filter((t) => t.collegeId !== collegeId); // replace this college's terms
      for (const { term, sections } of results) {
        const file: ScheduleFile = { version: 1, collegeId, term, fetchedAt, sections };
        const rel = `${collegeId}/${term.code}.json`;
        mkdirSync(join(outDir, collegeId), { recursive: true });
        writeFileSync(join(outDir, rel), JSON.stringify(file));
        index.terms.push({ ...term, collegeId, file: rel, sections: sections.length, fetchedAt });
        console.log(`  wrote ${rel}: ${sections.length} sections`);
      }
    } catch (e) {
      console.error(`  ${collegeId} FAILED (keeping its previous data):`, e);
      failed.push(collegeId);
    }
  }
  index.updatedAt = new Date().toISOString();
  writeFileSync(indexPath, JSON.stringify(index, null, 2));
  if (failed.length) {
    console.error(`Failed: ${failed.join(', ')}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
