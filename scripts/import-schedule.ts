// Downloads upcoming class schedules and writes one JSON file per college + term.
//   npx tsx scripts/import-schedule.ts <out-dir> [deanza] [ccsf]
// Runs on GitHub Actions (see .github/workflows/import-schedule.yml). <out-dir> starts as a copy of the
// current schedule-data branch, so a college whose import fails keeps its previous data. Exits with an
// error if any college failed or came back empty, so GitHub emails the repo owner.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FHDA_BANNER,
  normalizeBannerSection,
  parseTermDescription,
  type BannerSection,
  type BannerTerm,
} from '../src/adapters/fhda/banner';
import { CCSF_BANNER, ccsfCourseKeys, parseCcsfSeats, parseCcsfSections, parseCcsfTermOption } from '../src/adapters/ccsf/schedule';
import { ccsfCatalogLinks, ccsfSubjectCatalogUrl, parseCcsfPrereqs } from '../src/adapters/ccsf/prereq';
import { fhdaConcurrentCodes, parseFhdaPrereqs } from '../src/adapters/fhda/prereq';
import type { Prereq } from '../src/model/prereq';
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

type PrereqMap = Record<string, Prereq | null>;
/** Downloads prerequisites for the given course codes (skipping ones in `known`). */
type PrereqFetcher = (results: Imported[], todo: string[]) => Promise<PrereqMap>;

let ccsfKeys = new Map<string, { subject: string; number: string; term: string }>();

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
    for (const [code, k] of ccsfCourseKeys(listHtml)) if (!ccsfKeys.has(code)) ccsfKeys.set(code, { ...k, term: term.code });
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

// ---------- prerequisites ----------

async function deAnzaPrereqs(results: Imported[], todo: string[]): Promise<PrereqMap> {
  const out: PrereqMap = {};
  // one section per course, from the nearest term that has it
  const byTerm = new Map<string, Map<string, string>>();
  const want = new Set(todo);
  for (const { term, sections } of [...results].sort((a, b) => a.term.code.localeCompare(b.term.code))) {
    for (const s of sections) {
      if (!want.has(s.courseCode)) continue;
      want.delete(s.courseCode);
      if (!byTerm.has(term.code)) byTerm.set(term.code, new Map());
      byTerm.get(term.code)!.set(s.courseCode, s.crn);
    }
  }
  for (const [termCode, courses] of byTerm) {
    const client = new Client(FHDA_BANNER);
    await client.text('/term/search?mode=search', form([['term', termCode], ['studyPath', ''], ['studyPathText', ''], ['startDatepicker', ''], ['endDatepicker', '']]));
    let n = 0;
    for (const [code, crn] of courses) {
      try {
        const body = form([['term', termCode], ['courseReferenceNumber', crn]]);
        const table = await client.text('/searchResults/getSectionPrerequisites', body);
        let concurrent = new Set<string>();
        if (/<tbody>/i.test(table)) {
          await sleep(300);
          concurrent = fhdaConcurrentCodes(await client.text('/searchResults/getCourseDescription', form([['term', termCode], ['courseReferenceNumber', crn]])));
        }
        out[code] = parseFhdaPrereqs(table, concurrent);
      } catch (e) {
        console.warn(`    prerequisites for ${code} failed:`, (e as Error).message);
      }
      if (++n % 200 === 0) console.log(`    prerequisites ${n}/${courses.size}`);
      await sleep(300);
    }
  }
  return out;
}

