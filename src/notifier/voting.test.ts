import test from 'node:test';
import assert from 'node:assert/strict';
import type { ArbitrationRequest, MatchPlayerRef, VerdictCard } from '../shared';
import {
  KOOK_CARD_MESSAGE_TYPE,
  KOOK_MESSAGE_CREATE_URL,
  KOOK_MESSAGE_UPDATE_URL,
  VOTING_WINDOW_MS,
  buildVerdictCardMessage,
  buildVotingCardMessage,
  createVotingSession,
  type FetchLike,
  type FetchRequestInitLike,
  type FetchResponseLike,
  type KookButtonClickEvent,
  type KookCardMessage,
  type VotingSessionOptions,
} from './index';
import { mockVerdictCard } from './preview';

const p = (playerId: string, displayName: string): MatchPlayerRef => ({ playerId, displayName });
const PLAYERS: MatchPlayerRef[] = [
  p('p0', '上单'), p('p1', '打野'), p('p2', '中单'), p('p3', 'AD'), p('p4', '辅助'),
];
const MAP: Record<string, string> = {
  p0: '900001', p1: '900002', p2: '900003', p3: '900004', p4: '900005',
};
const CHANNEL = '123456';
const NOW = 1_000;
const DEADLINE = NOW + VOTING_WINDOW_MS;
const TOKEN = 'FAKE-TOKEN-NOT-REAL';
const voteRequest: ArbitrationRequest = { kind: 'unanimousVote', verdict: 'atonement', subject: PLAYERS[3]! };

function options(overrides: Partial<VotingSessionOptions> = {}): VotingSessionOptions {
  return {
    request: voteRequest,
    userIdsByPlayerId: MAP,
    players: PLAYERS,
    channelId: CHANNEL,
    nowMs: NOW,
    roundId: 'match-1',
    botToken: TOKEN,
    ...overrides,
  };
}

interface Call { url: string; init: FetchRequestInitLike }
function fakeFetch(handler: (call: Call, index: number) => FetchResponseLike | Promise<FetchResponseLike>) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call: Call = { url, init };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fetchImpl, calls };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function jsonResponse(status: number, body: unknown): FetchResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}
const delivered = (msgId = 'm-1'): FetchResponseLike =>
  jsonResponse(200, { code: 0, data: { msg_id: msgId } });

function defaultFetch() {
  return fakeFetch((call) =>
    call.url === KOOK_MESSAGE_CREATE_URL
      ? delivered()
      : jsonResponse(200, { code: 0 }));
}
function session(opts: VotingSessionOptions, f: ReturnType<typeof fakeFetch>) {
  return createVotingSession(opts, { fetch: f.fetchImpl });
}
const createCalls = (f: ReturnType<typeof fakeFetch>) => f.calls.filter((c) => c.url === KOOK_MESSAGE_CREATE_URL);
const updateCalls = (f: ReturnType<typeof fakeFetch>) => f.calls.filter((c) => c.url === KOOK_MESSAGE_UPDATE_URL);
const cardOf = (call: Call): KookCardMessage =>
  JSON.parse((JSON.parse(call.init.body) as { content: string }).content) as KookCardMessage;
const buttonsOf = (card: KookCardMessage) =>
  card[0]!.modules.flatMap((m) => m.type === 'action-group' ? m.elements : []);

function click(value: string, userId: string, overrides: {
  msg_id?: string; target_id?: string; s?: number; type?: string;
} = {}): KookButtonClickEvent {
  return {
    s: overrides.s ?? 0,
    d: {
      extra: {
        type: overrides.type ?? 'message_btn_click',
        body: {
          msg_id: overrides.msg_id ?? 'm-1',
          user_id: userId,
          value,
          target_id: overrides.target_id ?? CHANNEL,
        },
      },
    },
  };
}
const finalCard = (matchId = 'match-1'): VerdictCard => ({ ...mockVerdictCard(), matchId });

