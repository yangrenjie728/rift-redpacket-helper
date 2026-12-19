import assert from 'node:assert/strict';
import { test } from 'node:test';
import sample from '../../shared/mock-match.json';
import type { MatchSnapshot, PlayerScore } from '../../shared';
import { buildPlayContext, parseJudgment, reviewTimeline } from './play-context';
import { encodeEvidence, frameClock, frameTimes, gameTime, videoIssue, type ClipFrame } from './replay-evidence';

test('回放只接受本地视频。ROFL 提示在客户端播放，时钟对齐后不越界', () => {
  const clip = { name: 'fixture.webm', type: 'video/webm', size: 3000 };
  assert.equal(videoIssue(clip), undefined);
  assert.equal(videoIssue({ ...clip, name: 'fixture.MP4', type: 'video/mp4' }), undefined);
  assert.match(videoIssue({ ...clip, name: 'fixture.ROFL' })!, /客户端/);
  assert.ok(videoIssue({ ...clip, name: 'fixture.html' }));
  assert.ok(videoIssue({ ...clip, type: 'text/html' }));
  assert.ok(videoIssue({ ...clip, size: 0 }));
  assert.ok(videoIssue({ ...clip, size: 3 * 1024 ** 3 }));
  assert.equal(gameTime('00:00', 0, 400_000), 0);
  assert.equal(gameTime('05:25', 1.256, 400_000), 326_256);
  assert.equal(frameClock(326_256), '05:26.2');
  assert.equal(gameTime('05:25', 75.001, 400_000), undefined);
  assert.equal(gameTime('', 1, 400_000), undefined);
  assert.equal(gameTime('6:60', 1, 400_000), undefined);
  assert.equal(gameTime('6:01', -1, 400_000), undefined);
});

test('录像判分需明确确认，限制四帧，拒绝越界、无效或重复时间', () => {
  const frames = (...values: number[]) => values.map(timestampMs => ({ timestampMs } as ClipFrame));
  assert.throws(() => encodeEvidence(frames(100), 200, false), /脱敏/);
  assert.deepEqual(frameTimes(frames(0, 100, 300, 500), 500), [0, 100, 300, 500]);
  for (const times of [[], [0, 0], [400, 300], [123.4], [501], [NaN], [-1], [0, 10, 20, 30, 40]]) {
    assert.throws(() => frameTimes(frames(...times), 500));
  }
});

function fixture() {
  const snapshot = structuredClone(sample) as MatchSnapshot;
  const player = snapshot.players[0]!;
  player.champion = 'Champion#777';
  const score: PlayerScore = {
    playerId: player.playerId, displayName: player.displayName, role: 'TOP',
    normalizedScore: 117.4, hasImmunity: false, isolatedDeathAtMs: null,
    review: { delta: 8, reason: '上一轮建议' },
  };
  return { snapshot, player, score };
}

test('复核仅发送选手面板、自动分和脱敏描述，去除两队昵称与标识，未知英雄不透传', () => {
  const { snapshot, player, score } = fixture();
  snapshot.timeline = null;
  const other = snapshot.players[6]!;
  other.displayName = 'example.name';
  const context = buildPlayContext(snapshot, score, '模拟上单 击杀 EXAMPLE.name ' + other.playerId + ' ' + snapshot.matchId);
  assert.deepEqual(context, {
    hero: 'Yone', role: 'TOP', won: false, durationSeconds: 2080, kills: 2, deaths: 4, assists: 9,
    damage: 16420, automaticScore: 109.4, events: [], note: '某人 击杀 某人 某人 某人',
  });
  player.champion = 'imported arbitrary text';
  score.roleKnown = false;
  const unknown = buildPlayContext(snapshot, score, '后期保护队友');
  assert.equal(unknown.hero, 'Unknown');
  assert.equal(unknown.role, 'UNKNOWN');
});