async function ccsfPrereqs(_results: Imported[], todo: string[]): Promise<PrereqMap> {
  const out: PrereqMap = {};
  const client = new Client(CCSF_BANNER);
  // exact catalog links, one list per subject
  const bySubject = new Map<string, { term: string; codes: string[] }>();
  for (const code of todo) {
    const k = ccsfKeys.get(code);
    if (!k) continue;
    if (!bySubject.has(k.subject)) bySubject.set(k.subject, { term: k.term, codes: [] });
    bySubject.get(k.subject)!.codes.push(code);
  }
  let n = 0;
  for (const [subject, { term, codes }] of bySubject) {
    let links = new Map<string, string>();
    try {
      links = ccsfCatalogLinks(await client.text(ccsfSubjectCatalogUrl('', term, subject)));
    } catch (e) {
      console.warn(`    catalog list for ${subject} failed:`, (e as Error).message);
    }
    await sleep(400);
    for (const code of codes) {
      const path = links.get(code);
      if (!path) continue;
      try {
        const page = await client.text(path);
        if (/Detailed Course Information/i.test(page) && !/No course to display/i.test(page)) out[code] = parseCcsfPrereqs(page);
      } catch (e) {
        console.warn(`    prerequisites for ${code} failed:`, (e as Error).message);
      }
      if (++n % 200 === 0) console.log(`    prerequisites ${n}/${todo.length}`);
      await sleep(400);
    }
  }
  console.log(`    CCSF prerequisites found for ${Object.keys(out).length}/${todo.length} courses`);
  return out;
}

const PREREQ_VERSION = 2;
const PREREQ_MAX_AGE_MS = 7 * 24 * 3600 * 1000; // prerequisites change rarely: re-download weekly

/** Prerequisites saved by an earlier run (if fresh enough), so only new courses are looked up. */
function savedPrereqs(outDir: string, collegeId: string): { map: PrereqMap; fetchedAt: string } | null {
  const dir = join(outDir, collegeId);
  if (!existsSync(dir)) return null;
  let best: { map: PrereqMap; fetchedAt: string } | null = null;
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    try {
      const file = JSON.parse(readFileSync(join(dir, f), 'utf8')) as ScheduleFile;
      if (file.prereqs && file.prereqsFetchedAt && file.prereqsVersion === PREREQ_VERSION && (!best || file.prereqsFetchedAt > best.fetchedAt))
        best = { map: file.prereqs, fetchedAt: file.prereqsFetchedAt };
    } catch {
      /* ignore a broken old file */
    }
  }
  return best && Date.now() - Date.parse(best.fetchedAt) < PREREQ_MAX_AGE_MS ? best : null;
}

// ---------- main ----------

const IMPORTERS: Record<string, () => Promise<Imported[]>> = { deanza: importDeAnza, ccsf: importCcsf };
const PREREQS: Record<string, PrereqFetcher> = { deanza: deAnzaPrereqs, ccsf: ccsfPrereqs };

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

      // prerequisites: keep last week's, look up only courses we haven't seen
      const saved = savedPrereqs(outDir, collegeId);
      const allCodes = [...new Set(results.flatMap((r) => r.sections.map((s) => s.courseCode)))];
      const todo = allCodes.filter((c) => !saved || !(c in saved.map));
      console.log(`  prerequisites: ${allCodes.length - todo.length} saved, looking up ${todo.length}`);
      let prereqs: PrereqMap = {};
      try {
        prereqs = { ...(saved?.map ?? {}), ...(await PREREQS[collegeId](results, todo)) };
      } catch (e) {
        console.error('  prerequisites failed (class times still saved):', e);
        prereqs = saved?.map ?? {};
      }
      const prereqsFetchedAt = saved && todo.length < allCodes.length ? saved.fetchedAt : fetchedAt;

      index.terms = index.terms.filter((t) => t.collegeId !== collegeId); // replace this college's terms
      for (const { term, sections } of results) {
        const codes = new Set(sections.map((s) => s.courseCode));
        const termPrereqs = Object.fromEntries(Object.entries(prereqs).filter(([c]) => codes.has(c)));
        const file: ScheduleFile = { version: 1, collegeId, term, fetchedAt, sections, prereqs: termPrereqs, prereqsFetchedAt, prereqsVersion: PREREQ_VERSION };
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