test('争议局：唯一 create POST、官方 action-group 按钮、4/4 通过、原卡更新去按钮', async () => {
  const f = defaultFetch();
  const s = session(options(), f);
  const started = await s.start();
  assert.equal(started.status, 'published');
  assert.equal(started.state.phase, 'channel');
  assert.equal(started.state.msgId, 'm-1');
  assert.equal(started.state.deadlineMs, DEADLINE);
  assert.deepEqual(started.state.eligiblePlayerIds, ['p0', 'p1', 'p2', 'p4'], '排除当事人 p3');
  assert.equal(started.state.expectedButtonValues.length, 2);
  assert.equal(createCalls(f).length, 1);

  const { url, init } = createCalls(f)[0]!;
  assert.equal(url, KOOK_MESSAGE_CREATE_URL);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, `Bot ${TOKEN}`);
  assert.equal(init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(init.body) as Record<string, unknown>;
  assert.equal(body.type, KOOK_CARD_MESSAGE_TYPE);
  assert.equal(body.target_id, CHANNEL);
  assert.ok(!init.body.includes(TOKEN));
  const card = cardOf(createCalls(f)[0]!);
  assert.equal(card.length, 1);
  assert.equal(card[0]!.type, 'card');
  const buttons = buttonsOf(card);
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons.map((b) => b.text.content), ['同意发包', '本局免单']);
  assert.ok(buttons.every((b) => b.click === 'return-val' && b.type === 'button'));
  assert.deepEqual(buttons.map((b) => b.value), started.state.expectedButtonValues);
  assert.ok(buttons.every((b) => b.value.includes('match-1') && b.value.includes(CHANNEL)), '验证 ID 唯一完整');
  assert.notEqual(buttons[0]!.value, buttons[1]!.value);
  const [approve, reject] = buttons.map((b) => b.value) as [string, string];

  // 错事件 / 错原消息 / 错频道 / 未知值 / 当事人 / 旁人，全都不改结果
  const bad: Array<[string, KookButtonClickEvent]> = [
    ['ignored_bad_event', click(approve, '900001', { s: 1 })],
    ['ignored_bad_event', click(approve, '900001', { type: 'message' })],
    ['ignored_wrong_msg_id', click(approve, '900001', { msg_id: 'other-msg' })],
    ['ignored_wrong_channel', click(approve, '900001', { target_id: '999999' })],
    ['ignored_unknown_value', click('t05b|match-1|123456|fake', '900001')],
    ['ignored_not_voter', click(approve, '900004')],
    ['ignored_not_voter', click(approve, '999999')],
  ];
  for (const [reason, event] of bad) {
    assert.equal(s.handleEvent(event, NOW).reason, reason);
  }
  assert.equal(s.getState().votes.length, 0);
  assert.equal(s.getState().decision, null);

  for (const [index, id] of ['900001', '900002', '900003'].entries()) {
    assert.equal(s.handleEvent(click(approve, id), NOW).reason, 'accepted_pending');
    assert.equal(s.getState().votes.length, index + 1);
  }
  assert.equal(s.handleEvent(click(approve, '900001'), NOW).reason, 'ignored_duplicate', '首票锁定');
  assert.equal(s.handleEvent(click(approve, '900005'), NOW).reason, 'accepted_locked');
  assert.deepEqual(s.getState().decision, { kind: 'unanimousApproval' });
  assert.equal(s.getState().lockedReason, 'all_approved');
  assert.equal(s.handleEvent(click(reject, '900002'), NOW).accepted, false, '锁定后迟到点击不改结果');
  assert.equal(createCalls(f).length, 1);

  const settled = await s.settle(finalCard());
  assert.equal(settled.status, 'updated');
  assert.equal(updateCalls(f).length, 1);
  const update = updateCalls(f)[0]!;
  assert.equal(update.url, KOOK_MESSAGE_UPDATE_URL);
  assert.equal(update.init.redirect, 'error');
  assert.equal(update.init.headers.Authorization, `Bot ${TOKEN}`);
  const updateBody = JSON.parse(update.init.body) as Record<string, unknown>;
  assert.equal(updateBody.msg_id, 'm-1', '同一 msg_id');
  assert.equal(updateBody.content, JSON.stringify(buildVerdictCardMessage(finalCard(), MAP)), '现有最终卡');
  assert.ok(!(updateBody.content as string).includes('action-group'));
  assert.ok(!(updateBody.content as string).includes('return-val'));
  assert.equal(createCalls(f).length, 1, '一局仅一次 create POST');
  assert.ok(!JSON.stringify(settled.state).includes(TOKEN));
});

