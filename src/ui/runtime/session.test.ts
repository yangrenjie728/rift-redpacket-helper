import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NightSettings, DEFAULT_KOOK } from '../components/NightSettings';
import { ArbitrationCard, formatArbitrationClock, ScoreBoard, VerdictSummary } from '../components/RoundView';
import { RoundActions } from '../components/MatchControls';
import { RolePicker } from '../components/RolePicker';
import { chooseRole, completeLineup, rolesChanged } from './role-review';
import { NightBill, parseReceiptDraft, receiptDraftState } from '../components/NightBill';
import { createSyntheticPanelSnapshot } from '../../../fixtures/panel-only-sample';
import { createMatchExport, mergeReplayFiles, parseReplayFile, readReplayFiles } from './match-files';
import { clearLocalHistory, readLocalHistory, rememberLocalMatch, setHistoryEnabled } from './local-history';
import { historyEntries } from '../components/History';
import sample from '../../shared/mock-match.json';
import { scoringExample } from '../mock/example';
import { explainScore } from '../../scoring/explain';
import { wechatReport } from '../../notifier/wechat';
import { AppConfigSchema, ROLES, type MatchSnapshot, type ScoredMatch } from '../../shared';
import {
  authorizeHostDecision,
  applyRoundSettings,
  asJsonReplay,
  canSupplementLiveMatch,
  finalizeActiveRound,
  isRoundArbitrating,
  votingForGateway,
  type ActiveRound,
  type LockedRoundRecord,
  buildSessionNightLedger,
  createRuntimeVotingSession,
  hostCanDecide,
  recordableRound,
  createRuntimeNotifier,
  createRuntimeOpeningSession,
  createSessionNotifiers,
  createSessionOpeningCards,
  updateReceiptForIdentity,
  processMatchSnapshot,
} from './session';
import { evaluateMatch, resolveArbitration, type BillingDraft } from '../../billing';
import { buildVerdictCardMessage, verdictToPlainText, type FetchLike } from '../../notifier';

function roleFixture() {
  const snapshot: MatchSnapshot = createSyntheticPanelSnapshot();
  const roles = Object.fromEntries(snapshot.players.map((p, i) => [p.playerId, ROLES[i % 5]!]));
  const params = { snapshot, config: AppConfigSchema.parse({}), consecutiveLossesBefore: 0, nowMs: 0 };
  return { snapshot, roles, params };
}

test('本机往局仅保存最近十局脱敏试算，清除不动配置，重启不能据此记账', () => {
  const data = new Map<string,string>([['settings', 'keep']]);
  const storage = {
    setItem(key: string, value: string) { data.set(key, value); },
    getItem(key: string) { return data.get(key) ?? null; },
    removeItem(key: string) { data.delete(key); },
  };
  const { snapshot, params } = roleFixture();
  snapshot.players[0]!.displayName = 'never-save-name';
  snapshot.players[2]!.champion = 'never-save-identity';
  snapshot.matchId = 'never-save-game-id';
  const before = Date.parse(snapshot.endedAt);
  for (let i = 0; i < 12; ++i) {
    snapshot.endedAt = new Date(before + i * 3600_000).toISOString();
    assert.equal(rememberLocalMatch(snapshot, storage), true);
  }
  assert.ok(rememberLocalMatch(snapshot, storage));
  assert.doesNotMatch(JSON.stringify([...data.values()]), /never-save|synthetic-|localVerifiedCapture|panelOnlyTrusted/);
  const list = readLocalHistory(storage);
  assert.equal(list.length, 10);
  const [latest] = historyEntries([], list);
  assert.equal(latest!.ended, Date.parse(snapshot.endedAt));
  const stored = latest!.snapshot!;
  assert.equal(stored.origin, 'json-import');
  assert.equal(stored.anonymized, true);
  assert.equal(stored.premadeVerified, false);
  assert.equal(processMatchSnapshot({ ...params, snapshot: stored }).ok, false);
  assert.equal(processMatchSnapshot({ ...params, snapshot: stored, mode: 'replay' }).ok, true);
  assert.equal(rememberLocalMatch(stored, storage), false);
  assert.ok(setHistoryEnabled(false, storage));
  assert.equal(rememberLocalMatch(snapshot, storage), false);
  assert.ok(clearLocalHistory(storage));
  assert.deepEqual(readLocalHistory(storage), []);
  assert.equal(data.get('settings'), 'keep');
  assert.ok(setHistoryEnabled(true, storage));
  assert.equal(rememberLocalMatch(snapshot, { ...storage, setItem() { throw Error('quota'); } }), false);
  assert.deepEqual(readLocalHistory({ ...storage, getItem() { return 'malformed'; } }), []);
});

test('正式复核只在同队互换，未分配选手接手位置后仍需补齐双方，恢复原位不重置调整', () => {
  const { snapshot, roles } = roleFixture();
  const [top, , mid, , , enemy] = snapshot.players;
  const swap = chooseRole(snapshot, roles, top!, 'MIDDLE');
  assert.equal(swap[top!.playerId], 'MIDDLE');
  assert.equal(swap[mid!.playerId], 'TOP');
  assert.equal(swap[enemy!.playerId], 'TOP');
  assert.equal(roles[top!.playerId], 'TOP');
  assert.ok(completeLineup(snapshot, swap));
  assert.ok(rolesChanged(snapshot, undefined, swap));
  assert.equal(rolesChanged(snapshot, { snapshot, roles: swap }, swap), false);
  assert.equal(rolesChanged(snapshot, undefined, chooseRole(snapshot, swap, mid!, 'MIDDLE')), false);
  const partial = chooseRole(snapshot, chooseRole(snapshot, roles, top!), top!, 'MIDDLE');
  assert.equal(partial[mid!.playerId], undefined);
  assert.equal(completeLineup(snapshot, partial), false);
  const render = (values: typeof partial) => renderToStaticMarkup(createElement(RolePicker, {
    snapshot, roles: values, clearReviews: false, onChange() {}, onApply() {}, onCancel() {},
  }));
  assert.equal(render(partial).match(/<select /g)?.length, 10);
  assert.match(render(partial), /还缺上单/);
  assert.match(render(partial), /disabled="">确认分路并重算/);
  assert.doesNotMatch(render(swap), /disabled="">确认分路并重算/);
  enemy!.participantId = top!.participantId;
  assert.equal(completeLineup(snapshot, swap), false);
});

