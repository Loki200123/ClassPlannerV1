import type { CourseCode } from './types';

/**
 * A class's prerequisites as the college lists them.
 *  - course: must be passed first (or, if `concurrent`, may be taken the same term)
 *  - other: a placement / test score / approval we can't check (we never block on these)
 */
export type Prereq =
  | { kind: 'course'; code: CourseCode; concurrent?: true }
  | { kind: 'other'; text: string }
  | { kind: 'all'; items: Prereq[] }
  | { kind: 'any'; items: Prereq[] };

export type PrereqToken = Prereq | 'and' | 'or' | '(' | ')';

const key = (p: Prereq): string => JSON.stringify(p);

function group(kind: 'all' | 'any', items: Prereq[]): Prereq | null {
  const flat: Prereq[] = [];
  const seen = new Set<string>();
  for (const i of items) {
    for (const x of i.kind === kind ? i.items : [i]) {
      if (!seen.has(key(x))) {
        seen.add(key(x));
        flat.push(x);
      }
    }
  }
  if (flat.length === 0) return null;
  return flat.length === 1 ? flat[0] : { kind, items: flat };
}

/**
 * Items joined by "and"/"or" with parentheses, as Banner lists them -> a tree.
 * "and" binds tighter than "or" (Banner's rule). A missing joiner counts as "and"; stray parentheses are ignored.
 */
export function buildPrereq(tokens: PrereqToken[]): Prereq | null {
  let i = 0;
  const atom = (): Prereq | null => {
    const t = tokens[i];
    if (t === '(') {
      i++;
      const inner = parseOr();
      if (tokens[i] === ')') i++;
      return inner;
    }
    if (t === undefined || t === ')' || t === 'and' || t === 'or') return null;
    i++;
    return t;
  };
  const parseAnd = (): Prereq | null => {
    const items: Prereq[] = [];
    for (;;) {
      const a = atom();
      if (a) items.push(a);
      if (tokens[i] === 'and') {
        i++;
        continue;
      }
      // two items in a row with no joiner
      if (tokens[i] !== undefined && tokens[i] !== 'or' && tokens[i] !== ')') continue;
      break;
    }
    return group('all', items);
  };
  const parseOr = (): Prereq | null => {
    const items: Prereq[] = [];
    for (;;) {
      const a = parseAnd();
      if (a) items.push(a);
      if (tokens[i] === 'or') {
        i++;
        continue;
      }
      break;
    }
    return group('any', items);
  };
  const out: Prereq[] = [];
  while (i < tokens.length) {
    const p = parseOr();
    if (p) out.push(p);
    if (i < tokens.length) i++; // skip an unmatched ")"
  }
  return group('all', out);
}

/** Every course code mentioned (only the ones that must come first, with `firstOnly`). */
export function prereqCourses(p: Prereq, firstOnly = false): CourseCode[] {
  if (p.kind === 'course') return firstOnly && p.concurrent ? [] : [p.code];
  if (p.kind === 'other') return [];
  return p.items.flatMap((i) => prereqCourses(i, firstOnly));
}

export type Verdict = 'yes' | 'no' | 'maybe';

/** "or equivalent" = the same class taken elsewhere, which DegreeWorks already shows as a course. */
const isEquivalent = (p: Prereq) => p.kind === 'other' && /^equivalent/i.test(p.text);

/** Banner's internal test codes ("RRRR code for Math (score 25)") -> plain words. */
export function otherLabel(text: string): string {
  return /code for|control for|BSTEM|CH\d+\/|^Completed /i.test(text) ? 'a placement result' : text;
}

/**
 * yes = met; no = a course is missing; maybe = met only through a placement/test we can't see.
 * `done` = passed or in progress now (colleges let you register while the prerequisite is in progress).
 * `sameTerm` = classes planned for the same term (count only for "may be taken concurrently").
 */
export function checkPrereq(p: Prereq, done: ReadonlySet<CourseCode>, sameTerm: ReadonlySet<CourseCode> = new Set()): Verdict {
  switch (p.kind) {
    case 'course':
      return done.has(p.code) || (p.concurrent && sameTerm.has(p.code)) ? 'yes' : 'no';
    case 'other':
      return isEquivalent(p) ? 'no' : 'maybe';
    case 'all': {
      const v = p.items.map((x) => checkPrereq(x, done, sameTerm));
      return v.includes('no') ? 'no' : v.includes('maybe') ? 'maybe' : 'yes';
    }
    case 'any': {
      const v = p.items.map((x) => checkPrereq(x, done, sameTerm));
      return v.includes('yes') ? 'yes' : v.includes('maybe') ? 'maybe' : 'no';
    }
  }
}

/** What's still missing, in words: "PHYS 4A", "MATH 1C or MATH 1CH", "MATH 110A or Calculus Placement 110B". */
export function describeMissing(p: Prereq, done: ReadonlySet<CourseCode>, sameTerm: ReadonlySet<CourseCode> = new Set()): string {
  const words = (x: Prereq, nested: boolean): string => {
    if (x.kind === 'course') return x.concurrent ? `${x.code} (before or in the same term)` : x.code;
    if (x.kind === 'other') return otherLabel(x.text);
    const parts = [
      ...new Set(
        x.kind === 'all'
          ? x.items.filter((i) => checkPrereq(i, done, sameTerm) !== 'yes').map((i) => words(i, true))
          : x.items.filter((i) => !isEquivalent(i)).map((i) => words(i, true)),
      ),
    ];
    const s = parts.join(x.kind === 'all' ? ' and ' : ' or ');
    return nested && parts.length > 1 ? `(${s})` : s;
  };
  return words(p, false);
}

export interface PrereqStatus {
  verdict: Verdict;
  /** what's missing, when verdict isn't yes */
  needs?: string;
  /** missing courses that are in the same plan (take those first) */
  waitingOn: CourseCode[];
}

/**
 * Checks a term's planned classes. A class blocked by another planned class (PHYS 4B with PHYS 4A)
 * is moved out of the term, and the rest are checked again, so concurrent rules only count classes that stay.
 */
export function checkTermPlan(
  planned: CourseCode[],
  prereqs: Readonly<Record<CourseCode, Prereq>>,
  done: ReadonlySet<CourseCode>,
): Map<CourseCode, PrereqStatus> {
  // courses in this plan that must come before `code` and aren't done yet
  const before = (code: CourseCode) =>
    prereqs[code] ? prereqCourses(prereqs[code], true).filter((c) => planned.includes(c) && c !== code && !done.has(c)) : [];
  // "MATH 110A or placement" with MATH 110A in the same plan: the student is taking 110A, so 110B waits
  const verdictFor = (code: CourseCode, staying: ReadonlySet<CourseCode>): Verdict => {
    const p = prereqs[code];
    if (!p) return 'yes';
    const v = checkPrereq(p, done, staying);
    return v === 'maybe' && before(code).length > 0 ? 'no' : v;
  };
  const staying = new Set(planned);
  for (let changed = true; changed; ) {
    changed = false;
    for (const code of [...staying]) {
      if (verdictFor(code, staying) === 'no') {
        staying.delete(code);
        changed = true;
      }
    }
  }
  const out = new Map<CourseCode, PrereqStatus>();
  for (const code of planned) {
    const p = prereqs[code];
    if (!p) {
      out.set(code, { verdict: 'yes', waitingOn: [] });
      continue;
    }
    const verdict = verdictFor(code, staying);
    out.set(code, {
      verdict,
      ...(verdict !== 'yes' && { needs: describeMissing(p, done, staying) }),
      waitingOn: verdict === 'no' ? before(code) : [],
    });
  }
  return out;
}
