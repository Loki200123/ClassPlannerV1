// CCSF prerequisites from the Banner 8 course catalog:
//   GET /bwckctlg.p_disp_course_detail?cat_term_in=<term>&subj_code_in=<subj>&crse_numb_in=<padded number>
// Lists "Prerequisites:" as items joined by and/or, e.g.
//   "Calculus Placement 110B- or Credit Classes level MATH 110A Minimum Grade of C or ... MATH 110A Minimum Grade of P"
import { buildPrereq, type Prereq, type PrereqToken } from '../../model/prereq';
import { normalizeCcsfCode } from './degreeworks';
import { CCSF_TO_CCN } from './schedule';

/** A subject's catalog list (links to every course with Banner's exact, oddly padded number). */
export const ccsfSubjectCatalogUrl = (base: string, term: string, subject: string) =>
  `${base}/bwckctlg.p_display_courses?term_in=${term}&one_subj=${encodeURIComponent(subject)}&sel_crse_strt=&sel_crse_end=&sel_subj=&sel_levl=&sel_schd=&sel_coll=&sel_divs=&sel_dept=&sel_attr=`;

/** Catalog list page -> course code -> detail page path (e.g. "PHYC 4B" -> "/PROD/bwckctlg.p_disp_course_detail?...crse_numb_in=++4B"). */
export function ccsfCatalogLinks(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of html.matchAll(/href="([^"]*p_disp_course_detail\?[^"]*)"/gi)) {
    const href = m[1].replace(/&amp;/g, '&');
    const q = new URLSearchParams(href.split('?')[1]);
    const subj = q.get('subj_code_in');
    const num = q.get('crse_numb_in');
    if (!subj || !num) continue;
    const n = normalizeCcsfCode(num.trim(), subj.trim().replace(/ /g, '_'));
    if (!n) continue;
    const code = CCSF_TO_CCN[n.code] ?? n.code;
    if (!out.has(code)) out.set(code, href.replace(/^\/PROD/, ''));
  }
  return out;
}

const decode = (s: string) =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

function item(raw: string): Prereq | null {
  const concurrent = /concurrent/i.test(raw);
  const s = raw
    .replace(/\(?\s*May be taken concurrently\.?\s*\)?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return null;
  // department overrides / waivers are staff approvals, not something to plan around
  if (/override|waiver|modified pl|approval/i.test(s)) return null;
  const m = s.match(/level\s+([A-Z][A-Z ]*?)\s+([A-Z]?\d+[A-Z]*)\s+Minimum Grade/);
  if (m) {
    const n = normalizeCcsfCode(m[2], m[1].replace(/ /g, '_'));
    if (n) {
      const code = CCSF_TO_CCN[n.code] ?? n.code;
      return { kind: 'course', code, ...(concurrent && { concurrent: true as const }) };
    }
  }
  return { kind: 'other', text: s.replace(/^Credit Classes level\s+/i, '').replace(/[\s-]+$/, '') };
}

/** The course's catalog detail page -> tree (null when it lists no prerequisites). */
export function parseCcsfPrereqs(detailHtml: string): Prereq | null {
  const raw = detailHtml.match(/Prerequisites:\s*<\/SPAN>([\s\S]*?)(?:<br \/>\s*<br \/>|<\/TD>)/i)?.[1];
  if (!raw) return null;
  const text = decode(raw.replace(/\(?\s*May be taken concurrently\.?\s*\)?/gi, ' ~CONCURRENT~ '));
  const tokens: PrereqToken[] = [];
  for (const piece of text.split(/(\(|\)|\band\b|\bor\b)/)) {
    const t = piece.trim();
    if (!t) continue;
    if (t === '(' || t === ')' || t === 'and' || t === 'or') tokens.push(t);
    else {
      const p = item(t.replace('~CONCURRENT~', '(May be taken concurrently)'));
      if (p) tokens.push(p);
    }
  }
  return buildPrereq(tokens);
}