test('双方任一队位置未齐时隐藏所有估分，房主确认后用同一局十人实际对位重算', () => {
  const { snapshot, roles, params } = roleFixture();
  const expected = processMatchSnapshot(params);
  assert.ok(expected.ok);
  for (const p of snapshot.players.filter(p => p.teamId !== snapshot.ourTeamId)) {
    p.role = null;
    p.roleSource = 'unknown';
  }
  const before = structuredClone(snapshot);
  const pending = processMatchSnapshot(params);
  assert.ok(pending.ok);
  const card = pending.draft.lockedCard!;
  assert.equal(card.roleConflict, true);
  assert.equal(card.totalPoolYuan, 0);
  const board = renderToStaticMarkup(createElement(ScoreBoard, { snapshot, scored: pending.scored, onEditRoles() {} }));
  assert.match(board, />确认分路</);
  assert.equal(board.match(/<b>—<\/b>/g)?.length, 5);
  for (const report of [board, wechatReport(card), verdictToPlainText(card), JSON.stringify(buildVerdictCardMessage(card))]) {
    for (const p of pending.scored.scores) assert.ok(!report.includes(p.normalizedScore.toFixed(1)));
    assert.doesNotMatch(report, /五人评分与依据|五人评分 · 只列主要加扣项/);
  }
  const fixed = processMatchSnapshot({ ...params, confirmedRoles: { snapshot, roles } });
  assert.ok(fixed.ok);
  assert.equal(fixed.scored.billingEligibility?.roleConflict, false);
  assert.deepEqual(fixed.scored.scores, expected.scored.scores);
  assert.equal(fixed.draft.lockedCard?.totalPoolYuan, 10);
  assert.match(fixed.draft.lockedCard?.panelNote ?? '', /已确认双方分路/);
  assert.deepEqual(snapshot, before);
  const props = { snapshot, scored: fixed.scored, card: fixed.draft.lockedCard! };
  assert.doesNotMatch(renderToStaticMarkup(createElement(ScoreBoard, props)), /调整分路|校正分路试算/);
  assert.match(renderToStaticMarkup(createElement(ScoreBoard, { ...props, onEditRoles() {} })), /调整分路/);
});

test('频繁阵亡的扣分和自动分上限在桌面、微信及 KOOK 一致，分路待确认时全部隐藏', () => {
  const { snapshot, params } = roleFixture();
  const support = snapshot.players[4]!;
  support.champion = 'Lux';
  support.stats.deaths = 16;
  const reports = () => {
    const match = processMatchSnapshot(params);
    assert.ok(match.ok);
    const card = match.draft.lockedCard!;
    const board = renderToStaticMarkup(createElement(ScoreBoard, { snapshot, scored: match.scored }));
    return [board, wechatReport(card), verdictToPlainText(card), JSON.stringify(buildVerdictCardMessage(card))];
  };
  const [board, ...messages] = reports();
  assert.match(board!, /自动分≤115/);
  assert.match(board!, /递进扣分/);
  for (const message of messages) assert.match(message, /频繁阵亡 -.*自动分上限 115/);
  for (const p of snapshot.players.filter(p => p.teamId !== snapshot.ourTeamId)) {
    p.role = null;
    p.roleSource = 'unknown';
  }
  for (const message of reports()) assert.doesNotMatch(message, /频繁阵亡|自动分上限|自动分≤115|递进扣分/);
});

test('正式分路确认只绑定当前核实过的五排快照，拒绝跨局、重复、导入和试算覆盖', () => {
  const { snapshot, roles, params } = roleFixture();
  const top = snapshot.players[0]!.playerId;
  const confirmedRoles = { snapshot, roles };
  assert.equal(processMatchSnapshot({ ...params, roleOverrides: roles }).ok, false);
  assert.equal(processMatchSnapshot({ ...params, mode: 'replay', confirmedRoles }).ok, false);
  assert.equal(processMatchSnapshot({ ...params, snapshot: structuredClone(snapshot), confirmedRoles }).ok, false);
  for (const invalid of [{}, { ...roles, [top]: 'MIDDLE' as const }, { ...roles, extra: 'TOP' as const }]) {
    assert.equal(processMatchSnapshot({ ...params, confirmedRoles: { snapshot, roles: invalid } }).ok, false);
  }
  for (const changes of [{ premadeVerified: false }, { origin: 'json-import' as const }, { anonymized: true },
    { demonstration: true }, { origin: 'lcu-history' as const }, { players: snapshot.players.slice(1) }]) {
    const other = { ...snapshot, ...changes };
    assert.equal(processMatchSnapshot({ ...params, snapshot: other, confirmedRoles: { snapshot: other, roles } }).ok, false);
  }
  snapshot.players[6]!.participantIdKnown = false;
  const result = processMatchSnapshot({ ...params, confirmedRoles });
  assert.ok(!result.ok || result.draft.lockedCard?.totalPoolYuan === 0);
});

function liveArbitrationSnapshot(): MatchSnapshot {
  const snapshot = structuredClone(sample) as MatchSnapshot;
  Object.assign(snapshot.players[2]!.stats, {
    kills: 0, deaths: 12, assists: 0, damageToChampions: 2000, goldEarned: 7000,
  });
  return snapshot;
}

test('复核给单人修正，替换和撤销均从自动分出发，重算付款档位，保留逐项明细', () => {
  const snapshot = scoringExample();
  const playerId = snapshot.players[0]!.playerId;
  const reason = '先手控制保住双核';
  const trial = (delta?: number, text = reason) => {
    const result = processMatchSnapshot({ snapshot, mode: 'replay', config: AppConfigSchema.parse({}),
      consecutiveLossesBefore: 0, reviews: delta === undefined ? undefined : new Map([[playerId, { delta, reason: text }]]) });
    assert.ok(result.ok);
    return result;
  };
  const original = trial();
  const first = original.scored.scores[0]!;
  const better = trial(15);
  const worse = trial(-15);
  const changed = better.scored.scores[0]!;
  assert.equal(changed.normalizedScore, first.normalizedScore + 15);
  assert.deepEqual(explainScore(changed), explainScore(first));
  assert.deepEqual(better.scored.scores.slice(1), original.scored.scores.slice(1));
  assert.ok(!better.draft.lockedCard!.payments.some(p => p.payer.playerId === playerId));
  assert.equal(worse.draft.lockedCard!.payments.find(p => p.payer.playerId === playerId)?.amountYuan, 5);
  const html = renderToStaticMarkup(createElement(ScoreBoard, { scored: better.scored, snapshot }));
  assert.ok(html.includes(reason) && html.includes('+15.0'));
  const report = wechatReport(better.draft.lockedCard!, { mode: 'replay' });
  assert.ok(report.includes('AI 复核 +15.0') && !report.includes(reason));
  for (const invalid of [-16, 16, 1.5, NaN, Infinity]) assert.deepEqual(trial(invalid).scored, original.scored);
  assert.deepEqual(trial(5, ' ').scored, original.scored);
  assert.deepEqual(trial(5, '字'.repeat(161)).scored, original.scored);
  assert.deepEqual(trial().scored, original.scored);
});

