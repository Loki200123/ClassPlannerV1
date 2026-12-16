import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hm, sectionFits } from '../../model/availability';
import type { Availability } from '../../model/types';
import { ccsfInstructor, parseCcsfSeats, parseCcsfSections, parseCcsfTermOption } from './schedule';

// Real Spring 2027 sections from CCSF's public Schedule Search (a 10-section excerpt) + one detail page.
const html = readFileSync(new URL('./fixtures/banner8-sample.html', import.meta.url), 'utf8');
const detail = readFileSync(new URL('./fixtures/banner8-detail.html', import.meta.url), 'utf8');
const sections = parseCcsfSections(html, 'ccsf-2027-spring', 'now');
const byCrn = (crn: string) => sections.find((s) => s.crn === crn)!;

test('reads every section with codes in DegreeWorks format', () => {
  assert.equal(sections.length, 10);
  assert.equal(byCrn('33632').courseCode, 'MATH 110A');
  assert.equal(byCrn('36744').courseCode, 'PHYC 4A'); // "PHYC   4A" in the list
  assert.equal(byCrn('30362').courseCode, 'O_H 50'); // subject with a space -> underscore, like DegreeWorks
  assert.equal(byCrn('33632').title, 'Calculus I');
  assert.equal(byCrn('31699').units, 6);
});

test('meetings, dates, instructor', () => {
  const calc = byCrn('33632');
  assert.deepEqual(calc.meetings, [{ days: ['Mon', 'Wed'], start: hm(8, 40), end: hm(10, 55), location: 'Judson Village 806' }]);
  assert.equal(calc.startDate, '2027-01-15');
  assert.equal(calc.endDate, '2027-05-26');
  assert.equal(calc.instructorName, 'Isam Dudum');
  // lecture + lab in one section
  assert.equal(byCrn('31699').meetings.length, 2);
  assert.equal(byCrn('32295').meetings[0].days.length, 5); // MTWRF
});

test('in person / hybrid / online', () => {
  assert.equal(byCrn('33632').modality, 'in_person');
  assert.equal(byCrn('35633').modality, 'hybrid');
  assert.equal(byCrn('35633').startDate, '2027-02-22'); // 12-week late start
  assert.equal(byCrn('30285').modality, 'online_async');
  assert.deepEqual(byCrn('30285').meetings, []);
  // "requires live online meetings" but no times listed; one-day in-person dates are not weekly meetings
  assert.equal(byCrn('31648').modality, 'online_sync');
  assert.deepEqual(byCrn('31648').meetings, []);
});

test('seats and waitlist from the detail page', () => {
  assert.deepEqual(parseCcsfSeats(detail), { capacity: 35, enrolled: 14, waitlisted: 0, status: 'open' });
  const full = detail.replace(/(>Seats<[\s\S]*?<td CLASS="dddefault">)35(<\/td>\s*<td CLASS="dddefault">)14(<\/td>\s*<td CLASS="dddefault">)21/, '$135$235$30');
  assert.equal(parseCcsfSeats(full)?.status, 'waitlist');
  assert.equal(parseCcsfSeats('<html>no table</html>'), null);
});

test('instructor names and terms', () => {
  assert.equal(ccsfInstructor('Sonny   Mohammadzadeh (<ABBR title= "Primary">P</ABBR>)'), 'Sonny Mohammadzadeh');
  assert.equal(ccsfInstructor('<ABBR title = "To Be Announced">TBA</ABBR>'), null);
  assert.deepEqual(parseCcsfTermOption('202730', 'Spring 2027'), { code: '202730', label: 'Spring 2027', season: 'spring', year: 2027 });
  assert.equal(parseCcsfTermOption('202731', 'Spring 2027 Noncredit'), null);
  assert.equal(parseCcsfTermOption('202650', 'Summer 2026 (View only)'), null);
});

test('old CCSF numbers become Common Course Numbers', () => {
  const block = html.split('CLASS="ddtitle"')[1];
  const engl = parseCcsfSections(
    'x CLASS="ddtitle"' + block.replace('Calculus I - 33632 - MATH 110A - 001', 'Academic Reading and Writing - 11111 - ENGL 1A - 001'),
    't',
    'n',
  );
  assert.equal(engl[0].courseCode, 'ENGL C1000');
  const stat = parseCcsfSections(
    'x CLASS="ddtitle"' + block.replace('Calculus I - 33632 - MATH 110A - 001', 'Introduction to Statistics - 22222 - STAT 80 - 001'),
    't',
    'n',
  );
  assert.equal(stat[0].courseCode, 'STAT C1000');
});

test('fits: Mon/Wed mornings with 30 min travel', () => {
  const avail: Availability = {
    userId: 'u',
    termId: 't',
    blocks: [
      { day: 'Mon', start: hm(8), end: hm(12) },
      { day: 'Wed', start: hm(8), end: hm(12) },
    ],
    commuteBufferMinutes: 30,
    allowOnlineAsync: true,
  };
  assert.equal(sectionFits(byCrn('33632'), avail), true); // MW 8:40-10:55
  assert.equal(sectionFits(byCrn('32359'), avail), false); // MW 11:10-1:25
  assert.equal(sectionFits(byCrn('30285'), avail), true); // online, no set times
  assert.equal(sectionFits(byCrn('31648'), avail), false); // live online, times unknown
});
