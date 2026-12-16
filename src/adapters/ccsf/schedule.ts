// CCSF class schedule from the public Banner 8 "Schedule Search" (ords.ccsf.edu). No login.
// The section list has times, rooms and instructors; seats come from each section's detail page.
import type { Meeting, Modality, Section, SeatStatus, Weekday } from '../../model/types';
import { normalizeCcsfCode } from './degreeworks';

export const CCSF_BANNER = 'https://ords.ccsf.edu:8100/PROD';

/**
 * CCSF's registration system still lists some classes under their pre-Common Course Numbering
 * numbers, while DegreeWorks and ASSIST use the new statewide ones. Source: the CCN table on
 * ccsf.edu/academics/class-schedule (13 courses, Fall 2025 + Fall 2026).
 */
export const CCSF_TO_CCN: Record<string, string> = {
  'COMM 1A': 'COMM C1000',
  'CMST 1A': 'COMM C1000',
  'MATH 80': 'STAT C1000',
  'ENGL 1A': 'ENGL C1000',
  'ENGL 1C': 'ENGL C1001',
  'ENGL 1B': 'ENGL C1003',
  'HIST 17A': 'HIST C1001',
  'HIST 17B': 'HIST C1002',
  'STAT 80': 'STAT C1000',
  'STAT 80E': 'STAT C1000E',
  'ECON 3': 'ECON C2001',
  'ECON 1': 'ECON C2002',
  'POLS 1': 'POLS C1000',
  'PSYC 1': 'PSYC C1000',
  'ARTH 101': 'ARTH C1100',
  'ARTH 102': 'ARTH C1200',
};

const DAY_LETTERS: Record<string, Weekday> = {
  M: 'Mon', T: 'Tue', W: 'Wed', R: 'Thu', F: 'Fri', S: 'Sat', U: 'Sun',
};
const MONTHS: Record<string, string> = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12',
};

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&rsquo;|’/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
const text = (html: string) => decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** "9:10 AM" -> 550 */
function minutes(t: string): number {
  const m = t.trim().match(/^(\d{1,2}):(\d{2}) ?([AP]M)$/i)!;
  let h = parseInt(m[1], 10) % 12;
  if (m[3].toUpperCase() === 'PM') h += 12;
  return h * 60 + parseInt(m[2], 10);
}

/** "Jan 15, 2027" -> "2027-01-15" */
function isoDate(d: string): string | undefined {
  const m = d.trim().match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/);
  return m ? `${m[3]}-${MONTHS[m[1]]}-${m[2].padStart(2, '0')}` : undefined;
}

/** "Sonny   Mohammadzadeh (P)" -> "Sonny Mohammadzadeh"; "TBA" / "Staff" -> null */
export function ccsfInstructor(cell: string): string | null {
  const name = text(cell.replace(/\(\s*<ABBR[^>]*>P<\/ABBR>\s*\)/gi, '')).replace(/\(\s*P\s*\)/g, '').trim();
  if (!name || /^(TBA|Staff|To Be Announced)\b/i.test(name)) return null;
  return name.split(',')[0].trim();
}

function modalityFor(scheduleType: string, campus: string, timed: boolean): Modality {
  if (/hybrid/i.test(scheduleType)) return 'hybrid';
  if (/online/i.test(scheduleType) || /^Online/i.test(campus)) return timed ? 'online_sync' : 'online_async';
  return 'in_person';
}