test('争议局：一票反对立即免单（首票锁定），超时按 useDefault', async () => {
  const f = defaultFetch();
  const s = session(options(), f);
  await s.start();
  const [, reject] = s.getState().expectedButtonValues as [string, string];
  assert.equal(s.handleEvent(click(reject, '900002'), NOW).reason, 'accepted_locked');
  assert.deepEqual(s.getState().decision, { kind: 'useDefault' });
  assert.equal(s.getState().lockedReason, 'rejected');
  assert.equal(s.handleEvent(click(s.getState().expectedButtonValues[0]!, '900001'), NOW).accepted, false);
  assert.equal(s.tick(DEADLINE + 1).decision!.kind, 'useDefault', '锁定后 tick 不改结果');
  assert.equal((await s.settle(finalCard())).status, 'updated');
  assert.equal(updateCalls(f)[0]!.init.body.includes('m-1'), true);

  const f2 = defaultFetch();
  const s2 = session(options({ roundId: 'match-timeout' }), f2);
  await s2.start();
  assert.equal(s2.tick(DEADLINE).lockedReason, 'timeout', 'at>=deadline 统一算超时');
  assert.equal(s2.tick(DEADLINE + 1).lockedReason, 'timeout');
  assert.deepEqual(s2.getState().decision, { kind: 'useDefault' });
  assert.equal(s2.handleEvent(click(s2.getState().expectedButtonValues[0]!, '900001'), DEADLINE + 2).accepted, false);
  assert.equal((await s2.settle(finalCard('match-timeout'))).status, 'updated');

  const f3 = defaultFetch();
  const s3 = session(options({ roundId: 'match-late-click' }), f3);
  await s3.start();
  assert.equal(s3.handleEvent(click(s3.getState().expectedButtonValues[0]!, '900001'), DEADLINE + 1).reason, 'ignored_expired');
  assert.deepEqual(s3.getState().decision, { kind: 'useDefault' });
});

test('收到旧版按钮值不会给当事人免单或计入四人表决', async () => {
  const f = defaultFetch();
  const s = session(options(), f);
  await s.start();
  const buttons = buttonsOf(cardOf(createCalls(f)[0]!));
  assert.deepEqual(buttons.map(b => b.text.content), ['同意发包', '本局免单']);
  for (const value of ['exempt:p4', 'skip']) {
    assert.equal(s.handleEvent(click('t05b|match-1|' + CHANNEL + '|' + value, '900002'), NOW).reason,
      'ignored_unknown_value');
  }
  assert.equal(s.getState().phase, 'channel');
  assert.deepEqual(s.getState().votes, []);
  assert.equal(s.getState().decision, null);
});

