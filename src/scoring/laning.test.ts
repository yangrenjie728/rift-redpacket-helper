import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anonymizeMatchSnapshot } from '../lcu/anonymize';
import { normalizeMatchSnapshot, normalizeTimeline, type RawTimelineEvent } from '../lcu/normalize';
import { AppConfigSchema, ROLES, type RoleQuest, type MatchSnapshot } from '../shared';
import { scoringExample } from '../ui/mock/example';
import { parseReplayFile } from '../ui/runtime/match-files';
import { questTimes } from '../ui/runtime/match-time';
import { buildPlayContext } from '../ui/runtime/play-context';
import { processMatchSnapshot } from '../ui/runtime/session';
import { scoreMatch } from './engine';
import { explainScore, metricReading, scoreHighlights } from './explain';
import { laneSummary, questAdjustment, type QuestEdits } from './laning';

function fixture() {
  const match = scoringExample();
  const own = match.players.find(p => p.teamId === match.ourTeamId && p.role === 'UTILITY')!;
  const rival = match.players.find(p => p.teamId !== match.ourTeamId && p.role === 'UTILITY')!;
  own.champion = 'Lux';
  own.stats.deaths = 16;
  return { match, own, rival };
}

function readEvents(events: RawTimelineEvent[]) {
  return normalizeMatchSnapshot({
    rawMatch: { mapId: 11, gameDuration: 1800, teams: [{ teamId: 100, win: true }],
      participants: Array.from({ length: 10 }, (_, i) => ({
        participantId: i + 1, teamId: i < 5 ? 100 : 200, teamPosition: ROLES[i % 5],
        puuid: 'fixture-' + i,
        roleQuestCompletionTimeSeconds: i === 9 ? 714 : undefined,
        stats: { roleQuestCompletionTimeMs: i === 8 ? 800_000 : 1 },
        challenges: { roleQuestComplete: true },
      })) },
    rawTimeline: { events, frames: [{ timestamp: 780_000, events }] }, ourPuuid: 'fixture-0', premadePlayerIds: null,
  });
}

const destroy = (participantId: number, itemId: number, timestamp = 726_000) =>
  ({ participantId, type: 'ITEM_DESTROYED', itemId, timestamp });

test('分线任务仅取带单位的完成时间或事件。重复、冲突、局末清理和奖励物品不会引入假时间', () => {
  const match = readEvents([
    destroy(1, 1222), destroy(2, 1204), destroy(3, 1201), destroy(4, 1202), destroy(5, 1203),
    destroy(6, 1200), destroy(6, 1200, 920_000), destroy(7, 1204, 1799_000), destroy(7, 1205),
    { type: 'ROLE_QUEST_COMPLETED', participantId: 8, timestamp: 755_000 }, destroy(8, 1201),
  ]);
  assert.deepEqual(match.players.slice(0, 5).map(p => p.roleQuest?.role), ROLES);
  for (const p of match.players.slice(0, 5)) assert.equal(p.roleQuest?.source, 'item');
  assert.deepEqual(match.players.slice(5).map(p => p.roleQuest?.timestampMs), [undefined, undefined, 755_000, 800_000, 714_000]);
  assert.equal(match.players[7]?.roleQuest?.source, 'timeline');
  assert.equal(scoreMatch(match).scores.some(s => !!s.roleQuest), false);
  for (const t of [0, -1, 1, 179_999, 2e6, NaN]) assert.equal(readEvents([destroy(1, 1200, t)]).players[0]?.roleQuest, undefined);
});

test('辅助只接受完整的第二次升级作待核提示，早期升级、错人、无效事件都忽略', () => {
  const upgrade = { participantId: 5, type: 'ITEM_PURCHASED', itemId: 3867, timestamp: 726_400 };
  for (const events of [[destroy(5, 3865)], [destroy(5, 3866)], [destroy(5, 3866), { ...upgrade, participantId: 6 }],
    [destroy(5, 3866), { ...upgrade, timestamp: 728_000 }], [destroy(0, 1203)]]) {
    assert.equal(readEvents(events).players[4]?.roleQuest, undefined);
  }
  assert.deepEqual(readEvents([destroy(5, 3866), upgrade]).players[4]?.roleQuest,
    { role: 'UTILITY', timestampMs: 726_000, source: 'item' });
});

