import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPrereq, checkPrereq, checkTermPlan, describeMissing, type Prereq } from './prereq';
import { fhdaConcurrentCodes, parseFhdaPrereqs } from '../adapters/fhda/prereq';
import { parseCcsfPrereqs } from '../adapters/ccsf/prereq';

const read = (p: string) => readFileSync(new URL(`../adapters/${p}`, import.meta.url), 'utf8');
const c = (code: string): Prereq => ({ kind: 'course', code });

// real pages from De Anza / CCSF Banner (Winter / Spring 2027)
const phys4b = parseFhdaPrereqs(read('fhda/fixtures/prereq-phys4b.html'), fhdaConcurrentCodes(read('fhda/fixtures/desc-phys4b.html')))!;
const cis22b = parseFhdaPrereqs(read('fhda/fixtures/prereq-cis22b.html'))!;
const math110b = parseCcsfPrereqs(read('ccsf/fixtures/catalog-math110b.html'))!;

test('"and" binds tighter than "or"; parentheses group', () => {
  assert.deepEqual(buildPrereq([c('A'), 'or', c('B'), 'and', c('C')]), { kind: 'any', items: [c('A'), { kind: 'all', items: [c('B'), c('C')] }] });
  assert.deepEqual(buildPrereq(['(', c('A'), 'or', c('B'), ')', 'and', c('C')]), {
    kind: 'all',
    items: [{ kind: 'any', items: [c('A'), c('B')] }, c('C')],
  });
  assert.deepEqual(buildPrereq([c('A'), 'or', c('A')]), c('A')); // duplicates merged
  assert.equal(buildPrereq([]), null);
});

test('De Anza: PHYS 4B needs PHYS 4A, and MATH 1C or 1CH (same term OK)', () => {
  assert.deepEqual(phys4b, {
    kind: 'all',
    items: [c('PHYS 4A'), { kind: 'any', items: [{ ...c('MATH 1C'), concurrent: true }, { ...c('MATH 1CH'), concurrent: true }] }],
  });
  assert.deepEqual(cis22b, { kind: 'any', items: [c('CIS 22A'), c('CIS 71A')] });
  assert.equal(parseFhdaPrereqs('<p>No prerequisite information available.</p>'), null);
});

test('CCSF: MATH 110B needs MATH 110A or calculus placement', () => {
  assert.deepEqual(math110b, { kind: 'any', items: [{ kind: 'other', text: 'Calculus Placement 110B' }, c('MATH 110A')] });
});

test('checking against done courses', () => {
  assert.equal(checkPrereq(phys4b, new Set(['PHYS 4A', 'MATH 1C'])), 'yes');
  assert.equal(checkPrereq(phys4b, new Set(['PHYS 4A'])), 'no');
  assert.equal(checkPrereq(phys4b, new Set(['PHYS 4A']), new Set(['MATH 1C'])), 'yes'); // concurrent
  assert.equal(checkPrereq(phys4b, new Set(['MATH 1C']), new Set(['PHYS 4A'])), 'no'); // 4A must come first
  assert.equal(checkPrereq(math110b, new Set()), 'maybe'); // could have placement
  assert.equal(checkPrereq(math110b, new Set(['MATH 110A'])), 'yes');
  assert.equal(describeMissing(phys4b, new Set(['MATH 1C'])), 'PHYS 4A');
});

test('term plan: PHYS 4A and 4B together -> 4B waits; MATH 1C can stay with 4B', () => {
  const st = checkTermPlan(['PHYS 4A', 'PHYS 4B', 'MATH 1C'], { 'PHYS 4B': phys4b }, new Set());
  assert.equal(st.get('PHYS 4A')!.verdict, 'yes');
  assert.deepEqual(st.get('PHYS 4B'), { verdict: 'no', needs: 'PHYS 4A', waitingOn: ['PHYS 4A'] });
  const st2 = checkTermPlan(['PHYS 4B', 'MATH 1C'], { 'PHYS 4B': phys4b }, new Set(['PHYS 4A']));
  assert.equal(st2.get('PHYS 4B')!.verdict, 'yes');
});

