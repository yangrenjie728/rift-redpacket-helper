import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sample from '../../src/shared/mock-match.json';
import type { MatchSnapshot } from '../../src/shared';
import { auditMatchFixture, calibrateMatches, loadMatches, loadVerifiedCaptures, snapshotDigest } from './calibrate';
import { createSyntheticPanelCollector } from '../../fixtures/panel-only-sample';
import { anonymizeMatchSnapshot } from '../../src/lcu';
import { AppConfigSchema } from '../../src/shared';
import { resolveArbitration } from '../../src/billing';
import { createMatchExport, parseReplayFile } from '../../src/ui/runtime/match-files';
import { processMatchSnapshot } from '../../src/ui/runtime/session';

function cloneSample(id: string): MatchSnapshot {
  const copy = structuredClone(sample) as MatchSnapshot;
  copy.matchId = id;
  for (const p of copy.players) p.playerId = p.playerId.replace('mock-player-', 'fixture-player-');
  copy.premadePlayerIds = copy.premadePlayerIds!.map((id) => id.replace('mock-player-', 'fixture-player-'));
  return copy;
}

function calibrateSynthetic(samples: MatchSnapshot[], options?: Parameters<typeof calibrateMatches>[1]) {
  return calibrateMatches(samples, { ...options, allowUnexportedFixtures: true });
}

test('字段核对器：mock-match 通过完整分路、challenges 与坐标范围检查', () => {
  const report = auditMatchFixture(cloneSample('audit-01'));
  assert.equal(report.ok, true);
  assert.equal(report.ourRolesComplete, true);
  assert.equal(report.enemyRolesComplete, true);
  assert.equal(report.challengesCoverage, 1);
  assert.equal(report.outOfBoundsCoords, 0);
});

test('字段核对器：缺失分路或越界坐标时输出明确告警', () => {
  const broken = cloneSample('audit-broken');
  broken.players[0]!.role = null;
  broken.timeline!.frames[0]!.participants[0]!.position = { x: 99999, y: -10 };
  const report = auditMatchFixture(broken);
  assert.equal(report.ok, false);
  assert.equal(report.ourRolesComplete, false);
  assert.equal(report.outOfBoundsCoords, 1);
  assert.ok(report.warnings.length >= 2);
});

test('双版回放按时间去重，校准候选改变真实评分并核算盲填一致率', () => {
  const first = cloneSample('m1');
  const second = cloneSample('m2');
  const third = cloneSample('m3');
  first.endedAt = '2026-01-01T01:00:00Z';
  second.endedAt = '2026-01-01T02:00:00Z';
  third.endedAt = '2026-01-01T03:00:00Z';
  first.players[0]!.stats.turretDamage = 12000;
  second.players[0]!.stats.turretDamage = 3000;
  third.players[4]!.stats.visionScore = 50;
  const report = calibrateSynthetic([third, first, second, third], {
    feedback: [{ matchId: 'm1', subject: 'fixture-player-03', payers: ['fixture-player-03'] }],
  });
  assert.equal(report.matchCount, 3);
  assert.deepEqual(report.rows.map((row) => row.matchId), ['m1', 'm2', 'm3']);
  assert.equal(report.stats.v2.length, 5);
  assert.equal(Math.round(report.stats.v2.reduce((sum, item) => sum + item.meanScore, 0)), 500);
  assert.equal(report.fields.find((item) => item.field === 'visionScore')?.paired, 1);
  assert.equal(report.fields.find((item) => item.field === 'damageSelfMitigated')?.paired, 0);
  assert.equal(report.agreement.v1.rate, 1);
  assert.equal(report.agreement.v2.rate, 0);
  assert.ok(report.changedPlayers > 0);
  assert.ok(Object.values(report.roleCalibration ?? {}).some((role) => role.offset));
  assert.ok(report.rows.some((row) => row.flip.length > 0));
});

test('演练模式保留双版与门禁报告，样本不参与调参', () => {
  const report = calibrateSynthetic([cloneSample('demo')], { demonstration: true });
  assert.equal(report.roleCalibration, undefined);
  assert.equal(report.changedPlayers, 0);
  assert.equal(report.matchCount, 0);
  assert.ok(report.stats.v2.every((stat) => stat.matches === 0));
  assert.equal(report.rows[0]?.v2.scored.algorithmVersion, 'v2');
  assert.equal(report.rows[0]?.v1.scored.algorithmVersion, 'v1');
});