test('未配置合格映射：不开第二轮、仅 fallback 可房主代点、合法 decision 校验', async () => {
  const f = defaultFetch();
  const s = session(options({ userIdsByPlayerId: { ...MAP, p2: 'not-a-kook-id' } }), f);
  const started = await s.start();
  assert.equal(started.status, 'fallback_unpublished');
  assert.equal(started.reason, 'mapping_invalid');
  assert.equal(started.state.publish, 'unpublished');
  assert.equal(started.state.maySendFinalCard, true);
  assert.equal(VOTING_WINDOW_MS, 5 * 60 * 1000, '默认投票窗口为 5 分钟');
  assert.equal(started.state.deadlineMs, DEADLINE, '沿用同一局 5 分钟截止');
  assert.equal(createCalls(f).length, 0);
  assert.equal((await s.start()).status, 'already_started', '不开第二轮');
  assert.equal(s.handleEvent(click('anything', '900001'), NOW).reason, 'ignored_not_channel', '兜底互斥');
  // @ts-expect-error Reject an obsolete host choice even if a stale caller sends it.
  assert.equal(s.submitHostDecision({ kind: 'exemptPlayer', playerId: 'p0' }, NOW).reason, 'ignored_illegal_decision');
  assert.equal(s.submitHostDecision({ kind: 'unanimousApproval' }, NOW).reason, 'accepted_locked');
  assert.deepEqual(s.getState().decision, { kind: 'unanimousApproval' });
  assert.equal(s.submitHostDecision({ kind: 'useDefault' }, NOW).reason, 'ignored_locked', '锁定后重复代点不改结果');
  assert.equal(s.tick(DEADLINE + 1).decision!.kind, 'unanimousApproval');
  const settled = await s.settle(finalCard());
  assert.equal(settled.status, 'send_final_via_notifier', '未发布的 fallback 最终卡交给已有 notifier');
  assert.equal(updateCalls(f).length, 0);
  assert.deepEqual(settled.state.finalPayload, buildVerdictCardMessage(finalCard(), MAP));
  assert.ok(settled.state.localText!.includes('奖池合计'));

  const f3 = defaultFetch();
  const s3 = session(options({ userIdsByPlayerId: {}, roundId: 'match-fallback-timeout' }), f3);
  await s3.start();
  assert.equal(s3.submitHostDecision({ kind: 'useDefault' }, DEADLINE + 1).reason, 'ignored_expired');
  assert.deepEqual(s3.getState().decision, { kind: 'useDefault' });
  assert.equal(s3.getState().lockedReason, 'timeout');
});

test('当事人与投票人绑定同一个 KOOK ID 时改由房主代点', async () => {
  const f = defaultFetch();
  const s = session(options({ userIdsByPlayerId: { ...MAP, p3: MAP.p0! } }), f);
  const result = await s.start();
  assert.equal(result.status, 'fallback_unpublished');
  assert.equal(result.reason, 'mapping_invalid');
  assert.equal(f.calls.length, 0);
});

test('KOOK 连接断开：切兜底后频道按钮点击不改结果，沿用原截止与原 msg_id', async () => {
  const f = defaultFetch();
  const s = session(options(), f);
  await s.start();
  const state = s.noteDisconnected();
  assert.equal(state.phase, 'fallback');
  assert.equal(state.fallbackReason, 'kook_disconnected');
  assert.equal(state.deadlineMs, DEADLINE);
  assert.equal(state.msgId, 'm-1');
  assert.equal(state.publish, 'delivered');
  assert.equal(state.maySendFinalCard, false, '已发布过卡，不能当未发布');
  assert.equal(s.handleEvent(click(s.getState().expectedButtonValues[0]!, '900001'), NOW).reason, 'ignored_not_channel');
  assert.equal((await s.start()).status, 'already_started');
  assert.equal(createCalls(f).length, 1);
  assert.equal(s.submitHostDecision({ kind: 'useDefault' }, NOW).reason, 'accepted_locked');
  assert.equal((await s.settle(finalCard())).status, 'updated');
  assert.equal(updateCalls(f).length, 1);

  const f2 = defaultFetch();
  const s2 = session(options({ roundId: 'match-disconnect-before' }), f2);
  const before = s2.noteDisconnected();
  assert.equal(before.maySendFinalCard, true);
  assert.equal(before.deadlineMs, DEADLINE);
  const started = await s2.start();
  assert.equal(started.status, 'skipped_disconnected');
  assert.equal(createCalls(f2).length, 0);
  assert.equal(s2.submitHostDecision({ kind: 'unanimousApproval' }, NOW).accepted, true);
  assert.equal((await s2.settle(finalCard('match-disconnect-before'))).status, 'send_final_via_notifier');
});