/** One section block of the "Sections Found" page -> Section. */
function parseBlock(block: string, termId: string, now: string): Section | null {
  const head = block.match(/<a[^>]*>([^<]*)<\/a>/);
  if (!head) return null;
  // "Liberal Arts Math - 36761 - MATH  70 - 001" (titles may contain " - ")
  const h = decode(head[1]).match(/^(.*) - (\d{5}) - ([A-Z][A-Z ]*?)\s+(\S+) - (\S+)$/);
  if (!h) return null;
  const [, title, crn, subject, number] = h;
  // DegreeWorks writes subjects with spaces using underscores ("O H" -> "O_H")
  const normalized = normalizeCcsfCode(number, subject.replace(/ /g, '_'));
  if (!normalized) return null;
  const courseCode = CCSF_TO_CCN[normalized.code] ?? normalized.code;

  const scheduleType = block.match(/\n([^<\n]+) Schedule Type\s*\n/)?.[1]?.trim() ?? '';
  const campus = block.match(/<br \/>\s*\n([^<\n]+ Campus)\s*\n<br \/>/)?.[1]?.trim() ?? '';
  const credits = parseFloat(block.match(/([\d.]+) Credits/)?.[1] ?? '0');

  const meetings: Meeting[] = [];
  let hasUntimedParts = false;
  let start: string | undefined;
  let end: string | undefined;
  let instructor: string | null = null;

  const table = block.match(/Scheduled Meeting Times<\/caption>([\s\S]*?)<\/table>/i)?.[1] ?? '';
  for (const row of table.split(/<\/tr>/i)) {
    const cells = [...row.matchAll(/<td CLASS="dddefault">([\s\S]*?)<\/td>/gi)].map((c) => c[1]);
    if (cells.length < 7) continue;
    const [, time, days, where, range, , who] = cells;
    const [from, to] = text(range).split(' - ');
    const s = from && isoDate(from);
    const e = to && isoDate(to);
    if (s && (!start || s < start)) start = s;
    if (e && (!end || e > end)) end = e;
    if (!instructor) instructor = ccsfInstructor(who);

    const t = text(time).match(/^(\d{1,2}:\d{2} ?[AP]M) - (\d{1,2}:\d{2} ?[AP]M)$/i);
    const dayList = text(days).split('').map((d) => DAY_LETTERS[d]).filter(Boolean);
    if (!t || dayList.length === 0) {
      hasUntimedParts = true;
      continue;
    }
    // one-day meetings (an orientation or exam) don't repeat weekly; don't treat them as a class time
    if (s && e && s === e) continue;
    const room = text(where);
    const meeting: Meeting = {
      days: dayList,
      start: minutes(t[1]),
      end: minutes(t[2]),
      ...(room && room !== 'TBA' && { location: room }),
    };
    const dup = meetings.some((x) => x.start === meeting.start && x.end === meeting.end && x.days.join() === meeting.days.join());
    if (!dup) meetings.push(meeting);
  }

  // some online classes say "requires live online meetings" but list no times
  const live = /live online meetings|synchronous online|meets? (?:live )?(?:via|on) zoom/i.test(text(block.split(/Associated Term/i)[0]));
  let modality = modalityFor(scheduleType, campus, meetings.length > 0);
  if (modality === 'online_async' && live) modality = 'online_sync';

  return {
    id: `${termId}:${crn}`,
    termId,
    courseCode,
    crn,
    instructorName: instructor,
    modality,
    meetings,
    lastSeenAt: now,
    title: title.trim(),
    units: credits,
    methodLabel: [scheduleType, campus].filter(Boolean).join(', '),
    ...(start && { startDate: start }),
    ...(end && { endDate: end }),
    ...(hasUntimedParts && { hasUntimedParts }),
  };
}

/** The "Sections Found" page -> sections (without seats). */
export function parseCcsfSections(html: string, termId: string, now: string): Section[] {
  const out: Section[] = [];
  const seen = new Set<string>();
  for (const block of html.split(/CLASS="ddtitle"/i).slice(1)) {
    const s = parseBlock(block, termId, now);
    if (s && !seen.has(s.crn)) {
      seen.add(s.crn);
      out.push(s);
    }
  }
  return out;
}

/** Course code -> Banner's own subject and number (for catalog lookups), from the "Sections Found" page. */
export function ccsfCourseKeys(html: string): Map<string, { subject: string; number: string }> {
  const out = new Map<string, { subject: string; number: string }>();
  for (const block of html.split(/CLASS="ddtitle"/i).slice(1)) {
    const head = block.match(/<a[^>]*>([^<]*)<\/a>/);
    const h = head && decode(head[1]).match(/^(.*) - (\d{5}) - ([A-Z][A-Z ]*?)\s+(\S+) - (\S+)$/);
    if (!h) continue;
    const n = normalizeCcsfCode(h[4], h[3].replace(/ /g, '_'));
    if (!n) continue;
    const code = CCSF_TO_CCN[n.code] ?? n.code;
    if (!out.has(code)) out.set(code, { subject: h[3], number: h[4] });
  }
  return out;
}

/** A section's detail page -> seats and waitlist. */
export function parseCcsfSeats(html: string): Section['seats'] | null {
  const box = html.match(/Registration Availability([\s\S]*?)<\/table>/i)?.[1];
  if (!box) return null;
  const nums = (label: string) => {
    const row = box.match(new RegExp(`${label}[\\s\\S]*?</tr>`, 'i'))?.[0] ?? '';
    return [...row.matchAll(/<td CLASS="dddefault">\s*(-?\d+)\s*<\/td>/gi)].map((m) => parseInt(m[1], 10));
  };
  const [capacity, enrolled, remaining] = nums('>Seats<');
  const [, waitlisted = 0, waitRemaining = 0] = nums('Waitlist Seats');
  if (capacity === undefined) return null;
  const status: SeatStatus = remaining > 0 ? 'open' : waitRemaining > 0 ? 'waitlist' : 'full';
  return { capacity, enrolled, waitlisted, status };
}

/** "Spring 2027" (credit terms only; noncredit and view-only terms are skipped) */
export function parseCcsfTermOption(code: string, label: string) {
  const m = label.trim().match(/^(Spring|Summer|Fall) (\d{4})$/);
  if (!m) return null;
  return {
    code,
    label: `${m[1]} ${m[2]}`,
    season: m[1].toLowerCase() as 'spring' | 'summer' | 'fall',
    year: parseInt(m[2], 10),
  };
}