const stamp = (timestampMs: number, source: RoleQuest['source'] = 'timeline'): RoleQuest =>
  ({ role: 'UTILITY', timestampMs, source });
const trial = (snapshot: MatchSnapshot, quests?: QuestEdits) => {
  const result = processMatchSnapshot({
    snapshot, quests, mode: 'replay', config: AppConfigSchema.parse({ scoringVersion: 'v2' }), consecutiveLossesBefore: 0,
  });
  assert.ok(result.ok);
  assert.equal(result.draft.previewOnly, true);
  const scores = result.scored.scores;
  return { scores, support: scores.find(p => p.role === 'UTILITY')!, points: scores.map(p => p.normalizedScore) };
};

test('同位置任务只改变对位修正。30 秒缓冲，210 秒封顶，队伍 500、个人高阵亡上限与覆盖率保持', () => {
  const { match, own, rival } = fixture();
  const baseline = trial(match);
  rival.roleQuest = stamp(800_000, 'panel');
  for (const gap of [-500, -210, -90, -30, 0, 30, 31, 90, 210, 500]) {
    own.roleQuest = stamp(800_000 - gap * 1000);
    const { support, points } = trial(match);
    assert.equal(Math.round(points.reduce((a, b) => a + b, 0) * 10), 5000);
    assert.equal(support.evidenceCoverage, baseline.support.evidenceCoverage);
    assert.equal(support.absoluteScore, baseline.support.absoluteScore);
    assert.ok(support.normalizedScore <= 115);
    const pair = support.roleQuest!;
    const value = questAdjustment(pair);
    if (Math.abs(gap) <= 30) assert.deepEqual(points, baseline.points);
    if (Math.abs(gap) >= 210) assert.equal(value, Math.sign(gap) * .035);
    if (Math.abs(gap) === 90) assert.ok(Math.abs(value - Math.sign(gap) * .035 / 3) < 1e-8);
    const e = explainScore(support)!;
    const item = e.items.find(i => i.key === 'roleQuest')!;
    assert.equal(item.laneTenths, item.tenths);
    assert.ok(Math.abs(item.tenths) <= 40);
    assert.equal(metricReading(item, 'rival'), '13:20');
    if (item.tenths) assert.match(scoreHighlights(support).join(' '), /分线任务 [+-][\d.]+（[早晚] \d+ 秒）/);
    assert.equal(1000 + e.team + e.calibration + e.positive + e.negative, Math.round(support.normalizedScore * 10));
  }
});

test('任务提示只在房主核对后入分，不跨场次、分路和对手，不覆盖采集值，旧记录原样试算', () => {
  const { match, own, rival } = fixture();
  const before = trial(match).points;
  own.roleQuest = stamp(900_000, 'item');
  rival.roleQuest = stamp(660_000);
  const edit = { matchId: match.matchId, opponentId: rival.playerId, role: own.role!, ownMs: 990_000, enemyMs: 660_000 };
  assert.deepEqual(trial(match).points, before);
  for (const stale of [{ ...edit, matchId: 'another' }, { ...edit, ownMs: -1 }, { ...edit, role: 'TOP' as const },
    { ...edit, enemyMs: match.durationMs + 1 }, { ...edit, opponentId: 'wrong' }]) {
    assert.deepEqual(trial(match, new Map([[own.playerId, stale]])).points, before);
  }
  const edited = trial(match, new Map([[own.playerId, edit]]));
  assert.equal(edited.support.roleQuest?.ownSource, 'review');
  assert.equal(edited.support.roleQuest?.ownMs, edit.ownMs);
  assert.equal(own.roleQuest.timestampMs, 900_000);
  assert.deepEqual(trial(match).points, before);
  own.roleQuest = { ...stamp(900_000), role: 'BOTTOM' };
  assert.deepEqual(trial(match).points, before);
  own.roleQuest = stamp(900_000);
  rival.participantIdKnown = false;
  assert.equal(trial(match).support.roleQuest, undefined);
});

