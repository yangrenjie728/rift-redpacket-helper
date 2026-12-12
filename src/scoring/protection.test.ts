import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppConfigSchema, type MatchSnapshot, type PlayAdjustment } from '../shared';
import { scoringExample } from '../ui/mock/example';
import { processMatchSnapshot } from '../ui/runtime/session';
import { MAX_PROTECTION, protectionRoles, protectionTotal, withProtection, type ProtectionEdits } from './protection';

function fixture(enemy = 'Leona') {
  const snapshot = scoringExample();
  const ours = snapshot.players.find(p => p.teamId === snapshot.ourTeamId && p.role === 'UTILITY')!;
  const rival = snapshot.players.find(p => p.teamId !== snapshot.ourTeamId && p.role === 'UTILITY')!;
  ours.champion = 'Lulu';
  rival.champion = enemy;
  for (const { stats } of snapshot.players) {
    stats.allyHealing = null;
    stats.allyShielding = null;
    stats.challenges = null;
  }
  return { snapshot, ours, rival };
}

function trial(snapshot: MatchSnapshot, protection?: ProtectionEdits, reviews?: ReadonlyMap<string, PlayAdjustment>) {
  const result = processMatchSnapshot({
    snapshot, mode: 'replay', config: AppConfigSchema.parse({ scoringVersion: 'v2' }),
    consecutiveLossesBefore: 0, nowMs: 0, protection, reviews,
  });
  assert.ok(result.ok);
  assert.equal(result.draft.previewOnly, true);
  const support = result.scored.scores.find(score => score.role === 'UTILITY')!;
  const metric = support.dimensions!.find(item => item.key === 'allyProtection-specialty')!;
  const points = result.scored.scores.map(s => s.normalizedScore);
  return { scored: result.scored, support, metric, points };
}

test('有效保护合计只用一次，不拆分、不与已有治疗或补录叠加', () => {
  const { snapshot, ours } = fixture();
  for (const p of snapshot.players) p.stats.challenges = { effectiveHealAndShielding: 0 };
  ours.stats.challenges = { effectiveHealAndShielding: 12_000 };
  const totalOnly = trial(snapshot);
  assert.deepEqual(totalOnly.support.protection, { healing: null, shielding: null, total: 12_000, reviewed: false });
  assert.equal(totalOnly.metric.ourValue, 400);
  assert.equal(totalOnly.scored.billingEligibility?.eligible, true);
  ours.stats.allyHealing = 8_000;
  const onePart = trial(snapshot, new Map([[ours.playerId, { healing: 1, shielding: 50_000 }]]));
  assert.deepEqual(onePart.support.protection, { healing: 8_000, shielding: null, total: 12_000, reviewed: false });
  assert.deepEqual(onePart.points, totalOnly.points);
  assert.equal(onePart.metric.ourValue, 400);
  ours.stats.allyShielding = 4_000;
  assert.equal(trial(snapshot).metric.ourValue, 400);
  ours.stats.allyShielding = null;
  ours.stats.challenges.effectiveHealAndShielding = 7_000;
  assert.equal(protectionTotal(ours.stats), null);
});

test('全场缺保护数据时单软辅本人补齐即可，空项不计，明确为零才算零', () => {
  const { snapshot, ours } = fixture();
  assert.deepEqual(protectionRoles(snapshot), new Set([ours.playerId]));
  const base = trial(snapshot);
  const partial = trial(snapshot, new Map([[ours.playerId, { healing: 0 }]]));
  assert.equal(partial.metric.evidence, 'structural');
  assert.deepEqual(partial.points, base.points);
  const zero = trial(snapshot, new Map([[ours.playerId, { healing: 0, shielding: 0 }]]));
  assert.equal(zero.metric.ourValue, 0);
  assert.ok(zero.metric.contribution < 0);
  assert.equal(zero.scored.billingEligibility?.eligible, true);
  const full = trial(snapshot, new Map([[ours.playerId, { healing: 0, shielding: 12_000 }]]));
  assert.equal(full.scored.billingEligibility?.eligible, true);
  assert.equal(full.metric.laneAdvantage, null);
  assert.ok(full.metric.contribution > 0);
  assert.ok(full.support.normalizedScore > base.support.normalizedScore);
  assert.ok(base.support.normalizedScore > zero.support.normalizedScore);
});

