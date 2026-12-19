import assert from 'node:assert/strict';
import { test } from 'node:test';
import sample from '../shared/mock-match.json';
import { scoreMatch } from '../scoring';
import { compareMvp } from './rules';
import { scoreBand } from './bands';
import {
  AppConfigSchema,
  ROLES,
  type MatchPlayerRef,
  type MatchSnapshot,
  type PlayerScore,
  type ScoredMatch,
} from '../shared';
import {
  ARBITRATION_TIMEOUT_MS,
  evaluateMatch,
  resolveArbitration,
  summarizeNightLedger,
} from './index';

const defaultConfig = AppConfigSchema.parse({});

const PLAYERS: MatchPlayerRef[] = [
  { playerId: 'p1', displayName: '上单' },
  { playerId: 'p2', displayName: '打野' },
  { playerId: 'p3', displayName: '中单' },
  { playerId: 'p4', displayName: 'AD' },
  { playerId: 'p5', displayName: '辅助' },
];

function makeScored(
  rawScores: number[],
  extra: Partial<Record<number, Pick<PlayerScore, 'hasImmunity' | 'isolatedDeathAtMs'>>> = {},
): ScoredMatch {
  return {
    scores: ROLES.map((role, index) => ({
      ...PLAYERS[index]!,
      role,
      normalizedScore: rawScores[index] ?? 100,
      hasImmunity: extra[index]?.hasImmunity ?? false,
      isolatedDeathAtMs: extra[index]?.isolatedDeathAtMs ?? null,
    })),
    highlights: [],
  };
}

test('铁律 2（缺一侧即归零）：胜局只有 >115 或只有 <85 一律全员 0 元免单', () => {
  const onlyHigh = evaluateMatch({
    matchId: 'm1',
    won: true,
    scored: makeScored([122, 102, 95, 92, 89]),
    config: defaultConfig,
    consecutiveLossesBefore: 0,
  });
  assert.equal(onlyHigh.kind, 'peaceful');
  assert.equal(onlyHigh.request, null);
  assert.equal(onlyHigh.lockedCard?.totalPoolYuan, 0);
  assert.deepEqual(onlyHigh.lockedCard?.payments, []);

  const onlyLow = evaluateMatch({
    matchId: 'm2',
    won: true,
    scored: makeScored([114, 112, 110, 100, 64]),
    config: defaultConfig,
    consecutiveLossesBefore: 0,
  });
  assert.equal(onlyLow.kind, 'peaceful');
  assert.equal(onlyLow.lockedCard?.totalPoolYuan, 0);
});

test('带飞局固定两档直接锁单，旧开关及过期请求不能改变账单', () => {
  const now = 1_000_000;
  const draft = evaluateMatch({
    matchId: 'm3',
    won: true,
    // p2(126) & p3(118) 收款；p1(80) 微躺 2 元，p5(68) 突破口 5 元
    scored: makeScored([80, 126, 118, 108, 68]),
    config: AppConfigSchema.parse({ features: { mvpExemption: true } }),
    consecutiveLossesBefore: 2,
    nowMs: now,
  });
  assert.equal(draft.kind, 'carry');
  assert.equal(draft.nextConsecutiveLosses, 0); // 胜局重置连败
  assert.equal(draft.deadlineMs, null);
  assert.equal(draft.request, null);
  assert.ok(draft.lockedCard);
  assert.equal(draft.lockedCard.totalPoolYuan, 7);
  assert.deepEqual(draft.lockedCard.payments.map(p => [p.payer.playerId, p.amountYuan, p.packetCount]),
    [['p1', 2, 2], ['p5', 5, 2]]);
  assert.doesNotMatch(draft.lockedCard.summary, /豁免|仲裁/);
  assert.equal(resolveArbitration(draft, { kind: 'useDefault' }, { timedOut: true }), draft.lockedCard);
  // @ts-expect-error A legacy client cannot change the fixed bill.
  assert.equal(resolveArbitration(draft, { kind: 'exemptPlayer', playerId: 'p5' }), draft.lockedCard);

  const singlePayerDraft = evaluateMatch({
    matchId: 'm4',
    won: true,
    scored: makeScored([125, 105, 100, 95, 75]),
    config: defaultConfig,
    consecutiveLossesBefore: 0,
    nowMs: now,
  });
  assert.equal(singlePayerDraft.request, null);
  assert.equal(singlePayerDraft.lockedCard?.totalPoolYuan, 5);
  assert.equal(singlePayerDraft.lockedCard?.payments[0]?.payer.playerId, 'p5');
});