test('对线复核仅取同帧对位差，射手单列。只看本线阵亡，敌方技能槽去重，附近换人保留上下文', () => {
  const { match, own, rival } = fixture();
  const ad = match.players.find(p => p.role === 'BOTTOM' && p.teamId === own.teamId)!;
  const other = match.players.find(p => p.role === 'BOTTOM' && p.teamId === rival.teamId)!;
  const spell = (participantId: number, spellSlot: number) => ({ participantId, spellSlot, basic: false, magicDamage: 80 });
  const event = { type: 'CHAMPION_KILL', victimId: own.participantId, killerId: rival.participantId,
    timestamp: 331_000, position: { x: 11_000, y: 2200 }, victimDamageReceived: [
      spell(rival.participantId, 0), spell(rival.participantId, 0), spell(other.participantId, 0),
      spell(ad.participantId, 1), spell(0, 1), spell(other.participantId, 64),
      { ...spell(rival.participantId, 2), basic: true }, { ...spell(other.participantId, 2), magicDamage: 0 },
    ] };
  match.timeline = normalizeTimeline({ events: [event, { ...event, timestamp: 850_000 },
    { ...event, position: { x: 8000, y: 7600 }, timestamp: 420_000 },
    { ...event, timestamp: 335_000, victimId: rival.participantId, killerId: ad.participantId }],
    frames: [{ timestamp: 600_100, participantFrames: {
      [own.participantId]: { totalGold: 2400, xp: 4000, minionsKilled: 3 },
      [rival.participantId]: { totalGold: 2800, xp: 4400, minionsKilled: 5 },
      [ad.participantId]: { totalGold: 3350, minionsKilled: 55 },
      [other.participantId]: { totalGold: 4400, minionsKilled: 94 },
    } }, { timestamp: 800_000, participantFrames: { [ad.participantId]: { totalGold: 6000 } } }],
  }, match.durationMs, 100, new Map(match.players.map(p => [p.participantId, p.teamId])));
  const score = scoreMatch(match).scores.find(s => s.playerId === own.playerId)!;
  const lane = score.laneEvidence!;
  assert.deepEqual(lane.deaths, [{ timestampMs: 331_000, enemyAbilitySources: 2, nearbyEnemyDeath: true }]);
  assert.equal(lane.frames.length, 1);
  assert.equal(lane.frames[0]?.gold, -400);
  assert.equal(lane.frames[0]?.carry?.cs, -39);
  assert.equal(lane.frames[0]?.carry?.xp, undefined);
  assert.match(laneSummary(score).join(' '), /05:31 本线阵亡/);
  const context = buildPlayContext(match, score, '复核对线');
  assert.match(context.events.join(' '), /射手对位差 经济 -1050/);
  assert.ok(!JSON.stringify(context).includes(own.playerId));
  const saved = parseReplayFile(anonymizeMatchSnapshot(match));
  assert.deepEqual(scoreMatch(saved).scores.find(s => s.role === 'UTILITY')?.laneEvidence, lane);
});

test('任务时间表单支持全角符号，拒绝无单位、超时、越界秒和单边数据，脱敏只保留白名单', () => {
  assert.deepEqual(questTimes('03:00', '１２：０９', 730_000), { ownMs: 180_000, enemyMs: 729_000 });
  for (const text of ['', '1234', '2:59', '12:60', '8:5', '-1:00', '18:00', 'Infinity']) {
    assert.equal(questTimes('12:00', text, 800_000), undefined);
  }
  const { match, own } = fixture();
  own.roleQuest = Object.assign(stamp(810_000), { raw: 'private-marker' });
  const safe = anonymizeMatchSnapshot(match);
  assert.doesNotMatch(JSON.stringify(safe), /private-marker/);
  const stored = parseReplayFile(safe).players.find(p => p.participantId === own.participantId)!;
  assert.deepEqual(stored.roleQuest, stamp(810_000));
  safe.players[0]!.roleQuest = stamp(match.durationMs + 1);
  assert.throws(() => parseReplayFile(safe));
  assert.throws(() => parseReplayFile({ ...safe, players: [{ ...stored, roleQuest: stamp(900_000, 'review' as never) }] }));
});