test('导入的伪造修正不生效，复核不能绕过五排、身份与证据校验', () => {
  const snapshot = liveArbitrationSnapshot();
  const player = snapshot.players[0]!;
  const review = { delta: 12, reason: '主动掩护队友撤退' };
  const params = { snapshot, config: AppConfigSchema.parse({}), consecutiveLossesBefore: 0 };
  const base = processMatchSnapshot(params);
  assert.ok(base.ok);
  Object.assign(player, { review });
  const reviews = new Map([[player.playerId, review], ['unknown-person', review]]);
  Object.assign(snapshot, { reviews });
  const fresh = processMatchSnapshot(params);
  assert.ok(fresh.ok);
  assert.deepEqual(fresh.scored, base.scored);
  assert.equal(processMatchSnapshot({ ...params, snapshot: asJsonReplay(snapshot), reviews }).ok, false);
  player.participantIdKnown = false;
  const revised = processMatchSnapshot({ ...params, reviews });
  assert.ok(revised.ok);
  assert.equal(revised.scored.scores.filter(s => s.review).length, 1);
  assert.equal(revised.scored.billingEligibility?.eligible, false);
  assert.deepEqual(revised.draft.lockedCard?.payments, []);
});

test('端到端联调：mock-match 经过 T02 过滤 → T03 评分脱节判定 → T04 账单 → T05/T05C 通知与总账单', async () => {
  const snapshot = liveArbitrationSnapshot();
  const config = AppConfigSchema.parse({
    scoringVersion: 'v1',
    kook: {
      botToken: 'test-bot-token',
      channelId: '123456789',
      userIdsByPlayerId: {
        'mock-player-01': '10001',
        'mock-player-02': '10002',
        'mock-player-03': '10003',
        'mock-player-04': '10004',
        'mock-player-05': '10005',
      },
    },
  });

  // 1. T05C 开盘认领卡
  const postedUrls: string[] = [];
  const mockFetch: FetchLike = async (url) => {
    postedUrls.push(url);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ code: 0, data: { msg_id: `msg-${postedUrls.length}` } }),
    };
  };

  const ourPlayers = snapshot.players
    .filter((p) => p.teamId === snapshot.ourTeamId)
    .map((p) => ({ playerId: p.playerId, displayName: p.displayName }));

  const opening = createRuntimeOpeningSession({
    sessionId: 'night-e2e',
    config,
    players: ourPlayers,
    fetch: mockFetch,
  });
  assert.ok(opening);
  const openRes = await opening.start();
  assert.equal(openRes.status, 'delivered');

  // 2. T02 + T03 + T04：V2 中单 0/12 明显掉队且我方输局 → 进入战犯公审
  const intake = processMatchSnapshot({
    snapshot,
    config,
    consecutiveLossesBefore: 0,
    nowMs: 1_000_000,
  });
  assert.equal(intake.ok, true);
  if (!intake.ok) return;
  assert.equal(intake.draft.kind, 'atonement');
  assert.equal(intake.draft.request?.kind, 'unanimousVote');

  // 3. 4/4 全票通过锁定最终卡
  const lockedCard = resolveArbitration(
    intake.draft,
    { kind: 'unanimousApproval' },
    { nowMs: 1_060_000 },
  );
  assert.equal(lockedCard.totalPoolYuan, 5);
  assert.equal(lockedCard.payments.length, 1);
  assert.equal(lockedCard.payments[0]!.payer.playerId, 'mock-player-03');

  // 4. T05 推送单局最终卡 + 紫色总账单卡
  const copied: string[] = [];
  const notifier = createRuntimeNotifier(config, {
    fetch: mockFetch,
    clipboard: {
      available: true,
      async copy(text: string) {
        copied.push(text);
        return true;
      },
    },
  });
  const verdictRes = await notifier.notifyVerdict(lockedCard);
  assert.equal(verdictRes.send.status, 'delivered');
  assert.equal(copied.length, 1);

  const ledger = buildSessionNightLedger({
    sessionId: 'night-e2e',
    players: ourPlayers,
    rounds: [{ index: 1, card: lockedCard, scored: intake.scored }],
    receiptsFenByPlayerId: {
      'mock-player-01': 120,
      'mock-player-02': 180,
      'mock-player-03': 0,
      'mock-player-04': 100,
      'mock-player-05': 100,
    },
    userIdsByPlayerId: config.kook?.userIdsByPlayerId,
  });
  assert.equal(ledger.totalPaidYuan, 5);
  assert.equal(ledger.topPayers[0]?.displayName, '模拟中单');
  assert.equal(ledger.biggestWinners[0]?.displayName, '模拟打野');

  const ledgerRes = await notifier.notifyNightLedger(ledger);
  assert.equal(ledgerRes.send.status, 'delivered');
  assert.equal(postedUrls.length, 3);
});

test('旧快照默认 V2，历史或 JSON 复盘产预览但不进入当晚记录、连败和推送入口', () => {
  const snapshot = structuredClone(sample) as MatchSnapshot;
  const config = AppConfigSchema.parse({ kook: { channelId: '1234', botToken: 'test-token' } });
  const result = processMatchSnapshot({ snapshot, config, consecutiveLossesBefore: 2, mode: 'replay' });
  assert.ok(result.ok);
  assert.equal(result.scored.algorithmVersion, 'v2');
  assert.ok(result.draft.lockedCard?.title.startsWith('复盘预览'));
  assert.equal(result.draft.nextConsecutiveLosses, 2);
  assert.equal(result.draft.deadlineMs, null);
  const recorded = recordableRound({
    index: 0, label: '历史', source: 'replay', lockedConfig: config, scored: result.scored,
    draft: result.draft, card: result.draft.lockedCard, secondsLeft: 0, deadlineMs: null,
    note: '', deliveryNote: '',
  });
  assert.equal(recorded, null);
  const demo = recordableRound({
    index: 0, label: '演练', source: 'scenario', lockedConfig: config, scored: result.scored,
    draft: result.draft, card: result.draft.lockedCard, secondsLeft: 0, deadlineMs: null,
    note: '', deliveryNote: '',
  });
  assert.equal(demo, null);
  const ledger = buildSessionNightLedger({
    sessionId: 'replay-test', players: result.scored.scores,
    rounds: recorded ? [recorded] : [], receiptsFenByPlayerId: {},
  });
  assert.equal(ledger.wins + ledger.losses, 0);
  assert.equal(ledger.totalPaidYuan, 0);

  const live = processMatchSnapshot({ snapshot, config, consecutiveLossesBefore: 2, mode: 'live' });
  assert.ok(live.ok);
  assert.equal(live.draft.nextConsecutiveLosses, 3);
});

