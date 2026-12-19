import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreMatch } from './engine';
import { explainScore, metricReading, scoreHighlights, signed } from './explain';
import { scoringExample } from '../ui/mock/example';
import { AppConfigSchema, type MatchSnapshot } from '../shared';
import mock from '../shared/mock-match.json';
import { createSyntheticPanelSnapshot } from '../../fixtures/panel-only-sample';
import { evaluateMatch, resolveArbitration } from '../billing';
import { createNotifier, nightLedgerToPlainText } from '../notifier';
import { wechatReport } from '../notifier/wechat';

test('V2 逐项、校准和队内换算严格加回终分，面板样本按胜局新规则复算', () => {
  for (const snapshot of [scoringExample(), createSyntheticPanelSnapshot(), structuredClone(mock) as MatchSnapshot]) {
    for (const won of [true, false]) {
      snapshot.winningTeamId = won ? 100 : 200;
      for (const calibration of [undefined, { TOP: { scale: 1.12, offset: .04, baselines: { kda: 1.1 } } }]) {
        const scores = scoreMatch(snapshot, { allowStructuralPanelFallback: true, roleCalibration: calibration }).scores;
        assert.equal(scores.reduce((sum, p) => sum + Math.round(p.normalizedScore * 10), 0), 5000);
        for (const p of scores) {
          const e = explainScore(p);
          assert.ok(e);
          const { teamPoints, pointsPerUnit, calibrationPoints } = p.projection!;
          const raw = p.dimensions!.reduce((a, d) => a + d.contribution, 0);
          assert.ok(Math.abs((100 + raw * pointsPerUnit + teamPoints + calibrationPoints) - p.normalizedScore) < .100001);
          assert.equal(1000 + e.positive + e.negative + e.calibration + e.team, Math.round(p.normalizedScore * 10));
          assert.equal(e.items.reduce((n, i) => n + i.tenths, 0), e.positive + e.negative);
          assert.ok(e.items.every(i => (i.counted || i.tenths === 0) && (i.paired || !i.laneTenths)));
          assert.equal(new Set(e.items.map(i => i.key)).size, e.items.length);
          assert.ok(e.main.length <= 2);
          assert.deepEqual(scoreHighlights(p), e.main.map(i => i.label + ' ' + signed(i.tenths)));
          if (e.positive && e.negative) assert.ok(e.main[0]!.tenths > 0 && e.main[1]!.tenths < 0);
        }
      }
    }
  }
  const panel = scoreMatch(createSyntheticPanelSnapshot(), { allowStructuralPanelFallback: true });
  assert.deepEqual(panel.scores.map(p => p.normalizedScore), [79.2, 77.8, 114.5, 106.8, 121.7]);
  const previous = createSyntheticPanelSnapshot();
  previous.players[1]!.stats.deaths = 5;
  const replay = scoreMatch(previous, { allowStructuralPanelFallback: true });
  assert.deepEqual(replay.scores.map(p => p.normalizedScore), [77.8, 85.6, 112.4, 104.7, 119.5]);
});

test('反算面板基准单位，个人专长与同名基础项合并，缺失不当零分，旧卡不造明细', () => {
  const match = scoringExample();
  const scored = scoreMatch(match, { allowStructuralPanelFallback: true });
  const ad = scored.scores.find(p => p.role === 'BOTTOM')!;
  const e = explainScore(ad)!;
  const item = (key: string) => e.items.find(i => i.key === key)!;
  assert.equal(item('damageShare').dimensions.length, 2);
  assert.equal(metricReading(item('damageShare'), 'reference'), '25%');
  assert.equal(metricReading(item('tower'), 'reference'), '112');
  assert.equal(metricReading(item('kda'), 'reference'), '2.4');
  assert.equal(metricReading(item('survival'), 'reference'), '1.6');
  assert.equal(item('participation').paired, false);
  assert.equal(item('laneXp').counted, false);
  assert.equal(explainScore({ ...ad, roleKnown: false }), null);
  assert.deepEqual(scoreHighlights({ ...ad, projection: undefined }), []);
  assert.equal(explainScore({ ...ad, dimensions: [] }), null);
  assert.equal(signed(-0), '0.0');
});

test('未配 KOOK 时遵守自动复制开关，锁单和手动的微信内容一致', async () => {
  const snapshot = scoringExample();
  const config = AppConfigSchema.parse({});
  const scored = scoreMatch(snapshot, { allowStructuralPanelFallback: true });
  const draft = evaluateMatch({ matchId: 'demo', config, scored, won: true, consecutiveLossesBefore: 0 });
  assert.equal(draft.request, null);
  assert.equal(draft.lockedCard?.kind, 'carry');
  const card = resolveArbitration(draft, { kind: 'useDefault' });
  const copied: string[] = [];
  const notifier = createNotifier(config, {
    clipboard: { available: true, copy: async t => { copied.push(t); return true; } },
  });
  for (const copyToClipboard of [false, true]) {
    const r = await notifier.notifyVerdict(card, { copyToClipboard, wechatRound: 3 });
    assert.equal(r.clipboard.status, copyToClipboard ? 'copied' : 'skipped');
    assert.equal(r.manualCopyText, wechatReport(card, { round: 3 }));
  }
  assert.deepEqual(copied, [wechatReport(card, { round: 3 })]);
  assert.equal(card.totalPoolYuan, 7);
  assert.deepEqual(card.payments.map(p => p.amountYuan).sort(), [2, 5]);
  assert.ok(copied[0]!.includes('第3局'));
  assert.doesNotMatch(copied[0]!, /mock-player|playerId|undefined|NaN/);
});

test('全员填零时区分无赢家和未录入', () => {
  const text = nightLedgerToPlainText({
    sessionId: 'mock', wins: 1, losses: 0, totalPaidYuan: 0, biggestWinners: [], topPayers: [],
    players: [{ playerId: 'x', displayName: '甲', receivedFen: 0, paidYuan: 0 }],
  });
  assert.match(text, /最大赢家：暂无/);
  assert.doesNotMatch(text, /未录入/);
});