test('P1-2 回放横跨午夜和 4 小时边界保留同晚连败，超过 4 小时或时间未知重置', () => {
  const make = (id: string, endedAt: string) => {
    const match = cloneSample(id);
    match.endedAt = endedAt;
    match.winningTeamId = 200;
    return match;
  };
  const late = make('late', '2026-01-02T07:01:00+08:00');
  const first = make('first', '2026-01-01T23:00:00+08:00');
  const midnight = make('midnight', '2026-01-02T00:15:00+08:00');
  const edge = make('edge', '2026-01-02T04:15:00+08:00');
  late.endedAt = '2026-01-02T08:16:00+08:00';
  const unknownOne = make('unknown-1', '');
  const unknownTwo = make('unknown-2', 'invalid');
  const report = calibrateSynthetic([unknownTwo, midnight, late, edge, unknownOne, first]);
  assert.deepEqual(report.rows.map((row) => [row.matchId, row.v1.draft.nextConsecutiveLosses]), [
    ['first', 1], ['midnight', 2], ['edge', 3], ['late', 1], ['unknown-1', 1], ['unknown-2', 1],
  ]);
  assert.equal(report.rows.find((row) => row.matchId === 'edge')?.v1.draft.kind, 'fuse');
  assert.ok(report.audits.filter((audit) => audit.warnings.some((w) => w.includes('连败熔断无法复现'))).length === 2);
});

test('P1-3 演练与不合格样本仅审计或离线演示，排除出拟合、均分与盲填', () => {
  const real = cloneSample('real-valid');
  const explicitDemo = { ...cloneSample('explicit-demo'), demonstration: true };
  const mockId = cloneSample('mock-match-regression');
  const afk = cloneSample('afk');
  afk.players[0]!.afk = true;
  const aram = { ...cloneSample('aram'), mapId: 12, gameMode: 'ARAM' };
  const notFive = { ...cloneSample('not-five'), premadePlayerIds: null };
  const short = { ...cloneSample('short'), durationMs: 240000 };
  const samples = [mockId, notFive, afk, real, explicitDemo, aram, short];
  const report = calibrateSynthetic(samples, {
    feedback: samples.map((sample) => ({ matchId: sample.matchId, subject: null })),
  });
  assert.deepEqual(report.fitMatchIds, [real.matchId]);
  assert.ok(report.stats.v1.every((row) => row.matches === 1));
  assert.equal(report.agreement.v2.compared, 1);
  assert.equal(report.audits.filter((a) => a.excludedReason).length, 6);
  assert.equal(report.rows.filter((row) => row.sample === 'demo').length, 2);
  assert.equal(report.roleCalibration, undefined);
});

test('P1-4 十二场不同实盘形状只拟合前十场，独立重跑留出局并报告固定同位', () => {
  const matches = Array.from({ length: 12 }, (_, i) => {
    const match = cloneSample(`cal-${String(i + 1).padStart(2, '0')}`);
    match.endedAt = new Date(Date.UTC(2026, 9, 4, 20, i * 30)).toISOString();
    match.players[0]!.stats.turretDamage = 3600 + i * 750;
    match.players[1]!.stats.damageToChampions = 24000 + i * 210;
    match.players[2]!.stats.assists = 4 + i % 4;
    match.players[4]!.stats.visionScore = 70 + i * 3;
    if (i >= 10) {
      match.players[2]!.stats.deaths = 14;
      match.players[3]!.stats.damageToChampions = 60000;
    }
    return match;
  });
  const report = calibrateSynthetic([...matches].reverse());
  const fitOnly = calibrateSynthetic(matches.slice(0, 10));
  assert.deepEqual(report.fitMatchIds, matches.slice(0, 10).map((m) => m.matchId));
  assert.deepEqual(report.roleCalibration, fitOnly.roleCalibration);
  assert.ok(report.changedPlayers > 0);
  assert.deepEqual(report.holdout.matchIds, ['cal-11', 'cal-12']);
  assert.ok(report.holdout.changedPlayers > 0);
  assert.ok(report.holdout.before.every((s) => s.matches === 2));
  assert.equal(report.positionCoupling.length, 5);
  assert.ok(report.positionCoupling.every((p) => p.fraction === 1 && p.appearances === 12));
});