test('高光免死金牌保底安全区：胜局不付款、败局不当战犯', () => {
  const winImmune = evaluateMatch({
    matchId: 'm5',
    won: true,
    scored: makeScored([122, 108, 102, 100, 68], { 4: { hasImmunity: true, isolatedDeathAtMs: null } }),
    config: defaultConfig,
    consecutiveLossesBefore: 0,
  });
  // 唯一 <85 分玩家有免死金牌 → 付款侧为空 → 缺一侧归零
  assert.equal(winImmune.kind, 'peaceful');
  assert.equal(winImmune.lockedCard?.totalPoolYuan, 0);

  const lossImmune = evaluateMatch({
    matchId: 'm6',
    won: false,
    scored: makeScored([108, 106, 104, 118, 64], { 4: { hasImmunity: true, isolatedDeathAtMs: 1_900_000 } }),
    config: defaultConfig,
    consecutiveLossesBefore: 0,
  });
  assert.equal(lossImmune.kind, 'effort');
  assert.equal(lossImmune.lockedCard?.totalPoolYuan, 0);
});

test('败局优先级铁律：全场 <80 突破口优先于 >115 C 位孤身脱节，每局最多 1 次表决', () => {
  const now = 2_000_000;
  const draft = evaluateMatch({
    matchId: 'm7',
    won: false,
    scored: makeScored([104, 102, 124, 91, 79], {
      2: { hasImmunity: false, isolatedDeathAtMs: 1_900_000 },
    }),
    config: defaultConfig,
    consecutiveLossesBefore: 0,
    nowMs: now,
  });
  assert.equal(draft.kind, 'atonement');
  assert.deepEqual(draft.request, {
    kind: 'unanimousVote',
    verdict: 'atonement',
    subject: { playerId: 'p5', displayName: '辅助' },
  });

  // 4/4 全票通过 → 5 元 4 包
  const approved = resolveArbitration(draft, { kind: 'unanimousApproval' }, { nowMs: now + 60_000 });
  assert.equal(approved.totalPoolYuan, 5);
  assert.equal(approved.payments.length, 1);
  assert.equal(approved.payments[0]!.packetCount, 4);

  // 铁律 4：5 分钟超时一律 0 元
  const expired = resolveArbitration(
    draft,
    { kind: 'unanimousApproval' },
    { nowMs: now + ARBITRATION_TIMEOUT_MS },
  );
  assert.equal(expired.totalPoolYuan, 0);
  assert.deepEqual(expired.payments, []);
});

test('功过相抵局：无 <80 突破口但 >115 C 位孤身脱节，全票通过后其余 4 人各 1 元安慰包', () => {
  const draft = evaluateMatch({
    matchId: 'm8',
    won: false,
    scored: makeScored([96, 102, 120, 92, 90], {
      2: { hasImmunity: false, isolatedDeathAtMs: 1_880_000 },
    }),
    config: defaultConfig,
    consecutiveLossesBefore: 1,
    nowMs: 1000,
  });
  assert.equal(draft.kind, 'offset');
  assert.equal(draft.nextConsecutiveLosses, 2);

  const approved = resolveArbitration(draft, { kind: 'unanimousApproval' }, { nowMs: 20_000 });
  assert.equal(approved.totalPoolYuan, 4);
  assert.equal(approved.payments.length, 4);
  assert.ok(approved.payments.every((p) => p.amountYuan === 1 && p.packetCount === 1 && p.eligibleRecipients[0]!.playerId === 'p3'));

  const denied = resolveArbitration(draft, { kind: 'useDefault' }, { nowMs: 20_000 });
  assert.equal(denied.totalPoolYuan, 0);
});

