// CCSF prerequisites from the Banner 8 course catalog:
//   GET /bwckctlg.p_disp_course_detail?cat_term_in=<term>&subj_code_in=<subj>&crse_numb_in=<padded number>
// Lists "Prerequisites:" as items joined by and/or, e.g.
//   "Calculus Placement 110B- or Credit Classes level MATH 110A Minimum Grade of C or ... MATH 110A Minimum Grade of P"
import { buildPrereq, type Prereq, type PrereqToken } from '../../model/prereq';
import { normalizeCcsfCode } from './degreeworks';
import { CCSF_TO_CCN } from './schedule';

/** Banner 8's catalog number is padded to 4 characters ("4B" -> "  4B"). */
export const ccsfCatalogNumber = (number: string) => number.padStart(4, ' ');

export const ccsfCatalogUrl = (base: string, term: string, subject: string, number: string) =>
  `${base}/bwckctlg.p_disp_course_detail?cat_term_in=${term}&subj_code_in=${encodeURIComponent(subject)}&crse_numb_in=${encodeURIComponent(ccsfCatalogNumber(number))}`;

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
  const m = s.match(/level\s+([A-Z][A-Z ]*?)\s+([A-Z]?\d+[A-Z]*)\s+Minimum Grade/);
  if (m) {
    const n = normalizeCcsfCode(m[2], m[1].replace(/ /g, '_'));
    if (n) {
      const code = CCSF_TO_CCN[n.code] ?? n.code;
      return { kind: 'course', code, ...(concurrent && { concurrent: true as const }) };
    }
  }
  return { kind: 'other', text: s.replace(/^Credit Classes level\s+/i, '').replace(/\s+-$/, '').replace(/-$/, '') };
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