test('桌面代点守卫覆盖启动、频道在线和真实断线，频道进度来自本局玩家', async () => {
  const snapshot = liveArbitrationSnapshot();
  const players = snapshot.players.filter((p) => p.teamId === snapshot.ourTeamId);
  const config = AppConfigSchema.parse({
    scoringVersion: 'v1',
    kook: { botToken: 'test-token', channelId: '12345',
      userIdsByPlayerId: Object.fromEntries(players.map((p, i) => [p.playerId, String(1000 + i)])) },
  });
  const nowMs = 100_000;
  const result = processMatchSnapshot({ snapshot, config, consecutiveLossesBefore: 0, nowMs });
  assert.ok(result.ok);
  const vote = createRuntimeVotingSession({
    draft: result.draft, config, players, nowMs,
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ code: 0, data: { msg_id: 'online' } }) }),
  });
  assert.ok(vote);
  const approve = { kind: 'unanimousApproval' } as const;
  assert.equal(hostCanDecide(vote), false);
  assert.equal(authorizeHostDecision(vote, result.draft, approve, nowMs + 1), false);
  assert.equal((await vote.start()).status, 'published');
  assert.equal(vote.getState().eligiblePlayerIds.length, 4);
  const value = vote.getState().expectedButtonValues[0]!;
  assert.equal(vote.handleEvent({ s: 0, d: { extra: { type: 'message_btn_click', body: {
    msg_id: 'online', user_id: '1000', value, target_id: '12345',
  } } } }, nowMs + 2).accepted, true);
  assert.equal(vote.getState().votes.length, 1);
  const onlineDesk = renderToStaticMarkup(createElement(ArbitrationCard, {
    round: toActiveRound(result.draft, 1), allowHost: hostCanDecide(vote), vote: vote.getState(), onDecide() {},
  }));
  assert.match(onlineDesk, /群里正在投票 · 已投 1\/4/);
  assert.match(onlineDesk, /<button[^>]*disabled=""[^>]*>4 人全票通过<\/button>/);

  assert.equal(authorizeHostDecision(vote, result.draft, approve, nowMs + 3), false);
  assert.equal(vote.getState().phase, 'channel');
  const binding = { session: vote, epoch: 4 };
  votingForGateway(binding, 3)?.noteDisconnected();
  assert.equal(vote.getState().phase, 'channel');
  votingForGateway(binding, 4)?.noteDisconnected();
  assert.equal(hostCanDecide(vote), true);
  assert.equal(authorizeHostDecision(vote, result.draft, approve, nowMs + 4), true);
  assert.equal(vote.getState().phase, 'locked');
  assert.equal(hostCanDecide(null), true);
});

test('结果页只渲染一份评分，提供分数明细、离线金额和当前局的脱敏导出', () => {
  const config = AppConfigSchema.parse({});
  const snapshot = structuredClone(sample) as MatchSnapshot;
  const result = processMatchSnapshot({ snapshot, config, consecutiveLossesBefore: 0, mode: 'replay' });
  assert.ok(result.ok && result.draft.lockedCard);
  const score = renderToStaticMarkup(createElement(ScoreBoard, { scored: result.scored, snapshot }));
  assert.equal((score.match(/aria-expanded="false"/g) ?? []).length, 5);
  assert.match(score, /开团硬辅/);
  assert.match(score, /双方结算数据|对位缺项|己方缺项/);
  const verdict = renderToStaticMarkup(createElement(VerdictSummary, { card: result.draft.lockedCard, preview: true }));
  assert.doesNotMatch(verdict, /五人公平评分/);
  const actions = renderToStaticMarkup(createElement(RoundActions, { text: '试算战报', snapshot, desktop: false }));
  assert.match(actions, /导出脱敏战绩/);
  assert.match(actions, /复制战报发群/);
});

test('胜负证据未知时冻结金额与连败，收队账单不臆计胜负', () => {
  const snapshot = structuredClone(sample) as MatchSnapshot;
  snapshot.winningTeamKnown = false;
  const result = processMatchSnapshot({
    snapshot, config: AppConfigSchema.parse({}), consecutiveLossesBefore: 2,
  });
  assert.ok(result.ok);
  assert.equal(result.draft.nextConsecutiveLosses, 2);
  const card = result.draft.lockedCard!;
  assert.equal(card.resultKnown, false);
  assert.equal(card.totalPoolYuan, 0);
  const ledger = buildSessionNightLedger({
    sessionId: 'unknown', players: result.scored.scores, rounds: [{ index: 1, card, scored: result.scored }], receiptsFenByPlayerId: {},
  });
  assert.equal(ledger.wins + ledger.losses, 0);
});

test('已知五排只采到四名队友时允许 0 元离线估分，实时入口仍要求完整名单', () => {
  const snapshot = structuredClone(sample) as MatchSnapshot;
  snapshot.players.splice(0, 1);
  const input = { snapshot, config: AppConfigSchema.parse({}), consecutiveLossesBefore: 2 };
  const offline = processMatchSnapshot({ ...input, mode: 'replay' });
  assert.ok(offline.ok);
  assert.equal(offline.scored.scores.length, 4);
  assert.equal(offline.draft.lockedCard?.totalPoolYuan, 0);
  assert.ok(offline.draft.lockedCard?.evidenceNotice);
  assert.equal(offline.draft.nextConsecutiveLosses, 2);
  assert.equal(processMatchSnapshot({ ...input, mode: 'live' }).ok, false);
});

test('P0-7 V1 配置只改变复盘，live 与省略 mode 都使用有证据门禁的 V2', () => {
  const snapshot = structuredClone(sample) as MatchSnapshot;
  snapshot.players[0]!.participantIdKnown = false;
  const config = AppConfigSchema.parse({ scoringVersion: 'v1' });
  const params = { snapshot, config, consecutiveLossesBefore: 0 };
  for (const result of [processMatchSnapshot(params), processMatchSnapshot({ ...params, mode: 'live' })]) {
    assert.ok(result.ok);
    assert.equal(result.scored.algorithmVersion, 'v2');
    assert.equal(result.draft.lockedCard?.totalPoolYuan, 0);
    assert.match(result.draft.lockedCard?.evidenceNotice ?? '', /时间轴身份无法核实/);
  }
  const replay = processMatchSnapshot({ ...params, mode: 'replay' });
  assert.ok(replay.ok);
  assert.equal(replay.scored.algorithmVersion, 'v1');
});

