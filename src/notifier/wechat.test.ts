import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateMatch, resolveArbitration } from '../billing';
import { scoreMatch } from '../scoring';
import { scoreHighlights } from '../scoring/explain';
import { AppConfigSchema, ROLES, type MatchSnapshot, type ScoredMatch } from '../shared';
import sample from '../shared/mock-match.json';
import { wechatBallot, wechatReport } from './wechat';

const nowMs = new Date(2026, 11, 12, 23, 57, 35).getTime();
function draft(values: number[], won = true, edit?: (scored: ScoredMatch) => void, losses = 0) {
  const scored: ScoredMatch = {
    scores: ROLES.map((role, i) => ({
      role, playerId: `secret-${i}`, displayName: ['小鱼', '小鱼', '白鲸', '小猫', '大熊'][i]!,
      normalizedScore: values[i]!, hasImmunity: false, isolatedDeathAtMs: null,
    })),
    highlights: [],
  };
  edit?.(scored);
  return evaluateMatch({
    matchId: 'test', config: AppConfigSchema.parse({ amounts: { heavyYuan: 8 } }),
    won, scored, consecutiveLossesBefore: losses, nowMs,
  });
}

test('微信短报区分同名的付款人与收款人，按人写总额、包数、限抢名单', () => {
  const d = draft([80, 126, 118, 108, 68]);
  const full = wechatReport(resolveArbitration(d, { kind: 'useDefault' }), { round: 3 });
  assert.match(full, /^第3局 · 胜局 · 共10元/);
  assert.match(full, /上单 小鱼 发2元（2个包），仅打野 小鱼、白鲸能抢/);
  assert.match(full, /大熊 发8元（2个包）/);
  assert.doesNotMatch(full, /secret-|undefined|NaN/);
  assert.doesNotMatch(full, /豁免|MVP|待定/);
  assert.equal(wechatBallot(d, 3), '本局无需投票');
});

test('模拟结果首行明确不发包，五个人的加扣分与桌面取自同一份明细', () => {
  const scored = scoreMatch(structuredClone(sample) as MatchSnapshot, { version: 'v2' });
  const card = resolveArbitration(draft([80, 126, 118, 108, 68]), { kind: 'useDefault' });
  for (const mode of ['replay', 'scenario'] as const) {
    const report = wechatReport(card, { mode });
    assert.match(report, /^【(离线复盘|演练) · 仅供参考，不发包】/);
    assert.match(report, /模拟共10元/);
    assert.doesNotMatch(report, /发\d+元/);
  }
  const report = wechatReport({ ...card, payments: [], totalPoolYuan: 0, scoreBoard: scored.scores });
  const rows = report.split('\n').slice(-5);
  assert.ok(scored.scores.some(p => scoreHighlights(p).length === 2));
  scored.scores.forEach((p, i) => {
    assert.ok(rows[i]!.includes(p.displayName));
    assert.ok(rows[i]!.includes(`${p.normalizedScore.toFixed(1)}分`));
    for (const term of scoreHighlights(p)) assert.ok(rows[i]!.includes(term));
  });
});

test('免单分别说明收款线、付款线、免死、证据不足、熔断，未知分路与胜负不代填', () => {
  assert.match(wechatReport(draft([115, 112, 109, 100, 64]).lockedCard!), /最高 115.0 分.*收款线/);
  assert.match(wechatReport(draft([122, 102, 95, 92, 89]).lockedCard!), /没人低于 85 分/);
  const immune = draft([122, 102, 100, 96, 80], true, s => { s.scores[4]!.hasImmunity = true; });
  assert.match(wechatReport(immune.lockedCard!), /大熊 80.0分 高光免死/);
  const unknown = draft([100, 100, 100, 100, 100], false, s => {
    s.resultKnown = false;
    s.billingEligibility = { eligible: false, roleConflict: true, reasons: ['分路冲突'] };
    s.scores[0]!.roleKnown = false;
  });
  const report = wechatReport(unknown.lockedCard!);
  assert.match(report, /胜负待核 · 0元免单\n证据不足，分路冲突/);
  assert.match(report, /分路待核 小鱼/);
  assert.match(wechatReport(draft([100, 100, 100, 100, 100], false, undefined, 2).lockedCard!), /连跪熔断/);
});