test('3 连跪熔断：第 3 场连败自动免单不表决，赢下 1 场后自动恢复', () => {
  const fused = evaluateMatch({
    matchId: 'm9',
    won: false,
    scored: makeScored([110, 110, 110, 110, 60]),
    config: defaultConfig,
    consecutiveLossesBefore: 2,
  });
  assert.equal(fused.kind, 'fuse');
  assert.equal(fused.request, null);
  assert.equal(fused.lockedCard?.totalPoolYuan, 0);
  assert.ok(fused.lockedCard?.summary.includes('连跪熔断生效，本局免单'));
  assert.equal(fused.nextConsecutiveLosses, 3);

  // 赢 1 局后连败清零
  const wonRound = evaluateMatch({
    matchId: 'm10',
    won: true,
    scored: makeScored([100, 100, 100, 100, 100]),
    config: defaultConfig,
    consecutiveLossesBefore: 3,
  });
  assert.equal(wonRound.nextConsecutiveLosses, 0);
});

test('当晚总账单：统计胜负、头号慈善家、实际到账最大赢家与一人多号归并', () => {
  const card1 = resolveArbitration(
    evaluateMatch({
      matchId: 'g1',
      won: true,
      scored: makeScored([80, 126, 118, 108, 68]),
      config: defaultConfig,
      consecutiveLossesBefore: 0,
      nowMs: 1000,
    }),
    { kind: 'useDefault' },
    { nowMs: 2000 },
  );
  // 第二局 p5 换小号 p5_smurf，同样归属 KOOK 用户 kook-5
  const smurfCard = {
    ...card1,
    matchId: 'g2',
    won: false,
    payments: [
      {
        payer: { playerId: 'p5_smurf', displayName: '辅助小号' },
        eligibleRecipients: PLAYERS.slice(0, 4),
        amountYuan: 5,
        packetCount: 4,
      },
    ],
    totalPoolYuan: 5,
  };

  // 未全员上报到账时，biggestWinners 必须为空
  const partialLedger = summarizeNightLedger({
    sessionId: 'night-01',
    players: PLAYERS,
    cards: [card1, smurfCard],
    receiptsFenByPlayerId: { p2: 650 },
    identityByPlayerId: { p5: 'kook-5', p5_smurf: 'kook-5' },
    displayNameByIdentity: { 'kook-5': '老五' },
  });
  assert.equal(partialLedger.wins, 1);
  assert.equal(partialLedger.losses, 1);
  assert.equal(partialLedger.totalPaidYuan, 12);
  assert.deepEqual(partialLedger.biggestWinners, []);
  assert.deepEqual(partialLedger.topPayers, [{ playerId: 'kook-5', displayName: '老五' }]);
  assert.equal(partialLedger.players.find((p) => p.playerId === 'kook-5')?.paidYuan, 10);

  // 全员上报到账后，支持并列最大赢家
  const fullLedger = summarizeNightLedger({
    sessionId: 'night-01',
    players: PLAYERS,
    cards: [card1, smurfCard],
    receiptsFenByPlayerId: { p1: 100, p2: 450, p3: 450, p4: 200, p5: 0 },
    identityByPlayerId: { p5: 'kook-5', p5_smurf: 'kook-5' },
    displayNameByIdentity: { 'kook-5': '老五' },
  });
  assert.deepEqual(
    fullLedger.biggestWinners.map((w) => w.playerId),
    ['p2', 'p3'],
  );
});