test('create 明确失败可发最终卡；送达未知不另发频道结果，保留本地结果且不当未发布', async () => {
  for (const [handler, reason] of [
    [() => jsonResponse(401, { code: 401 }), 'http_401'],
    [() => jsonResponse(429, { code: 429 }), 'http_429'],
  ] as const) {
    const f = fakeFetch(handler);
    const s = session(options({ roundId: `match-failed-${reason}` }), f);
    const started = await s.start();
    assert.equal(started.status, 'create_failed');
    assert.equal(started.reason, reason);
    assert.equal(started.state.publish, 'failed');
    assert.equal(started.state.maySendFinalCard, true, '明确失败 = 未发布');
    assert.equal(createCalls(f).length, 1);
    assert.equal(s.submitHostDecision({ kind: 'unanimousApproval' }, NOW).accepted, true);
    assert.equal((await s.settle(finalCard(`match-failed-${reason}`))).status, 'send_final_via_notifier');
    assert.equal(updateCalls(f).length, 0);
  }

  const unknowns: Array<[() => FetchResponseLike, string]> = [
    [() => { throw new Error('aborted'); }, 'network_error'],
    [() => jsonResponse(502, 'bad gateway'), 'http_502'],
    [() => jsonResponse(200, { code: 0, data: {} }), 'missing_msg_id'],
    [() => jsonResponse(200, {}), 'invalid_response'],
  ];
  for (const [handler, reason] of unknowns) {
    const f = fakeFetch(handler);
    const s = session(options({ roundId: `match-unknown-${reason}` }), f);
    const started = await s.start();
    assert.equal(started.status, 'create_unknown');
    assert.equal(started.reason, reason);
    assert.equal(started.state.publish, 'unknown');
    assert.equal(started.state.maySendFinalCard, false, 'unknown 绝不当未发布');
    assert.equal(started.state.phase, 'fallback');
    assert.equal(createCalls(f).length, 1);
    assert.equal(s.submitHostDecision({ kind: 'unanimousApproval' }, NOW).accepted, true);
    const settled = await s.settle(finalCard(`match-unknown-${reason}`));
    assert.equal(settled.status, 'skipped_create_unknown');
    assert.equal(updateCalls(f).length, 0, '不另发频道结果避免重复');
    assert.equal(createCalls(f).length, 1);
    assert.deepEqual(settled.state.finalPayload, buildVerdictCardMessage(finalCard(`match-unknown-${reason}`), MAP));
    assert.ok(settled.state.localText!.includes('奖池合计'));
    assert.equal((await s.retryUpdate()).status, 'not_retryable');
    assert.ok(!JSON.stringify(settled.state).includes(TOKEN));
  }
});

test('更新失败保留同 msg_id 供上层安全重试；重复成功更新不重发', async () => {
  const f = fakeFetch((call, index) => {
    if (call.url === KOOK_MESSAGE_CREATE_URL) return delivered('m-77');
    if (index === 1) return jsonResponse(401, { code: 401 });
    if (index === 2) return jsonResponse(500, 'oops');
    return jsonResponse(200, { code: 0 });
  });
  const s = session(options({ roundId: 'match-update-retry' }), f);
  await s.start();
  assert.equal(s.tick(DEADLINE + 1).lockedReason, 'timeout');
  const first = await s.settle(finalCard('match-update-retry'));
  assert.equal(first.status, 'update_failed');
  assert.equal(first.state.msgId, 'm-77');
  assert.equal(first.state.pendingUpdateMsgId, 'm-77');
  assert.equal((await s.retryUpdate()).status, 'update_unknown');
  assert.equal(s.getState().pendingUpdateMsgId, 'm-77');
  const third = await s.retryUpdate();
  assert.equal(third.status, 'updated');
  assert.equal(third.state.pendingUpdateMsgId, null);
  assert.equal((await s.settle(finalCard('match-update-retry'))).status, 'already_updated');
  assert.equal(updateCalls(f).length, 3);
  for (const call of updateCalls(f)) {
    assert.equal((JSON.parse(call.init.body) as { msg_id: string }).msg_id, 'm-77');
    assert.equal((JSON.parse(call.init.body) as { content: string }).content, JSON.stringify(buildVerdictCardMessage(finalCard('match-update-retry'), MAP)));
  }
  assert.equal(createCalls(f).length, 1);
  assert.equal((await s.start()).status, 'already_started');
});

