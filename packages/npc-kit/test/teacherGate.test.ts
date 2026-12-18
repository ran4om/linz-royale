import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PATCH_TIPS, TEACHER_COOLDOWN_SEC, TeacherCooldownGate, formatMmSs } from '../src/index.js';

test('cooldown is 300 s and there are 6 tips', () => {
  assert.equal(TEACHER_COOLDOWN_SEC, 300);
  assert.equal(PATCH_TIPS.length, 6);
  assert.deepEqual(
    PATCH_TIPS.map((t) => t.order),
    [1, 2, 3, 4, 5, 6],
  );
});

test('1st tip allowed, immediate 2nd blocked with remaining seconds, allowed again after 300 s', () => {
  let clock = 1_000;
  const gate = new TeacherCooldownGate({ now: () => clock, random: () => 0 });

  const first = gate.tryUnlock('alice');
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.tip.id, 'tip_on_hit');

  clock += 1;
  const second = gate.tryUnlock('alice');
  assert.equal(second.ok, false);
  if (!second.ok) {
    assert.equal(second.reason, 'cooldown');
    assert.equal(second.remainingSec, 299);
    assert.match(second.excuse, /ECTS/);
    assert.match(second.excuse, /4:59/);
  }

  clock += 298; // 299 s after the first tip
  assert.equal(gate.tryUnlock('alice').ok, false, 'still blocked 1 s early');

  clock += 1; // exactly 300 s
  const third = gate.tryUnlock('alice');
  assert.equal(third.ok, true);
  if (third.ok) {
    assert.equal(third.tip.id, 'tip_if_dist');
    assert.equal(third.status.unlockedTipCount, 2);
    assert.equal(third.status.remainingSec, 300);
  }
});

test('cooldown is per player', () => {
  const gate = new TeacherCooldownGate({ now: () => 0 });
  assert.equal(gate.tryUnlock('alice').ok, true);
  assert.equal(gate.tryUnlock('bob').ok, true);
  assert.equal(gate.tryUnlock('alice').ok, false);
});

test('explicit nowSec works without an injected clock (match-time mode)', () => {
  const gate = new TeacherCooldownGate();
  assert.equal(gate.tryUnlock('p', 10).ok, true);
  assert.equal(gate.status('p', 200).remainingSec, 110);
  assert.equal(gate.canUnlock('p', 309), false);
  assert.equal(gate.canUnlock('p', 310), true);
});

test('curriculum completes after 6 tips', () => {
  const gate = new TeacherCooldownGate();
  for (let i = 0; i < 6; i++) assert.equal(gate.tryUnlock('p', i * 300).ok, true);
  const done = gate.tryUnlock('p', 10_000);
  assert.equal(done.ok, false);
  if (!done.ok) assert.equal(done.reason, 'curriculum_complete');
});

test('syncFromSnapshot can lengthen but never shorten the cooldown', () => {
  const gate = new TeacherCooldownGate();
  gate.tryUnlock('p', 0);
  gate.syncFromSnapshot('p', { nextTipAvailableAtSec: 0, remainingSec: 0, unlockedTipCount: 1, totalTips: 6 }, 10);
  assert.equal(gate.status('p', 10).remainingSec, 290, 'client cannot clear it');
  gate.syncFromSnapshot('p', { nextTipAvailableAtSec: 0, remainingSec: 295, unlockedTipCount: 3, totalTips: 6 }, 10);
  assert.equal(gate.status('p', 10).remainingSec, 295);
  assert.equal(gate.status('p', 10).unlockedTipCount, 3);
});

test('formatMmSs', () => {
  assert.equal(formatMmSs(300), '5:00');
  assert.equal(formatMmSs(61.2), '1:02');
  assert.equal(formatMmSs(-4), '0:00');
});