test('固定档位精确覆盖 79.9、80.0、84.9、85.0、115.0、115.1', () => {
  const score = (scores: number[]) => evaluateMatch({
    matchId: 'boundary', won: true, scored: makeScored(scores),
    config: defaultConfig, consecutiveLossesBefore: 0,
  });
  const draft = score([79.9, 80, 84.9, 85, 115.1]);
  const card = resolveArbitration(draft, { kind: 'useDefault' });
  assert.deepEqual(card.payments.map((p) => [p.payer.playerId, p.amountYuan]),
    [['p1', 5], ['p2', 2], ['p3', 2]]);
  assert.ok(card.payments.every((p) => p.eligibleRecipients[0]!.playerId === 'p5'));
  const noReceiver = score([79.9, 80, 84.9, 85, 115]).lockedCard!;
  assert.equal(noReceiver.totalPoolYuan, 0);
  assert.match(noReceiver.summary, /79\.9 进突破口线/);
  assert.match(noReceiver.summary, /80\.0 进微躺线/);
  assert.match(noReceiver.summary, /115\.0 未越过/);
  assert.deepEqual([69.9, 70, 79.9, 80, 84.9, 85, 115, 115.1].map(n => scoreBand(n).label),
    ['突破口', '突破口', '突破口', '微躺', '微躺', '安全区', '安全区', '大腿']);
});

test('败局 79.9 进入公审，80.0 不进。多名低分只审未免死的最低分，熔断优先', () => {
  const loss = (first: number, second: number, immune = false, streak = 0) => evaluateMatch({
    matchId: 'loss-boundary', won: false, config: defaultConfig, nowMs: 0, consecutiveLossesBefore: streak,
    scored: makeScored([first, second, 110, 110, 280 - first - second], {
      0: { hasImmunity: immune, isolatedDeathAtMs: null },
    }),
  });
  const effort = loss(80, 84.9);
  assert.equal(effort.kind, 'effort');
  assert.match(effort.lockedCard!.summary, /低于 80 分/);
  const disputed = loss(79.9, 80);
  assert.equal(disputed.request?.subject.playerId, 'p1');
  assert.equal(disputed.lockedCard, null);
  assert.equal(resolveArbitration(disputed, { kind: 'useDefault' }, { nowMs: 1 }).totalPoolYuan, 0);
  assert.equal(resolveArbitration(disputed, { kind: 'unanimousApproval' }, { nowMs: 1 }).totalPoolYuan, 5);
  assert.equal(loss(79.9, 79).request?.subject.playerId, 'p2');
  assert.equal(loss(75, 79, true).request?.subject.playerId, 'p2');
  assert.equal(loss(75, 80, true).kind, 'effort');
  assert.equal(loss(79.9, 80, false, 2).kind, 'fuse');
});

test('同分 MVP 与公审当事人按绝对表现、证据覆盖、稳定 ID 排序', () => {
  const scored = makeScored([122, 122, 122, 62, 72]);
  const settle = (won: boolean) => evaluateMatch({
    matchId: 'ties', won, scored, config: defaultConfig, consecutiveLossesBefore: 0,
  });
  Object.assign(scored.scores[0]!, { absoluteScore: 68, evidenceCoverage: 1 });
  Object.assign(scored.scores[1]!, { absoluteScore: 76, evidenceCoverage: .87 });
  Object.assign(scored.scores[2]!, { absoluteScore: 76, evidenceCoverage: .95 });
  assert.equal([...scored.scores].sort(compareMvp)[0]?.playerId, 'p3');
  assert.equal(settle(true).request, null);
  scored.scores[1]!.evidenceCoverage = .95;
  scored.scores.reverse();
  assert.equal([...scored.scores].sort(compareMvp)[0]?.playerId, 'p2');
  assert.equal(settle(true).lockedCard?.totalPoolYuan, 10);
  const fourth = scored.scores.find((p) => p.playerId === 'p4')!;
  const fifth = scored.scores.find((p) => p.playerId === 'p5')!;
  Object.assign(fourth, { absoluteScore: 30, evidenceCoverage: .85 });
  Object.assign(fifth, { normalizedScore: 62, absoluteScore: 26, evidenceCoverage: .88 });
  assert.equal(settle(false).subject?.playerId, 'p5');
  fifth.absoluteScore = 30;
  assert.equal(settle(false).subject?.playerId, 'p5');
  fifth.evidenceCoverage = .85;
  assert.equal(settle(false).subject?.playerId, 'p4');
});