test('双软辅需双方补齐后才计分，单方已确认值可查但不影响自动分', () => {
  const { snapshot, ours, rival } = fixture('Soraka');
  assert.deepEqual(protectionRoles(snapshot), new Set([ours.playerId, rival.playerId]));
  const base = trial(snapshot);
  const own = { healing: 5_000, shielding: 7_000 };
  const foe = { healing: 3_000, shielding: 0 };
  for (const edit of [new Map([[ours.playerId, own]]), new Map([[rival.playerId, foe]])]) {
    const pending = trial(snapshot, edit);
    assert.deepEqual(pending.points, base.points);
    assert.equal(pending.metric.evidence, 'structural');
    assert.deepEqual(pending.scored.structuralOmissions, base.scored.structuralOmissions);
    assert.equal(pending.scored.billingEligibility?.eligible, true);
    assert.ok(pending.scored.protectionNotice);
    if (edit.has(ours.playerId)) assert.deepEqual(pending.support.protection, { ...own, total: 12_000, reviewed: true });
  }
  const confirmed = trial(snapshot, new Map([[rival.playerId, foe], [ours.playerId, own]]));
  assert.equal(confirmed.metric.evidence, 'paired');
  assert.deepEqual([confirmed.metric.ourValue, confirmed.metric.enemyValue], [400, 100]);
  assert.ok(confirmed.metric.laneAdvantage! > 0);
  assert.equal(confirmed.scored.billingEligibility?.eligible, true);
  assert.ok(!confirmed.scored.structuralOmissions?.some(s => s.includes('治疗')));
});

test('原始单边缺项保留证据门槛，仅补原始缺口，不能覆盖已有零值或冒充完整数据', () => {
  const { snapshot, ours } = fixture();
  ours.stats.allyHealing = 0;
  const edits = new Map([[ours.playerId, { healing: 50_000, shielding: 4_000 }]]);
  const uneven = trial(snapshot, edits);
  assert.deepEqual(uneven.support.protection, { healing: 0, shielding: 4_000, total: 4_000, reviewed: true });
  assert.equal(uneven.scored.billingEligibility?.eligible, false);
  assert.match(uneven.scored.billingEligibility!.reasons.join(''), /治疗.*护盾/);
  for (const player of snapshot.players) {
    if (player !== ours) player.stats.challenges = { effectiveHealAndShielding: 0 };
  }
  assert.equal(trial(snapshot).scored.billingEligibility?.eligible, false);
  assert.equal(trial(snapshot, edits).scored.billingEligibility?.eligible, true);
  assert.equal(ours.stats.allyShielding, null);
});

test('补录或撤销后从原快照重新算分，AI 只在个人自动分之外修正一次', () => {
  const { snapshot, ours } = fixture();
  const original = structuredClone(snapshot);
  const edits = new Map([[ours.playerId, { healing: 1_200, shielding: 4_800 }]]);
  const reviews = new Map([[ours.playerId, { delta: -4, reason: '关键团未及时保护后排' }]]);
  const base = trial(snapshot);
  const auto = trial(snapshot, edits);
  const adjusted = trial(snapshot, edits, reviews);
  assert.notDeepEqual(auto.points, base.points);
  assert.deepEqual(adjusted.metric, auto.metric);
  assert.deepEqual(adjusted.points, auto.scored.scores.map(s =>
    s.playerId === ours.playerId ? Number((s.normalizedScore - 4).toFixed(1)) : s.normalizedScore));
  assert.deepEqual(trial(snapshot, edits).scored, auto.scored);
  assert.deepEqual(trial(snapshot, new Map()).scored, base.scored);
  assert.deepEqual(snapshot, original);
});

test('无效输入、未核实身份和重复玩家标识无法写入补录', () => {
  const { snapshot, ours, rival } = fixture();
  for (const healing of [NaN, Infinity, -1, 0.5, MAX_PROTECTION + 1]) {
    assert.equal(withProtection(ours, { healing }), ours);
  }
  const edit = { healing: 1_000, shielding: 5_000 };
  const edits = new Map([[ours.playerId, edit]]);
  ours.participantIdKnown = false;
  assert.equal(withProtection(ours, edit), ours);
  assert.equal(trial(snapshot, edits).scored.billingEligibility?.eligible, false);
  ours.participantIdKnown = true;
  rival.playerId = ours.playerId;
  const duplicated = trial(snapshot, edits);
  assert.equal(duplicated.support.protection, undefined);
  assert.equal(duplicated.scored.billingEligibility?.eligible, false);
});
