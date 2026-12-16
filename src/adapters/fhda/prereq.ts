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

/** Course codes the description says "may be taken concurrently". */
export function fhdaConcurrentCodes(descriptionHtml: string): Set<string> {
  const text = decode(descriptionHtml);
  const clause = text.match(/Prerequisites?:(.*?)(?:\*\*\*|Co-?requisites?:|Advisory:|$)/i)?.[1] ?? '';
  const out = new Set<string>();
  for (const part of clause.split(';')) {
    if (!/concurrent/i.test(part)) continue;
    for (const m of part.matchAll(/\b([A-Z]{2,5})\s+(D?\d{1,3}[A-Z]{0,3})\b/g)) {
      const c = normalizeFhdaCode(m[2], m[1]);
      if (c) out.add(c.code);
    }
  }
  return out;
}

/** The prerequisite table -> tree (null when the class has none). */
export function parseFhdaPrereqs(tableHtml: string, concurrent: ReadonlySet<string> = new Set()): Prereq | null {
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
      if (c) tokens.push({ kind: 'course', code: c.code, ...(concurrent.has(c.code) && { concurrent: true as const }) });
      else if (subject || number) tokens.push({ kind: 'other', text: `${subject} ${number}`.trim() });
    }
    for (const _ of close.match(/\)/g) ?? []) tokens.push(')');
  }
  return buildPrereq(tokens);
}