test('投票卡复用官方 CardMessage 结构：分组上限、无按钮最终卡、短码不含原文', () => {
  const spec = {
    title: '标题',
    lines: ['说明'],
    buttons: Array.from({ length: 6 }, (_, i) => ({ value: `v${i}`, label: `按钮${i}` })),
  };
  const card = buildVotingCardMessage(spec);
  const groups = card[0]!.modules.filter((m) => m.type === 'action-group');
  assert.equal(groups.length, 2, '每组最多 4 个按钮');
  assert.equal(buttonsOf(card).length, 6);
  assert.ok(buttonsOf(card).every((b) => b.click === 'return-val'));
  assert.equal(buildVerdictCardMessage(finalCard(), MAP)[0]!.modules.some((m) => m.type === 'action-group'), false);
  assert.equal(JSON.stringify(buildVerdictCardMessage(finalCard(), MAP)).includes('return-val'), false);
});

test('A1 · create 在兜底锁定后晚到成功：只记 msgId，原卡 update，不补发不重开', async () => {
  const gate = deferred<FetchResponseLike>();
  const f = fakeFetch((call) => call.url === KOOK_MESSAGE_CREATE_URL
    ? gate.promise
    : jsonResponse(200, { code: 0 }));
  const s = session(options({ roundId: 'match-late-success' }), f);
  const starting = s.start();
  assert.equal(createCalls(f).length, 1);
  assert.equal(s.noteDisconnected().maySendFinalCard, false, '结果揭晓前不允许补发');
  assert.equal(s.getState().publish, 'idle');
  assert.equal(s.submitHostDecision({ kind: 'unanimousApproval' }, NOW).accepted, true);
  const settling = s.settle(finalCard('match-late-success'));
  assert.equal(updateCalls(f).length, 0, 'settle 等发布结果稳定');
  gate.resolve(delivered('m-late'));
  const [started, settled] = await Promise.all([starting, settling]);
  assert.equal(started.status, 'published');
  assert.equal(settled.status, 'updated');
  assert.equal(s.getState().phase, 'locked', '不重开 channel');
  assert.equal(s.getState().msgId, 'm-late');
  assert.equal(s.getState().maySendFinalCard, false);
  assert.equal(createCalls(f).length, 1);
  assert.equal((JSON.parse(updateCalls(f)[0]!.init.body) as { msg_id: string }).msg_id, 'm-late');
  assert.equal((await s.settle(finalCard('match-late-success'))).status, 'already_updated');
  assert.equal(updateCalls(f).length, 1);
});

test('A2 · create 晚到送达未知：保留本地结果，不补发不重开', async () => {
  const gate = deferred<FetchResponseLike>();
  const f = fakeFetch((call) => call.url === KOOK_MESSAGE_CREATE_URL
    ? gate.promise
    : jsonResponse(200, { code: 0 }));
  const s = session(options({ roundId: 'match-late-unknown' }), f);
  const starting = s.start();
  s.noteDisconnected();
  s.submitHostDecision({ kind: 'unanimousApproval' }, NOW);
  const settling = s.settle(finalCard('match-late-unknown'));
  gate.resolve(jsonResponse(502, 'bad gateway'));
  const [started, settled] = await Promise.all([starting, settling]);
  assert.equal(started.status, 'create_unknown');
  assert.equal(settled.status, 'skipped_create_unknown');
  assert.equal(s.getState().publish, 'unknown');
  assert.equal(s.getState().phase, 'locked');
  assert.equal(s.getState().maySendFinalCard, false);
  assert.deepEqual(settled.state.finalPayload, buildVerdictCardMessage(finalCard('match-late-unknown'), MAP));
  assert.ok(settled.state.localText!.includes('奖池合计'));
  assert.equal(createCalls(f).length, 1);
  assert.equal(updateCalls(f).length, 0);
  assert.equal((await s.retryUpdate()).status, 'not_retryable');
});