test('复核时间线分段记录个人击杀、阵亡、助攻，龙团取最后击杀方，敌方助攻名单不计本人', () => {
  const { snapshot, player, score } = fixture();
  const victim = snapshot.players[5]!.participantId;
  const id = player.participantId;
  const kill = { type: 'championKill', position: null, victimId: victim, killerId: id, assistingParticipantIds: [] } as const;
  Object.assign(player.stats, { kills: 1, deaths: 1, assists: 1 });
  snapshot.timeline = { frames: [], events: [
    { ...kill, timestampMs: 899_000, assistingParticipantIds: [] },
    { ...kill, timestampMs: 900_000, killerId: 2, assistingParticipantIds: [id] },
    { ...kill, timestampMs: 1_500_000, victimId: id, killerId: victim, assistingParticipantIds: [] },
    { type: 'epicMonsterKill', timestampMs: 1_504_000, monster: 'baron', teamId: 200, killerId: victim,
      assistingParticipantIds: [id], stolen: null },
    { type: 'epicMonsterKill', timestampMs: 1_530_000, monster: 'dragon', teamId: 100, killerId: 2,
      assistingParticipantIds: [id, victim], stolen: null },
    { type: 'epicMonsterKill', timestampMs: 1_890_000, monster: 'dragon', teamId: 100, killerId: victim,
      assistingParticipantIds: [id], stolen: null },
    { type: 'epicMonsterKill', timestampMs: 2_000_000, monster: 'baron', teamId: 100, killerId: null,
      assistingParticipantIds: [id], stolen: null },
  ] };
  const context = buildPlayContext(snapshot, score, '中期团战掩护后排');
  assert.deepEqual(context.events, [
    '前期（15 分前） 1/0/0', '中期（15 至 25 分） 0/0/1', '后期（25 分起） 0/1/0',
    '14:59 击杀', '15:00 助攻', '25:00 阵亡', '25:04 敌方拿下大龙', '25:30 我方拿下小龙（本人助攻）',
    '31:30 小龙归属待核', '33:20 大龙归属待核',
  ]);
  player.participantIdKnown = false;
  assert.deepEqual(reviewTimeline(snapshot, player).events, []);
});

test('过长时间线保留分段和最近事件，标记不完整，逐项符合原生桥限制', () => {
  const { snapshot, score } = fixture();
  snapshot.timeline = { frames: [], events: Array.from({ length: 100 }, (_, i) => ({
    type: 'multiKill', timestampMs: 1000 * i, participantId: 1, count: 2,
  })) };
  const { events } = buildPlayContext(snapshot, score, '连续击杀');
  assert.equal(events.length, 75);
  assert.ok(events.every(e => e.length <= 120));
  assert.match(events[0]!, /部分记录/);
  assert.match(events.at(-1)!, /1:39/);
});

test('复核频繁阵亡时保留自动分、已计扣分和保护说明，长时间线保留最近事件', () => {
  const { snapshot, score, player } = fixture();
  player.stats.deaths = 16;
  score.deathRisk = { threshold: 3, rate: 16 * 600_000 / snapshot.durationMs, limited: true, shortGame: false };
  score.protection = { healing: 800, shielding: 900, total: 1700, reviewed: true };
  snapshot.timeline = { frames: [], events: Array.from({ length: 100 }, (_, i) => ({
    type: 'multiKill', timestampMs: 1000 * i, participantId: player.participantId, count: 2,
  })) };
  const { automaticScore, events } = buildPlayContext(snapshot, score, '主动挡住关键技能保住打野');
  assert.equal(automaticScore, 109.4);
  assert.equal(events.length, 75);
  assert.ok(events.every(e => e.length <= 120 && !e.includes(player.displayName) && !e.includes(player.playerId)));
  assert.match(events[0]!, /房主核对.*1700/);
  assert.match(events[1]!, /自动分已计入频繁阵亡.*自动分上限 115/);
  assert.match(events[2]!, /部分记录/);
  assert.match(events.at(-1)!, /1:39/);
});

test('密钥、空白、超长备注无请求，胜负未知不填造。拒绝越界、字段缺失和不可信判分回执', () => {
  const { snapshot, score } = fixture();
  for (const bad of ['   ', 'API_KEY=example', 'KOOK Bot Token', 'sk-example', '先'.repeat(501)]) {
    assert.throws(() => buildPlayContext(snapshot, score, bad));
  }
  snapshot.winningTeamKnown = false;
  assert.throws(() => buildPlayContext(snapshot, score, '开团'));
  const result = { reason: '先手控住后排', delta: 15, needsReview: false };
  assert.deepEqual(parseJudgment(result), result);
  for (const invalid of [{}, { ...result, delta: 16 }, { ...result, delta: -15.5 }, { ...result, reason: '密码' },
    { ...result, reason: '字'.repeat(161) }, { ...result, needsReview: null }, { ...result, account: 'example' }]) {
    assert.throws(() => parseJudgment(invalid));
  }
});