test('递归扫描略过反馈 JSON，未核实样本仅参与逐局复盘与覆盖率统计', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rift-calibration-'));
  try {
    const nested = path.join(dir, 'night');
    await mkdir(nested);
    const observed = { ...cloneSample('observed'), premadeVerified: false, premadePlayerIds: null, timeline: null };
    await writeFile(path.join(nested, 'observed.json'), JSON.stringify(observed));
    await writeFile(path.join(nested, 'observed.feedback.json'), 'ignore');
    const verifiedSnapshot = anonymizeMatchSnapshot({ ...cloneSample('verified'), origin: 'lcu-history', premadeVerified: true });
    await writeFile(path.join(dir, 'verified.json'), JSON.stringify(verifiedSnapshot));
    await writeFile(path.join(dir, 'verified-captures.json'), JSON.stringify({
      captures: { [verifiedSnapshot.matchId]: { sha256: snapshotDigest(verifiedSnapshot), scoringMode: 'full' } },
    }));
    const samples = await loadMatches(dir);
    const verifiedCaptures = await loadVerifiedCaptures(dir);
    const report = calibrateMatches(samples, { verifiedCaptures });
    assert.deepEqual(report.counts, { read: 2, replay: 2, fit: 1, holdout: 0 });
    assert.equal(report.rows.find((row) => row.matchId === 'observed')?.sample, 'replay');
    assert.equal(report.replayStats.v2[0]?.matches, 2);
    assert.equal(report.stats.v2[0]?.matches, 1);
    assert.equal(report.roleCoverage[0]?.resolved, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R1/R2 P1-11/P1-12 原生实盘面板凭本地摘要核验复现十元，外部自报字段文件无摘要记录不能进入拟合', async () => {
  const collector = createSyntheticPanelCollector();
  await collector.handleGameflowPhase('Lobby');
  await collector.handleGameflowPhase('InProgress');
  const collected = await collector.handleGameflowPhase('EndOfGame');
  const snapshot = collected?.snapshot;
  assert.ok(snapshot?.panelOnlyTrusted);
  const config = AppConfigSchema.parse({});
  const live = processMatchSnapshot({ snapshot, config, consecutiveLossesBefore: 0, nowMs: 0 });
  assert.ok(live.ok);
  const liveCard = resolveArbitration(live.draft, { kind: 'useDefault' }, { nowMs: 0 });
  assert.equal(liveCard.totalPoolYuan, 10);

  const exported = JSON.parse(createMatchExport(snapshot).content) as MatchSnapshot;
  assert.equal(exported.localVerifiedCapture, true);
  assert.equal(exported.scoringMode, 'panel-only');
  assert.equal(exported.panelOnlyTrusted, undefined);
  const full = anonymizeMatchSnapshot({ ...snapshot, panelOnlyTrusted: undefined });
  assert.equal(full.scoringMode, 'full');

  // 无独立摘要核验记录时，即使外部文件自报 origin/premadeVerified/localVerifiedCapture 也不能进入拟合
  assert.equal(calibrateMatches([exported], { config }).counts.fit, 0);

  const verifiedCaptures = new Map([
    [exported.matchId, { sha256: snapshotDigest(exported), scoringMode: 'panel-only' as const }],
  ]);
  const report = calibrateMatches([exported], { config, verifiedCaptures });
  assert.equal(report.counts.fit, 1);
  assert.equal(report.rows[0]?.v2.card.totalPoolYuan, liveCard.totalPoolYuan);
  assert.deepEqual(report.replayStats.v2.filter(s => s.below80 > 0).map(s => s.role), ['TOP', 'JUNGLE']);
  assert.deepEqual(report.rows[0]?.v2.scored.scores.map((p) => p.normalizedScore), live.scored.scores.map((p) => p.normalizedScore));

  // 篡改内容后摘要不匹配，自动退回观察
  const tampered = { ...exported, durationMs: exported.durationMs + 1000 };
  assert.equal(calibrateMatches([tampered], { config, verifiedCaptures }).counts.fit, 0);

  const imported = parseReplayFile({ ...snapshot, localVerifiedCapture: true, scoringMode: 'panel-only' });
  assert.equal(imported.localVerifiedCapture, undefined);
  assert.equal(imported.scoringMode, undefined);
  const reexported = JSON.parse(createMatchExport(imported).content) as MatchSnapshot;
  assert.equal(reexported.origin, 'json-import');
  assert.equal(reexported.premadeVerified, false);
  assert.equal(reexported.premadePlayerIds, null);
  assert.equal(reexported.localVerifiedCapture, undefined);
  assert.equal(reexported.scoringMode, undefined);
  assert.equal(calibrateMatches([reexported], { config, verifiedCaptures }).counts.fit, 0);
  assert.equal(calibrateMatches([snapshot], { config }).counts.fit, 0);
  assert.equal(calibrateMatches([{ ...exported, localVerifiedCapture: undefined }], { config, verifiedCaptures }).counts.fit, 0);
});
