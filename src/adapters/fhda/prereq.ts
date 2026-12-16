// De Anza prerequisites from Banner 9's class search:
//   POST /searchResults/getSectionPrerequisites  (term, courseReferenceNumber) -> table of and/or rows
//   POST /searchResults/getCourseDescription     (same)                      -> text; says which may be taken concurrently
import { buildPrereq, type Prereq, type PrereqToken } from '../../model/prereq';
import { normalizeFhdaCode } from '../../model/normalize-fhda';

const decode = (s: string) =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

export interface FhdaDescriptionHints {
  /** may be taken in the same term */
  concurrent: Set<string>;
  /** course -> another way to meet it the table leaves out ("Physics placement exam") */
  alternatives: Map<string, string>;
}

const ALT_RE = /placement|exam\b|test\b|consent|permission|assessment/i; // not "or equivalent": that's a course on the audit

/** Reads the "Prerequisite:" part of the course description for what the table can't say. */
export function fhdaDescriptionHints(descriptionHtml: string): FhdaDescriptionHints {
  const text = decode(descriptionHtml);
  const clause = text.match(/Prerequisites?:(.*?)(?:\*\*\*|Co-?requisites?:|Advisory:|$)/i)?.[1] ?? '';
  const concurrent = new Set<string>();
  const alternatives = new Map<string, string>();
  for (const part of clause.split(';')) {
    const codes: string[] = [];
    for (const m of part.matchAll(/\b([A-Z]{2,5})\s+(D?\d{1,3}[A-Z]{0,3})\b/g)) {
      const c = normalizeFhdaCode(m[2], m[1]);
      if (c) codes.push(c.code);
    }
    if (/concurrent/i.test(part)) codes.forEach((c) => concurrent.add(c));
    // "PHYS D050 or passing the Physics placement exam" -> PHYS 50 or that exam
    const alt = part
      .split(/,?\s+or\s+/i)
      .find((piece) => ALT_RE.test(piece) && !/\b[A-Z]{2,5}\s+D?\d/.test(piece));
    if (alt) {
      const words = alt.replace(/\(.*?\)/g, '').replace(/^(?:and|by|a|the)\s+/i, '').replace(/[.\s]+$/, '').trim();
      const label = words.charAt(0).toUpperCase() + words.slice(1);
      if (label) codes.forEach((c) => alternatives.set(c, label));
    }
  }
  return { concurrent, alternatives };
}

/** @deprecated use fhdaDescriptionHints */
export const fhdaConcurrentCodes = (html: string) => fhdaDescriptionHints(html).concurrent;

/** The prerequisite table -> tree (null when the class has none). */
export function parseFhdaPrereqs(
  tableHtml: string,
  hints: ReadonlySet<string> | FhdaDescriptionHints = new Set(),
): Prereq | null {
  const { concurrent, alternatives } =
    hints instanceof Set ? { concurrent: hints, alternatives: new Map<string, string>() } : (hints as FhdaDescriptionHints);
  const body = tableHtml.match(/<tbody>([\s\S]*?)<\/tbody>/i)?.[1];
  if (!body) return null;
  const tokens: PrereqToken[] = [];
  for (const row of body.split(/<\/tr>/i)) {
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => decode(c[1]));
    if (cells.length < 8) continue;
    const [andOr, open, test, score, subject, number, , , close = ''] = cells;
    if (/^and$/i.test(andOr)) tokens.push('and');
    else if (/^or$/i.test(andOr)) tokens.push('or');
    for (const _ of open.match(/\(/g) ?? []) tokens.push('(');
    if (test) {
      tokens.push({ kind: 'other', text: score ? `${test} (score ${score})` : test });
    } else {
      const subj = subject.match(/\(([^)]+)\)\s*$/)?.[1] ?? subject;
      const c = normalizeFhdaCode(number, subj);
      if (c) {
        const course: Prereq = { kind: 'course', code: c.code, ...(concurrent.has(c.code) && { concurrent: true as const }) };
        const alt = alternatives.get(c.code);
        tokens.push(alt ? { kind: 'any', items: [course, { kind: 'other', text: alt }] } : course);
      }
      else if (subject || number) tokens.push({ kind: 'other', text: `${subject} ${number}`.trim() });
    }
    for (const _ of close.match(/\)/g) ?? []) tokens.push(')');
  }
  return buildPrereq(tokens);
}