test('A3 · create 晚到明确被拒：才允许补发最终卡', async () => {
  const gate = deferred<FetchResponseLike>();
  const f = fakeFetch((call) => call.url === KOOK_MESSAGE_CREATE_URL
    ? gate.promise
    : jsonResponse(200, { code: 0 }));
  const s = session(options({ roundId: 'match-late-failed' }), f);
  const starting = s.start();
  s.noteDisconnected();
  s.submitHostDecision({ kind: 'unanimousApproval' }, NOW);
  const settling = s.settle(finalCard('match-late-failed'));
  gate.resolve(jsonResponse(401, { code: 401 }));
  const [started, settled] = await Promise.all([starting, settling]);
  assert.equal(started.status, 'create_failed');
  assert.equal(settled.status, 'send_final_via_notifier');
  assert.equal(s.getState().maySendFinalCard, true);
  assert.equal(createCalls(f).length, 1);
  assert.equal(updateCalls(f).length, 0);
});

test('A4 · 提前 tick 超时后 start 不发待投票卡', async () => {
  const f = defaultFetch();
  const s = session(options({ roundId: 'match-expired-before-start' }), f);
  assert.equal(s.tick(DEADLINE).lockedReason, 'timeout', 'at>=deadline 统一算超时');
  const started = await s.start();
  assert.equal(started.status, 'skipped_expired');
  assert.equal(started.state.maySendFinalCard, true);
  assert.equal(createCalls(f).length, 0);
  assert.equal((await s.settle(finalCard('match-expired-before-start'))).status, 'send_final_via_notifier');
  assert.equal(updateCalls(f).length, 0);
});

test('B · 锁定快照稳定：重复 settle / retryUpdate 不换账单，错 roundId 卡被拒', async () => {
  const f = fakeFetch((call, index) => {
    if (call.url === KOOK_MESSAGE_CREATE_URL) return delivered('m-snap');
    if (index === 1) return jsonResponse(500, 'oops');
    return jsonResponse(200, { code: 0 });
  });
  const s = session(options({ roundId: 'match-snapshot' }), f);
  await s.start();
  assert.equal(s.tick(DEADLINE).lockedReason, 'timeout');
  const wrong = await s.settle(finalCard('other-match'));
  assert.equal(wrong.status, 'wrong_round_id');
  assert.equal(wrong.state.finalPayload, null);
  assert.equal(updateCalls(f).length, 0);
  const first = await s.settle(finalCard('match-snapshot'));
  assert.equal(first.status, 'update_unknown');
  const payload = first.state.finalPayload;
  const text = first.state.localText;
  const changed = { ...finalCard('match-snapshot'), title: '别的账单', totalPoolYuan: 999 };
  const second = await s.settle(changed);
  assert.equal(second.status, 'updated');
  assert.deepEqual(second.state.finalPayload, payload);
  assert.equal(second.state.localText, text);
  assert.equal((await s.settle(finalCard('other-match'))).status, 'wrong_round_id');
  assert.equal((await s.retryUpdate()).status, 'already_updated');
  assert.equal(updateCalls(f).length, 2);
  for (const call of updateCalls(f)) {
    const body = JSON.parse(call.init.body) as { msg_id: string; content: string };
    assert.equal(body.msg_id, 'm-snap');
    assert.equal(body.content, JSON.stringify(payload), '同一账单快照');
  }
  assert.equal(createCalls(f).length, 1);
});