test('证据不足先锁 0 元复盘卡并保留评分，最终卡无法用仲裁覆写', () => {
  const scored = makeScored([122, 120, 110, 62, 86]);
  scored.algorithmVersion = 'v2';
  scored.billingEligibility = { eligible: false, roleConflict: true, reasons: ['分路证据冲突'] };
  const draft = evaluateMatch({
    matchId: 'gate', won: false, scored, config: defaultConfig, consecutiveLossesBefore: 2,
  });
  assert.equal(draft.request, null);
  assert.equal(draft.nextConsecutiveLosses, 3);
  assert.equal(draft.lockedCard?.title, '证据不足 · 0 元免单');
  assert.equal(draft.lockedCard?.evidenceNotice, '分路证据冲突');
  assert.equal(draft.lockedCard?.scoreBoard?.length, 5);
  assert.equal(resolveArbitration(draft, { kind: 'unanimousApproval' }).totalPoolYuan, 0);
});

test('功过相抵：时间轴落后抢龙免付，保留四票，其他人不补差，关闭免死后恢复四人付款', () => {
  const rated = scoreMatch(structuredClone(sample) as MatchSnapshot, { version: 'v2' });
  const jungle = rated.scores.find((p) => p.role === 'JUNGLE')!;
  assert.ok(jungle.hasImmunity);
  const scored = {
    highlights: rated.highlights,
    scores: rated.scores.map((player) => ({
      ...player, normalizedScore: player.role === 'MIDDLE' ? 120 : 95,
      isolatedDeathAtMs: player.role === 'MIDDLE' ? 1_880_000 : null,
    })),
  };
  for (const highlightImmunity of [true, false]) {
    const draft = evaluateMatch({
      matchId: 'steal', won: false, scored, consecutiveLossesBefore: 0, nowMs: 0,
      config: {
        features: { ...defaultConfig.features, highlightImmunity },
        amounts: { ...defaultConfig.amounts, consolationPerPlayerYuan: 2 },
      },
    });
    assert.equal(draft.kind, 'offset');
    assert.equal(draft.request?.kind, 'unanimousVote');
    const card = resolveArbitration(draft, { kind: 'unanimousApproval' }, { nowMs: 50 });
    assert.equal(card.totalPoolYuan, highlightImmunity ? 6 : 8);
    assert.equal(card.scoreBoard?.find((p) => p.playerId === jungle.playerId)?.hasImmunity, highlightImmunity);
    assert.equal(card.highlights.some((h) => h.description.includes('触发高光免死金牌')), highlightImmunity);
    assert.ok(card.highlights.some((h) => h.description.includes('抢下大龙')));
    assert.equal(jungle.hasImmunity, true);
    assert.equal(card.payments.some((p) => p.payer.playerId === jungle.playerId), !highlightImmunity);
    assert.ok(card.payments.every((p) => p.amountYuan === 2 && p.eligibleRecipients[0]?.playerId === draft.subject?.playerId));
    assert.match(card.summary, highlightImmunity ? /1 人高光免死，3 人各发 2 元/ : /4 人各发 2 元/);
    assert.equal(resolveArbitration(draft, { kind: 'unanimousApproval' }, { nowMs: ARBITRATION_TIMEOUT_MS }).totalPoolYuan, 0);
  }
});

test('功过相抵：四人全免或安慰包为零，表决通过也不生成付款指令', () => {
  for (const amount of [0, 1]) {
    const scored = makeScored([120, 95, 95, 95, 95]);
    scored.scores[0]!.isolatedDeathAtMs = 1_880_000;
    for (const player of scored.scores.slice(1)) player.hasImmunity = amount > 0;
    const draft = evaluateMatch({
      matchId: 'zero', won: false, scored, consecutiveLossesBefore: 0, nowMs: 0,
      config: { ...defaultConfig, amounts: { ...defaultConfig.amounts, consolationPerPlayerYuan: amount } },
    });
    assert.equal(draft.request?.kind, 'unanimousVote');
    const card = resolveArbitration(draft, { kind: 'unanimousApproval' }, { nowMs: 50 });
    assert.equal(card.totalPoolYuan, 0);
    assert.deepEqual(card.payments, []);
    assert.match(card.summary, amount ? /均高光免死/ : /额度为 0 元/);
  }
});