test('P0-8 昨晚胜局、单排、模拟脱敏及导入伪造来源均留在复盘，两连败保持且无投票/推送入口', () => {
  const start = Date.parse('2026-12-11T12:00:00Z');
  const session = {
    startedAtMs: start, latestLockedEndMs: start + 30 * 60_000, nowMs: start + 75 * 60_000,
    matchIds: new Set(['already-saved']),
  };
  const real = liveArbitrationSnapshot();
  real.matchId = 'lcu-real';
  real.premadePlayerIds = real.premadePlayerIds!.map((id) => id.replace('mock-player-', 'test-roster-'));
  for (const p of real.players) p.playerId = p.playerId.replace('mock-player-', 'test-roster-');
  Object.assign(real, {
    origin: 'lcu-history', queueId: 440, premadeVerified: true, premadeVerifiedAt: start + 1000,
    ourTeamKnown: true, winningTeamKnown: true, endedAtKnown: true,
    endedAt: new Date(start + 35 * 60_000).toISOString(),
  });
  assert.equal(canSupplementLiveMatch(real, session), true);
  // 赛后 10 分钟才组建的五排大厅不得把上一局 3+2 补录为本晚正式局
  const postMatchLobby = { ...real, endedAt: new Date(start - 4 * 60_000).toISOString(), premadeVerifiedAt: start + 6 * 60_000 };
  assert.equal(canSupplementLiveMatch(postMatchLobby, { ...session, latestLockedEndMs: null }), false);
  const config = AppConfigSchema.parse({ kook: { botToken: 'test-token', channelId: '12345' } });
  const live = processMatchSnapshot({ snapshot: real, config, consecutiveLossesBefore: 2,
    mode: 'live', supplementSession: session });
  assert.ok(live.ok);
  assert.equal(live.draft.nextConsecutiveLosses, 3);
  const confirmedRoles = { snapshot: real, roles: Object.fromEntries(real.players.map((p, i) => [p.playerId, ROLES[i % 5]!])) };
  const reviewedHistory = { snapshot: real, config, consecutiveLossesBefore: 2, confirmedRoles, supplementSession: session };
  const checked = processMatchSnapshot(reviewedHistory);
  assert.ok(checked.ok);
  assert.equal(checked.draft.nextConsecutiveLosses, 3);
  assert.equal(processMatchSnapshot({ ...reviewedHistory, supplementSession: {
    ...session, matchIds: new Set([real.matchId]),
  } }).ok, false);

  const excluded: MatchSnapshot[] = [
    { ...real, endedAt: new Date(start - 24 * 60 * 60_000).toISOString(), winningTeamId: real.ourTeamId },
    { ...real, queueId: 420, premadeVerified: false, premadePlayerIds: null },
    { ...real, matchId: 'mock-match-anonymized', anonymized: true },
    asJsonReplay(real),
    { ...real, matchId: 'already-saved' },
    { ...real, endedAt: new Date(start + 29 * 60_000).toISOString() },
    { ...real, endedAtKnown: false },
    { ...real, winningTeamKnown: false },
    { ...real, premadeVerifiedAt: start - 24 * 60 * 60_000 },
  ];
  let sends = 0;
  const fetch: FetchLike = async () => {
    sends++;
    throw new Error('replay transport must stay unused');
  };
  for (const snapshot of excluded) {
    assert.equal(canSupplementLiveMatch(snapshot, session), false);
    assert.equal(processMatchSnapshot({ snapshot, config, consecutiveLossesBefore: 2,
      mode: 'live', supplementSession: session }).ok, false);
    const offline = processMatchSnapshot({ snapshot, config, consecutiveLossesBefore: 2, mode: 'replay' });
    assert.ok(offline.ok);
    assert.equal(offline.draft.nextConsecutiveLosses, 2);
    assert.equal(createRuntimeVotingSession({
      draft: offline.draft, config, players: offline.scored.scores, nowMs: session.nowMs, fetch,
    }), null);
    assert.equal(recordableRound(toActiveRound(offline.draft, 0, 'replay')), null);
  }
  assert.equal(sends, 0);
  assert.equal(canSupplementLiveMatch(real, { ...session, latestLockedEndKnown: false }), false);
});

function toActiveRound(draft: BillingDraft, index: number, source: ActiveRound['source'] = 'snapshot'): ActiveRound {
  return {
    index, label: draft.matchId, source, lockedConfig: AppConfigSchema.parse(draft.config),
    scored: draft.scored, draft, card: draft.lockedCard, deadlineMs: draft.deadlineMs, secondsLeft: 270,
    note: '', deliveryNote: '',
  };
}

test('P0-9 设置页已打开时收到仲裁仍封锁提交和 App 应用回调', () => {
  const previous = AppConfigSchema.parse({ kook: { botToken: 'old-test-token', channelId: '12345' } });
  const next = AppConfigSchema.parse({ kook: { botToken: 'new-test-token', channelId: '88888' } });
  const result = processMatchSnapshot({ snapshot: liveArbitrationSnapshot(), config: previous, consecutiveLossesBefore: 0 });
  assert.ok(result.ok);
  const round = toActiveRound(result.draft, 2);
  assert.equal(isRoundArbitrating(round), true);
  let applied = previous;
  const apply = (config: typeof previous) => { applied = AppConfigSchema.parse(config); };
  const html = renderToStaticMarkup(createElement(NightSettings, {
    config: previous, players: result.scored.scores, openingReady: false, locked: true, kook: DEFAULT_KOOK, token: '',
    openingStatus: '', onKook() {}, onOpening() {}, onScenario() {},
    onApply: (nextConfig) => applyRoundSettings(round, nextConfig, (config) => { applied = AppConfigSchema.parse(config); }),
  }));
  assert.match(html, /仲裁进行中，配置已锁定/);
  assert.doesNotMatch(html, /MVP|豁免/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>保存金额<\/button>/);
  assert.equal(applyRoundSettings(round, next, (config) => apply(AppConfigSchema.parse(config))), false);
  assert.equal(applied.kook?.channelId, '12345');
  assert.equal(applyRoundSettings(null, next, (config) => apply(AppConfigSchema.parse(config))), true);
  assert.equal(applied.kook?.channelId, '88888');
});