test('term plan: placement alternative but the course is in the plan -> waits', () => {
  assert.equal(checkTermPlan(['MATH 110A', 'MATH 110B'], { 'MATH 110B': math110b }, new Set()).get('MATH 110B')!.verdict, 'no');
  assert.equal(checkTermPlan(['MATH 110B'], { 'MATH 110B': math110b }, new Set()).get('MATH 110B')!.verdict, 'maybe');
});

test('chains: MATH 1A, 1B, 1C all planned -> only 1A stays', () => {
  const st = checkTermPlan(['MATH 1A', 'MATH 1B', 'MATH 1C'], { 'MATH 1B': c('MATH 1A'), 'MATH 1C': c('MATH 1B') }, new Set());
  assert.deepEqual([...st].filter(([, s]) => s.verdict === 'yes').map(([k]) => k), ['MATH 1A']);
});

test('CCSF: exact catalog links; override codes dropped', async () => {
  const { ccsfCatalogLinks } = await import('../adapters/ccsf/prereq');
  const links = ccsfCatalogLinks(read('ccsf/fixtures/catalog-list-phyc.html'));
  assert.equal(links.get('PHYC 4B'), '/bwckctlg.p_disp_course_detail?cat_term_in=202730&subj_code_in=PHYC&crse_numb_in=++4B');
  assert.ok(links.has('PHYC 10'));
  const html = '<SPAN class="fieldlabeltext">Prerequisites: </SPAN><br />Physic Prereq Check Override 4B-- or Calculus Placement 130- or Credit Classes level <a href="#">MATH 110B</a> Minimum Grade of C<br /><br />';
  assert.deepEqual(parseCcsfPrereqs(html), {
    kind: 'any',
    items: [{ kind: 'other', text: 'Calculus Placement 130' }, c('MATH 110B')],
  });
});

test('De Anza description: placement exam becomes an alternative', async () => {
  const { fhdaDescriptionHints } = await import('../adapters/fhda/prereq');
  const desc = '<section>Prerequisite: PHYS D050 or passing the Physics Placement Exam; MATH D001B or MATH D01BH (may be taken concurrently); *** COURSE DESCRIPTION: ...</section>';
  const hints = fhdaDescriptionHints(desc);
  assert.deepEqual([...hints.concurrent], ['MATH 1B', 'MATH 1BH']);
  assert.equal(hints.alternatives.get('PHYS 50'), 'Passing the Physics Placement Exam');
  const table = '<table><tbody><tr><td></td><td></td><td></td><td></td><td>Physics (PHYS)</td><td>D050</td><td>De Anza Undergraduate</td><td>C</td><td></td></tr></tbody></table>';
  const p = parseFhdaPrereqs(table, hints)!;
  assert.deepEqual(p, { kind: 'any', items: [c('PHYS 50'), { kind: 'other', text: 'Passing the Physics Placement Exam' }] });
  assert.equal(checkPrereq(p, new Set()), 'maybe');
  // PHYS 4B's real description has no alternative
  assert.equal(fhdaDescriptionHints(read('fhda/fixtures/desc-phys4b.html')).alternatives.size, 0);
});

test('"or equivalent" does not soften; internal test codes read as a placement result', () => {
  const p: Prereq = { kind: 'any', items: [c('MATH 1C'), { kind: 'other', text: 'Equivalent' }, c('MATH 1CH')] };
  assert.equal(checkPrereq(p, new Set()), 'no');
  assert.equal(describeMissing(p, new Set()), 'MATH 1C or MATH 1CH');
  const q: Prereq = {
    kind: 'any',
    items: [c('ESL 272'), { kind: 'other', text: 'RRRR code for Math (score 25)' }, { kind: 'other', text: 'QQQ1 control for Writing (score 15)' }],
  };
  assert.equal(describeMissing(q, new Set()), 'ESL 272 or a placement result');
});