test('败局投票跨午夜沿用原截止时间', () => {
  const d = draft([78, 126, 118, 110, 68], false);
  const text = wechatBallot(d, 5);
  assert.match(text, /第5局.*待定.*先别发包/);
  assert.match(text, /00:02:35 截止/);
  assert.match(text, /大熊 不投票，其他 4 人/);
  assert.doesNotMatch(wechatBallot({ ...d, previewOnly: true }, 5), /待定/);
});

test('四票问询写明当事人、低分或脱节时间、未全票免单，复用高光免死后的安慰包人数', () => {
  const low = draft([79.9, 120.1, 100, 100, 100], false);
  const vote = wechatBallot(low, 2);
  assert.match(vote, /上单 小鱼 79\.9分\n低于 80 分/);
  assert.match(vote, /上单 小鱼 不投票.*其他 4 人/);
  assert.match(vote, /4\/4 全票.*共5元.*未全票.*0 元免单/);
  assert.match(vote, /5元（4个包）/);
  const offset = draft([95, 125, 90, 90, 100], false, s => {
    s.scores[1]!.isolatedDeathAtMs = 1_880_000;
    s.scores[4]!.hasImmunity = true;
  });
  const approved = resolveArbitration(offset, { kind: 'unanimousApproval' });
  const ballot = wechatBallot(offset, 3);
  assert.match(ballot, /31:20 孤身脱节阵亡/);
  assert.ok(ballot.includes(`安慰包，共${approved.totalPoolYuan}元`));
  assert.match(ballot, /大熊 高光免死，仍需投票/);
  assert.doesNotMatch(ballot, /大熊 拟发/);
  for (const p of approved.payments) assert.ok(ballot.includes(p.payer.displayName));
  assert.match(wechatReport(resolveArbitration(offset, { kind: 'useDefault' }, { timedOut: true })), /未获 4\/4 全票/);
});

test('全票后也不产生付款时，问询说明是本档零元还是四人免死', () => {
  const low = draft([79.9, 120.1, 100, 100, 100], false);
  low.config.amounts.atonementYuan = 0;
  assert.match(wechatBallot(low, 1), /即使全票也不发包（本档为 0 元）/);
  const protectedTeam = draft([95, 125, 90, 90, 100], false, s => {
    s.scores[1]!.isolatedDeathAtMs = 1_880_000;
    s.scores.forEach((p, i) => { p.hasImmunity = i !== 1; });
  });
  assert.match(wechatBallot(protectedTeam, 1), /即使全票也不发包（四人均免死）/);
  const approved = resolveArbitration(protectedTeam, { kind: 'unanimousApproval' });
  assert.match(wechatReport(approved), /0元免单.*\n.*四名队友均高光免死/);
});

test('两名同名同金额付款人按分路发包，账单直接锁定', () => {
  const d = draft([84, 80, 132, 104, 100]);
  assert.equal(d.request, null);
  const card = d.lockedCard!;
  assert.deepEqual(card.payments.map(p => p.payer.displayName), ['上单 小鱼', '打野 小鱼']);
  assert.equal(card.totalPoolYuan, 4);
  assert.match(wechatReport(card), /上单 小鱼 发2元.*\n打野 小鱼 发2元/);
});

test('自定义零元档不发包，所有付款均为零时直接免单', () => {
  const withZeroLight = (values: number[]) => evaluateMatch({
    matchId: 'test', config: AppConfigSchema.parse({ amounts: { lightYuan: 0 } }),
    won: true, scored: draft(values).scored, consecutiveLossesBefore: 0, nowMs,
  });
  const mixed = withZeroLight([80, 78, 132, 110, 100]);
  assert.equal(mixed.request, null);
  assert.deepEqual(mixed.lockedCard!.payments.map(p => p.payer.playerId), ['secret-1']);
  const zero = withZeroLight([84, 80, 132, 104, 100]);
  assert.equal(zero.request, null);
  assert.match(wechatReport(zero.lockedCard!), /0元免单\n.*档位为 0 元/);
});