test('待投票卡说明 V2 触发线、当事人依据、通过后的流向及五人摘要', async () => {
  const f = defaultFetch();
  const scored = {
    algorithmVersion: 'v2' as const,
    scores: mockVerdictCard().scoreBoard!.map((player, i) => ({
      ...player, ...PLAYERS[i], normalizedScore: i === 3 ? 69.9 : 107.5,
      reasons: i === 3 ? ['有效 KDA 扣分'] : player.reasons,
    })),
    highlights: [],
  };
  const vote = session(options({
    scored, amounts: { lightYuan: 2, heavyYuan: 5, atonementYuan: 7, consolationPerPlayerYuan: 1 },
  }), f);
  assert.equal((await vote.start()).status, 'published');
  const body = (JSON.parse(f.calls[0]!.init.body) as { content: string }).content;
  assert.match(body, /归一化分低于 70 · 有效 KDA 扣分/);
  assert.match(body, /通过后 · AD 发 7 元 \/ 4 包，限其余四人抢/);
  assert.match(body, /五人评分与依据/);
  assert.match(body, /AD · AD（Jinx） · 69.9 · 突破口/);
  assert.ok(body.length <= 8000);
});

test('P0-9 公审或功过相抵当事人没绑定时，四名合资格投票人仍正常发频道投票卡', async () => {
  const { p3: _subject, ...fourVoters } = MAP;
  for (const verdict of ['atonement', 'offset'] as const) {
    const f = defaultFetch();
    const vote = session(options({
      request: { kind: 'unanimousVote', verdict, subject: PLAYERS[3]! },
      userIdsByPlayerId: fourVoters,
    }), f);
    assert.equal((await vote.start()).status, 'published');
    assert.equal(vote.getState().phase, 'channel');
    assert.equal(createCalls(f).length, 1);
    assert.deepEqual(vote.getState().eligiblePlayerIds, ['p0', 'p1', 'p2', 'p4']);
  }
});

test('四人表决不能忽略缺失的投票人映射', async () => {
  const { p2: _missing, ...incomplete } = MAP;
  const f = defaultFetch();
  const s = session(options({ userIdsByPlayerId: incomplete }), f);
  assert.equal((await s.start()).status, 'fallback_unpublished');
  assert.equal(createCalls(f).length, 0);
  assert.equal(s.submitHostDecision({ kind: 'useDefault' }, NOW).reason, 'accepted_locked');
  assert.deepEqual(s.getState().decision, { kind: 'useDefault' });
});

test('功过相抵投票卡同步免死与实付金额，免死队友仍须投出关键第四票', async () => {
  for (const [enabled, all, amount, message] of [
    [true, false, 2, /打野 高光免死，仍需投票，无需发包。.*3 人各发 2 元给 AD（共 6 元）/],
    [false, false, 2, /4 人各发 2 元给 AD（共 8 元）/],
    [true, true, 2, /四名队友均高光免死，通过后也无需发包/],
    [true, false, 0, /安慰包额度为 0 元，通过后也无需发包/],
  ] as const) {
    const f = defaultFetch();
    const vote = session(options({
      request: { kind: 'unanimousVote', verdict: 'offset', subject: PLAYERS[3]! },
      scored: {
        scores: mockVerdictCard().scoreBoard!.map((player, i) => ({
          ...player, ...PLAYERS[i]!, normalizedScore: i === 3 ? 120 : 95,
          hasImmunity: i !== 3 && (all || i === 1),
        })),
        highlights: [],
      },
      highlightImmunity: enabled,
      amounts: { lightYuan: 2, heavyYuan: 5, atonementYuan: 5, consolationPerPlayerYuan: amount },
    }), f);
    const started = await vote.start();
    assert.deepEqual(started.state.eligiblePlayerIds, ['p0', 'p1', 'p2', 'p4']);
    const card = cardOf(createCalls(f)[0]!);
    assert.match(JSON.stringify(card), message);
    assert.equal(JSON.stringify(card).includes(' / 免死'), enabled);
    const approve = buttonsOf(card)[0]!;
    assert.equal(approve.text.content, all || !amount ? '同意判定' : '同意发包');
    for (const voter of ['p0', 'p2', 'p4']) {
      assert.equal(vote.handleEvent(click(approve.value, MAP[voter]!), NOW + 1).state.phase, 'channel');
    }
    assert.equal(vote.handleEvent(click(approve.value, MAP.p1!), NOW + 2).state.decision?.kind, 'unanimousApproval');
  }
});