function victoryDraft(matchId: string, payer: string) {
  const config = AppConfigSchema.parse({});
  const scored: ScoredMatch = {
    scores: ROLES.map((role, i) => ({
      role, playerId: role, displayName: `${matchId}-${role}`,
      normalizedScore: i === 1 ? 130 : role === payer ? 70 : 100,
      hasImmunity: false, isolatedDeathAtMs: null,
    })),
    highlights: [],
  };
  return evaluateMatch({ matchId, won: true, scored, config, consecutiveLossesBefore: 0, nowMs: 1000 });
}

test('带飞局直接锁单，两场付款人独立，不创建投票也不允许房主再修改', () => {
  const config = AppConfigSchema.parse({ kook: { channelId: '12345', botToken: 'synthetic' } });
  for (const [i, payer] of ['TOP', 'UTILITY'].entries()) {
    const draft = victoryDraft('win-' + i, payer);
    const round = toActiveRound(draft, i + 1);
    assert.equal(isRoundArbitrating(round), false);
    assert.equal(draft.deadlineMs, null);
    assert.equal(createRuntimeVotingSession({ draft, config, players: draft.scored.scores, nowMs: 1001 }), null);
    assert.equal(authorizeHostDecision(null, draft, { kind: 'unanimousApproval' }, 1100), false);
    assert.equal(finalizeActiveRound(round, { kind: 'useDefault' }, true), round);
    assert.equal(round.card?.payments[0]?.payer.playerId, payer);
    assert.equal(round.card?.totalPoolYuan, 5);
    assert.equal(renderToStaticMarkup(createElement(ArbitrationCard, {
      round, vote: null, allowHost: true, onDecide() {},
    })), '');
  }
});

test('点开首局仍以首局快照导出，当前仲裁保留第 2 局的身份和时间', () => {
  const firstSnapshot = { ...(structuredClone(sample) as MatchSnapshot), matchId: 'older' };
  const secondSnapshot = { ...firstSnapshot, matchId: 'current' };
  const older = victoryDraft(firstSnapshot.matchId, 'TOP');
  const first = finalizeActiveRound({ ...toActiveRound(older, 1), snapshot: firstSnapshot }, { kind: 'useDefault' }, false, 1100);
  const record: LockedRoundRecord = recordableRound(first)!;
  const disputed = processMatchSnapshot({
    snapshot: { ...liveArbitrationSnapshot(), matchId: secondSnapshot.matchId },
    config: AppConfigSchema.parse({}), consecutiveLossesBefore: 0,
  });
  assert.ok(disputed.ok && disputed.draft.request);
  const current = { ...toActiveRound(disputed.draft, 2), snapshot: secondSnapshot };
  const desk = renderToStaticMarkup(createElement(ScoreBoard, { scored: record.scored, snapshot: record.snapshot }));
  assert.match(desk, /older-TOP/);
  assert.doesNotMatch(desk, /current-TOP/);
  const arbitration = renderToStaticMarkup(createElement(ArbitrationCard, {
    round: current, vote: null, allowHost: true, onDecide() {},
  }));
  assert.match(arbitration, /第 2 局仲裁中/);
  assert.match(arbitration, /04:30/);
  assert.equal(JSON.parse(createMatchExport(record.snapshot!).content).matchId, 'older');
  assert.equal(JSON.parse(createMatchExport(current.snapshot).content).matchId, 'current');
});

test('多选导入按时间排序，逐份区分成功、重复、损坏并清掉伪造的来源', async () => {
  const first = { ...(structuredClone(sample) as MatchSnapshot), matchId: 'first', endedAt: '2026-01-01T12:00:00Z' };
  const latest = { ...first, matchId: 'latest', endedAt: '2026-01-01T14:00:00Z', origin: 'live-lobby', panelOnlyTrusted: true };
  const read = (name: string, value: unknown) => ({ name, text: async () => JSON.stringify(value) });
  const broken = { ...first, timeline: { frames: [{ timestampMs: 0, participants: [{ participantId: 1 }] }], events: [] } };
  const incoming = await readReplayFiles([read('latest.json', latest), read('broken.json', broken), read('first.json', first),
    read('again.json', first)]);
  const { entries, counts, latestId } = mergeReplayFiles([], incoming);
  assert.deepEqual(counts, { imported: 2, duplicate: 1, broken: 1, unsupported: 0 });
  assert.deepEqual(entries.map((entry) => entry.snapshot.matchId), ['first', 'latest']);
  assert.equal(latestId, 'latest');
  assert.equal(entries[1]?.snapshot.origin, 'json-import');
  assert.equal(entries[1]?.snapshot.panelOnlyTrusted, undefined);
  assert.throws(() => parseReplayFile({ ...first, players: [{ ...first.players[0], stats: { kills: 3 } }] }));
});

test('复盘草案可模拟付款，又在投票工厂与正式补录入口拒绝复用', () => {
  const snapshot = liveArbitrationSnapshot();
  const config = AppConfigSchema.parse({ kook: { channelId: '1234', botToken: 'synthetic' } });
  const result = processMatchSnapshot({ snapshot, config, consecutiveLossesBefore: 0, mode: 'replay', nowMs: 1000 });
  assert.ok(result.ok && result.replayDraft?.request);
  assert.equal(createRuntimeVotingSession({
    draft: result.replayDraft, config, players: result.scored.scores, nowMs: 1001,
  }), null);
  assert.equal(processMatchSnapshot({ snapshot, config, consecutiveLossesBefore: 0, mode: 'live',
    roleOverrides: { [snapshot.players[0]!.playerId]: 'TOP' },
  }).ok, false);
});

test('已核实实时面板可以结构性降级，未核实的实时快照及外部文件保持门禁', () => {
  const snapshot = { ...(structuredClone(sample) as MatchSnapshot), origin: 'live-lobby' as const,
    premadeVerified: true, panelOnlyTrusted: true, timeline: null };
  const config = AppConfigSchema.parse({});
  const live = processMatchSnapshot({ snapshot, config, consecutiveLossesBefore: 0, mode: 'live' });
  assert.ok(live.ok && live.scored.structuralOmissions?.length);
  const untrusted = processMatchSnapshot({ snapshot: { ...snapshot, panelOnlyTrusted: undefined }, config,
    consecutiveLossesBefore: 0, mode: 'live' });
  assert.ok(untrusted.ok);
  assert.equal(untrusted.scored.structuralOmissions, undefined);
  assert.equal(processMatchSnapshot({ snapshot: asJsonReplay(snapshot), config, consecutiveLossesBefore: 0, mode: 'live' }).ok, false);
});

