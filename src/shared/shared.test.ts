import assert from 'node:assert/strict';
import { test } from 'node:test';
import exampleConfig from '../../config.example.json';
import { AppConfigSchema, ROLES, type MatchSnapshot } from './index';
import sample from './mock-match.json';

test('startup config uses the PRD defaults and accepts a local override', () => {
  const defaults = AppConfigSchema.parse({});
  assert.deepEqual(defaults, exampleConfig);
  assert.deepEqual(AppConfigSchema.parse(exampleConfig), defaults);

  const custom = AppConfigSchema.parse({
    amounts: { lightYuan: 1, heavyYuan: 3 },
    features: { mvpExemption: false, losingStreakFuse: false },
    kook: { botToken: 'test-token', channelId: '12345' },
  });

  assert.deepEqual(custom.amounts, {
    lightYuan: 1,
    heavyYuan: 3,
    atonementYuan: 5,
    consolationPerPlayerYuan: 1,
  });
  assert.deepEqual(custom.features, { highlightImmunity: true, losingStreakFuse: false });
  assert.deepEqual(AppConfigSchema.parse({ features: { mvpExemption: true } }), defaults);
  assert.equal(AppConfigSchema.safeParse({ features: { invalid: true } }).success, false);
  assert.equal(custom.features.highlightImmunity, true);
  assert.deepEqual(custom.kook?.userIdsByPlayerId, {});
});

test('startup config rejects fractional, negative or inverted amounts', () => {
  for (const amounts of [
    { lightYuan: 1.5 },
    { heavyYuan: -1 },
    { lightYuan: 6, heavyYuan: 5 },
  ]) {
    assert.equal(AppConfigSchema.safeParse({ amounts }).success, false);
  }
  assert.equal(AppConfigSchema.safeParse({ kook: { channelId: '123' } }).success, false);
  assert.equal(AppConfigSchema.safeParse({ kook: { botToken: ' ', channelId: '123' } }).success, false);
});

test('mock match has five roles per team and consistent timeline references', () => {
  // Imported JSON widens string and numeric literals. Verify discriminants below.
  const match = sample as MatchSnapshot;
  assert.equal(match.gameMode, 'CLASSIC');
  assert.equal(match.mapId, 11);
  assert.equal(match.players.length, 10);

  for (const teamId of [100, 200]) {
    const teammates = match.players.filter((player) => player.teamId === teamId);
    assert.equal(teammates.length, 5);
    assert.deepEqual(new Set(teammates.map((player) => player.role)), new Set(ROLES));
  }

  const participantIds = new Set(match.players.map((player) => player.participantId));
  assert.equal(participantIds.size, 10);
  assert.deepEqual(
    match.premadePlayerIds,
    match.players.filter((player) => player.teamId === match.ourTeamId).map((player) => player.playerId),
  );

  assert.ok(match.timeline);
  for (const frame of match.timeline.frames) {
    assert.equal(frame.participants.length, 10);
    assert.deepEqual(new Set(frame.participants.map((player) => player.participantId)), participantIds);
  }

  assert.deepEqual(match.timeline.events.map((event) => event.type), [
    'epicMonsterKill', 'championKill', 'buildingKill', 'gameEnd',
  ]);
  let previousTimestamp = 0;
  for (const event of match.timeline.events) {
    assert.ok(event.timestampMs >= previousTimestamp && event.timestampMs <= match.durationMs);
    previousTimestamp = event.timestampMs;
    if ('killerId' in event && event.killerId !== null) assert.ok(participantIds.has(event.killerId));
    if (event.type === 'championKill') assert.ok(participantIds.has(event.victimId));
  }
  assert.deepEqual(match.timeline.events.at(-1), {
    type: 'gameEnd', timestampMs: match.durationMs, winningTeamId: match.winningTeamId,
  });
});

test('V2 配置允许旧配置并校验分路校准的边界、指标和有效性', () => {
  assert.equal(AppConfigSchema.parse({}).scoringVersion, 'v2');
  assert.equal(AppConfigSchema.parse({ scoringVersion: 'v1',
    roleCalibration: { UTILITY: { offset: .02, scale: 1.05, baselines: { shielding: 1.1 } } },
  }).scoringVersion, 'v1');
  for (const roleCalibration of [
    {}, { SUPPORT: { offset: .03 } }, { TOP: { offset: 0, scale: 1 } }, { TOP: { scale: 0 } },
    { TOP: { offset: .2 } }, { TOP: { baselines: { fakeMetric: 1.1 } } },
    { TOP: { baselines: { kda: 1 } } },
  ]) assert.equal(AppConfigSchema.safeParse({ roleCalibration }).success, false);
});