test('R1 P0-2 ¥10 面板局的单边保护或任一对手核心字段缺失时拦为 ¥0', () => {
  const config = AppConfigSchema.parse({});
  const snapshot = createSyntheticPanelSnapshot();
  const start = (match: MatchSnapshot, mode: 'live' | 'replay' = 'live') =>
    processMatchSnapshot({ snapshot: match, config, consecutiveLossesBefore: 0, mode, nowMs: 0 });
  const valid = start(snapshot);
  assert.ok(valid.ok);
  assert.equal(resolveArbitration(valid.draft, { kind: 'useDefault' }, { nowMs: 0 }).totalPoolYuan, 10);

  const protections = [
    (copy: MatchSnapshot) => copy.players.filter((p) => p.teamId === copy.ourTeamId)
      .forEach((p) => Object.assign(p.stats, { allyHealing: 0, allyShielding: 0 })),
    (copy: MatchSnapshot) => { copy.players[0]!.stats.allyHealing = 100; },
    (copy: MatchSnapshot) => { copy.players[0]!.stats.challenges = { effectiveHealAndShielding: 100 }; },
  ];
  for (const change of protections) {
    const oneSide = structuredClone(snapshot);
    change(oneSide);
    for (const mode of ['live', 'replay'] as const) {
      const blocked = start(oneSide, mode);
      assert.ok(blocked.ok);
      assert.equal(blocked.draft.lockedCard?.totalPoolYuan, 0);
      assert.match(blocked.draft.lockedCard?.evidenceNotice ?? '', /队友治疗\/护盾数据单边缺失/);
    }
  }

  const core = ['kills', 'deaths', 'assists', 'damageToChampions', 'damageTaken', 'goldEarned', 'visionScore'] as const;
  for (const panelOnlyTrusted of [true, false]) {
    for (const field of core) {
      const missing = structuredClone({ ...snapshot, panelOnlyTrusted });
      const enemy = missing.players.find((p) => p.teamId !== missing.ourTeamId)!;
      Reflect.deleteProperty(enemy.stats, field);
      const blocked = start(missing);
      assert.ok(blocked.ok, field);
      assert.equal(blocked.draft.lockedCard?.totalPoolYuan, 0, field);
      assert.match(blocked.draft.lockedCard?.evidenceNotice ?? '', /核心结算数据/);
    }
  }
  const unreconciled = structuredClone(snapshot);
  unreconciled.players[5]!.stats.missingKda = ['deaths'];
  const blocked = start(unreconciled);
  assert.ok(blocked.ok);
  assert.match(blocked.draft.lockedCard?.evidenceNotice ?? '', /核心结算数据（阵亡）/);
});

test('R1 P0-7 改绑后修改到账清除旧键，账单为 1.50 元并可清空', () => {
  const players = [
    { playerId: 'synthetic-main', displayName: '队友 1' },
    { playerId: 'synthetic-alt', displayName: '队友 1 小号' },
    { playerId: 'synthetic-other', displayName: '队友 2' },
  ];
  const initial = updateReceiptForIdentity({ 'synthetic-other': 200 }, 'synthetic-main', 110, players);
  const userIdsByPlayerId = { 'synthetic-main': '123', 'synthetic-alt': '123' };
  const params = { sessionId: 'receipt-test', players, rounds: [], userIdsByPlayerId };
  assert.equal(buildSessionNightLedger({ ...params, receiptsFenByPlayerId: initial }).players[0]?.receivedFen, 110);
  const revised = updateReceiptForIdentity({ ...initial, 'synthetic-alt': 25 }, '123', 150, players, userIdsByPlayerId);
  assert.deepEqual(revised, { '123': 150, 'synthetic-other': 200 });
  assert.equal(buildSessionNightLedger({ ...params, receiptsFenByPlayerId: revised }).players[0]?.receivedFen, 150);
  const cleared = updateReceiptForIdentity(revised, '123', null, players, userIdsByPlayerId);
  assert.equal(buildSessionNightLedger({ ...params, receiptsFenByPlayerId: cleared }).players[0]?.receivedFen, null);
});

test('R1 P1-8 开盘卡和收队卡按连接复用，连续点击、配置变化和送达未知均不重复创建', async () => {
  const config = AppConfigSchema.parse({ kook: { channelId: '123', botToken: 'synthetic' } });
  const updated = AppConfigSchema.parse({ ...config, amounts: { ...config.amounts, lightYuan: 1 },
    kook: { ...config.kook, userIdsByPlayerId: { 'synthetic-0': '321' } } });
  const players = Array.from({ length: 5 }, (_, i) => ({ playerId: 'synthetic-' + i, displayName: '队友 ' + i }));
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const fetch: FetchLike = async (url, options) => {
    posts.push({ url, body: JSON.parse(options.body) as Record<string, unknown> });
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ code: 0, data: { msg_id: 'original-card' } }) };
  };
  const openingCards = createSessionOpeningCards('opening-session', fetch);
  assert.equal(openingCards(config, players.slice(0, 4)), null);
  const entry = openingCards(config, players);
  assert.ok(entry);
  const first = entry.send();
  assert.equal(openingCards(config, [...players].reverse())?.send(), first);
  assert.equal((await first).status, 'delivered');
  assert.equal(openingCards(updated, players), entry);
  assert.equal((await entry.send()).status, 'updated');
  assert.deepEqual(posts.map((request) => request.url.split('/').slice(-1)[0]), ['create', 'update']);
  assert.equal(posts[1]?.body.msg_id, 'original-card');
  assert.equal(entry.session.getPersistentBindings()['synthetic-0'], '321');

  let unknownPosts = 0;
  const uncertain = createSessionOpeningCards('unknown-opening', async () => { unknownPosts++; throw new Error('timeout'); });
  assert.equal((await uncertain(config, players)?.send())?.status, 'unknown');
  assert.equal((await uncertain(updated, players)?.send())?.reason, 'already_unknown_no_repeat');
  assert.equal(unknownPosts, 1);

  posts.length = 0;
  const notifiers = createSessionNotifiers('closing-session', { fetch });
  const ledger = buildSessionNightLedger({ sessionId: 'closing-session', players, rounds: [], receiptsFenByPlayerId: {} });
  const notifier = notifiers(config);
  assert.equal(notifiers(updated), notifier);
  assert.equal((await notifier.notifyNightLedger(ledger)).send.status, 'delivered');
  assert.equal((await notifiers(updated).notifyNightLedger(ledger)).send.status, 'already-delivered');
  const rotatedToken = AppConfigSchema.parse({
    kook: { channelId: '123', botToken: 'rotated-token', userIdsByPlayerId: { p1: '1001' } },
  });
  assert.equal(notifiers(rotatedToken), notifier);
  assert.equal((await notifiers(rotatedToken).notifyNightLedger(ledger)).send.status, 'already-delivered');
  assert.equal(posts.length, 1);

  const altPlayers = players.map((p, i) => i === 0 ? { playerId: 'p1-alt', displayName: '小号1' } : p);
  const altRes = await openingCards(rotatedToken, altPlayers)?.send();
  assert.equal(altRes?.status, 'updated');
  assert.equal(posts.filter((request) => request.url.includes('message/create')).length, 1);
  assert.equal(posts.filter((request) => request.url.includes('message/update')).length, 1);
});

test('R1 P1-9 只有该局真实五人名单能启用开盘按钮，五条历史绑定与离队后均不能发卡', () => {
  const bindings = Object.fromEntries(Array.from({ length: 5 }, (_, i) => ['synthetic-' + i, String(1000 + i)]));
  const config = AppConfigSchema.parse({ kook: { channelId: '123', botToken: 'synthetic', userIdsByPlayerId: bindings } });
  const props = { config, locked: false, kook: { enabled: true, channelId: '123', bindings }, token: 'synthetic',
    openingStatus: '', onApply() {}, onKook() {}, onOpening() {}, onScenario() {} };
  const withoutLobby = renderToStaticMarkup(createElement(NightSettings, { ...props, players: [], openingReady: false }));
  assert.match(withoutLobby, /<button[^>]*disabled=""[^>]*>发送开盘认领卡<\/button>/);
  assert.match(withoutLobby, /进入 5 人组队大厅后即可发送开盘认领卡/);
  const players = Object.keys(bindings).map((playerId) => ({ playerId, displayName: playerId }));
  const leftLobby = renderToStaticMarkup(createElement(NightSettings, { ...props, players, openingReady: false }));
  assert.match(leftLobby, /<button[^>]*disabled=""[^>]*>发送开盘认领卡<\/button>/);
  const withLobby = renderToStaticMarkup(createElement(NightSettings, { ...props, players, openingReady: true }));
  assert.doesNotMatch(withLobby, /<button[^>]*disabled=""[^>]*>发送开盘认领卡<\/button>/);
});

test('R1 P1-10 自己导出的负数身份占位能重导入，负数时间轴引用与未标注占位被拒绝', () => {
  const snapshot = createSyntheticPanelSnapshot();
  snapshot.players[0]!.participantId = -1;
  snapshot.players[0]!.participantIdKnown = false;
  const exported = JSON.parse(createMatchExport(snapshot).content);
  assert.equal(parseReplayFile(exported).players[0]?.participantId, -1);
  assert.equal(parseReplayFile(exported).players[0]?.participantIdKnown, false);
  assert.throws(() => parseReplayFile({ ...exported, players: [
    { ...exported.players[0], participantIdKnown: true }, ...exported.players.slice(1),
  ] }));
  assert.throws(() => parseReplayFile({ ...exported, timeline: { frames: [],
    events: [{ type: 'multiKill', timestampMs: 10, participantId: -1, count: 5 }],
  } }));
  const live = processMatchSnapshot({ snapshot, config: AppConfigSchema.parse({}), consecutiveLossesBefore: 0, nowMs: 0 });
  assert.ok(live.ok);
  assert.match(live.draft.lockedCard?.evidenceNotice ?? '', /时间轴身份无法核实/);
});

test('R1 P1-13 到账严格解析非负两位小数，初始账单展示已入账金额及未上报占位', () => {
  assert.equal(parseReceiptDraft(''), null);
  assert.equal(parseReceiptDraft('0'), 0);
  assert.equal(parseReceiptDraft('1.5'), 150);
  assert.equal(parseReceiptDraft('1.01'), 101);
  for (const input of ['1.234', '-1', 'abc', '1.', '.2', ' 2', '1e2']) assert.equal(parseReceiptDraft(input), undefined);
  const ledger = buildSessionNightLedger({ sessionId: 'input', rounds: [], receiptsFenByPlayerId: { a: 150 },
    players: [{ playerId: 'a', displayName: '队友甲' }, { playerId: 'b', displayName: '队友乙' }],
  });
  const draft = receiptDraftState(ledger.players, { a: { text: '1.234', committed: 150 } });
  assert.equal(draft.rows[0]?.text, '1.234');
  assert.equal(draft.rows[0]?.valid, false);
  assert.equal(draft.hasInvalidDraft, true);
  assert.equal(receiptDraftState(ledger.players, { a: { text: '-1', committed: 110 } }).hasInvalidDraft, false);
  const bill = renderToStaticMarkup(createElement(NightBill, { ledger, count: 1, connected: false, locked: false,
    onBack() {}, onReceipt() {}, async onShare() { return ''; }, onReset() {},
  }));
  assert.match(bill, /aria-label="队友甲实际到账（元）"[^>]*type="text"[^>]*value="1.5"/);
  assert.match(bill, /aria-label="队友乙实际到账（元）"[^>]*type="text"[^>]*value=""/);
});

test('R1 P1-14/P2-1/P2-2 分路完整的复盘可校正，结果主标题可聚焦且仲裁共用时钟格式', () => {
  const snapshot = createSyntheticPanelSnapshot();
  const result = processMatchSnapshot({ snapshot, config: AppConfigSchema.parse({}), mode: 'replay',
    consecutiveLossesBefore: 0, nowMs: 0 });
  assert.ok(result.ok && result.draft.lockedCard);
  assert.equal(result.scored.billingEligibility?.roleConflict, false);
  const scores = renderToStaticMarkup(createElement(ScoreBoard, { scored: result.scored, snapshot, onOverride() {} }));
  assert.match(scores, /校正分路试算/);
  const official = renderToStaticMarkup(createElement(ScoreBoard, { scored: result.scored, snapshot }));
  assert.doesNotMatch(official, /校正分路试算/);
  const resultMarkup = renderToStaticMarkup(createElement(VerdictSummary, { card: result.draft.lockedCard, preview: true }));
  assert.match(resultMarkup, /<h1 tabindex="-1">/i);
  assert.equal(formatArbitrationClock(300), '05:00');
  assert.equal(formatArbitrationClock(61), '01:01');
  assert.equal(formatArbitrationClock(7), '00:07');
});
