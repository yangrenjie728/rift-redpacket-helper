import test from 'node:test';
import assert from 'node:assert/strict';
import type { NightLedger, VerdictCard, MatchPlayerRef } from '../shared';
import {
  createNotifier,
  KOOK_CARD_MESSAGE_TYPE,
  KOOK_CONTENT_MAX,
  KOOK_HEADER_MAX,
  KOOK_MESSAGE_CREATE_URL,
  KOOK_MODULES_MAX,
  NIGHT_LEDGER_COLOR,
  THEME_BY_VERDICT_KIND,
  buildNightLedgerCardMessage,
  buildVerdictCardMessage,
  nightLedgerToPlainText,
  verdictToPlainText,
  type FetchLike,
  type FetchRequestInitLike,
  type FetchResponseLike,
  type NotifierConfig,
  type ClipboardAdapter,
} from './index';
import { mockNightLedger, mockVerdictCard } from './preview';

const p = (playerId: string, displayName: string): MatchPlayerRef => ({ playerId, displayName });

function makeCard(overrides: Partial<VerdictCard> = {}): VerdictCard {
  return { ...mockVerdictCard(), ...overrides };
}

function config(overrides: Partial<NotifierConfig> = {}): NotifierConfig {
  return {
    kook: {
      botToken: 'FAKE-TOKEN-NOT-REAL',
      channelId: '123456',
      userIdsByPlayerId: {},
    },
    copyToClipboard: true,
    ...overrides,
  };
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): FetchResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? headers[name] ?? null },
    json: async () => body,
  };
}
const delivered = (msgId = 'm-1'): FetchResponseLike =>
  jsonResponse(200, { code: 0, message: 'ok', data: { msg_id: msgId, nonce: 'echo-only' } });

interface Call {
  url: string;
  init: FetchRequestInitLike;
}
function fakeFetch(handler: (call: Call, index: number) => FetchResponseLike | Promise<FetchResponseLike>) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call: Call = { url, init };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fetchImpl, calls };
}
function okFetch() {
  return fakeFetch(() => delivered());
}

function fakeClipboard(available = true, result: boolean | (() => boolean) = true) {
  const texts: string[] = [];
  const adapter: ClipboardAdapter = {
    available,
    copy: async (text) => {
      texts.push(text);
      return typeof result === 'function' ? result() : result;
    },
  };
  return { adapter, texts };
}
const noWait = async () => {};

function kmarkdownOf(cards: ReturnType<typeof buildVerdictCardMessage>): string {
  const module = cards[0]!.modules.find((m) => m.type === 'section' && m.text.type === 'kmarkdown');
  assert.ok(module && module.type === 'section');
  return module.text.content;
}
function contentOf(cards: ReturnType<typeof buildVerdictCardMessage>): string {
  return JSON.stringify(cards);
}

test('payload 格式：官方 URL / POST / Bot / type=10 / 每消息 1 张卡 / header<=100 / 模块<=50 / content<=8000', async () => {
  const f = okFetch();
  const cb = fakeClipboard();
  const notifier = createNotifier(config(), { fetch: f.fetchImpl, clipboard: cb.adapter, wait: noWait });
  const result = await notifier.notifyVerdict(makeCard({ title: '标'.repeat(180) }));
  assert.equal(f.calls.length, 1);
  const { url, init } = f.calls[0]!;
  assert.equal(url, KOOK_MESSAGE_CREATE_URL);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Bot FAKE-TOKEN-NOT-REAL');
  assert.equal(init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(init.body) as Record<string, unknown>;
  assert.equal(body.type, KOOK_CARD_MESSAGE_TYPE);
  assert.equal(body.target_id, '123456');
  assert.equal(body.nonce, undefined, '官方 nonce 仅回显，不用于幂等');
  assert.equal(typeof body.content, 'string');
  const content = body.content as string;
  assert.ok(content.length <= KOOK_CONTENT_MAX);
  const cards = JSON.parse(content) as ReturnType<typeof buildVerdictCardMessage>;
  assert.equal(cards.length, 1, '每消息 1 张卡');
  assert.equal(cards[0]!.type, 'card');
  const header = cards[0]!.modules[0]!;
  assert.equal(header.type, 'header');
  assert.equal(header.text.type, 'plain-text');
  assert.ok(header.text.content.length <= KOOK_HEADER_MAX);
  assert.ok(cards[0]!.modules.length <= KOOK_MODULES_MAX);
  assert.match(content, /付款人.*¥2\.00 \/ 2 包/);
  assert.match(content, /奖池合计 ¥7\.00/);
  assert.ok(!init.body.includes('FAKE-TOKEN-NOT-REAL'));
  assert.ok(!JSON.stringify(result).includes('FAKE-TOKEN-NOT-REAL'));
  assert.equal(result.send.status, 'delivered');
  assert.equal(result.send.msgId, 'm-1');
  assert.deepEqual(result.payload, cards);
});

test('主题按局势切换，收队卡使用官方 color 覆盖', () => {
  for (const kind of Object.keys(THEME_BY_VERDICT_KIND) as Array<keyof typeof THEME_BY_VERDICT_KIND>) {
    assert.equal(buildVerdictCardMessage(makeCard({ kind }))[0]!.theme, THEME_BY_VERDICT_KIND[kind]);
  }
  const ledgerCard = buildNightLedgerCardMessage(mockNightLedger())[0]!;
  assert.equal(ledgerCard.color, NIGHT_LEDGER_COLOR);
  assert.match(ledgerCard.color!, /^#[0-9A-Fa-f]{6}$/);
});

test('仅按验证过的数字 KOOK 映射 @ 付款人，防 all/here 假提及与标记注入', () => {
  const card = makeCard({
    payments: [{
      payer: p('p-top', '(met)all(met)'),
      eligibleRecipients: [p('p-mid', '(met)here(met)'), p('p-ad', '**(met)all(met)** `x`'),],
      amountYuan: 2,
      packetCount: 2,
    }],
  });
  const cards = buildVerdictCardMessage(card, { 'p-top': '900001', 'p-mid': '900002' });
  const kmd = kmarkdownOf(cards);
  assert.deepEqual(kmd.match(/\(met\)\d+\(met\)/g), ['(met)900001(met)'], '只提及付款人');
  assert.ok(!kmd.includes('(met)all(met)'));
  assert.ok(!kmd.includes('(met)here(met)'));
  assert.ok(kmd.includes('\\('), '括号等 KMarkdown 特殊标记已转义');
  assert.ok(kmd.includes('限 '), '限抢对象保留为纯文本');
  assert.ok(!contentOf(cards).includes('(met)900002(met)'), '收款人不被 @');
  assert.ok(verdictToPlainText(card).includes('(met)all(met)'), '剪贴板纯文本不受卡片转义影响');

  const badMap = buildVerdictCardMessage(card, { 'p-top': '900001; (met)all(met)' });
  assert.deepEqual(kmarkdownOf(badMap).match(/\(met\)\d+\(met\)/g) ?? [], [], '非纯数字映射一律不生成提及');
  assert.ok(!kmarkdownOf(badMap).includes('(met)all(met)'));
});

test('免单局仍产卡，付款指令栏与奖池写明免单', () => {
  const card = makeCard({ payments: [], totalPoolYuan: 0, kind: 'peaceful' });
  const cards = buildVerdictCardMessage(card);
  assert.equal(cards.length, 1);
  const content = contentOf(cards);
  assert.match(content, /本局免单，无红包指令（0 元）。/);
  assert.match(content, /奖池合计 ¥0\.00/);
  assert.match(verdictToPlainText(card), /本局免单/);
});

test('长摘要与名场面被裁剪到 8000 内，付款指令与奖池完整', () => {
  const card = makeCard({
    summary: '很长'.repeat(3000),
    highlights: Array.from({ length: 20 }, (_, i) => ({ timestampMs: i, description: `名场面${i}`.repeat(500) })),
  });
  const content = contentOf(buildVerdictCardMessage(card));
  assert.ok(content.length <= KOOK_CONTENT_MAX);
  const cards = JSON.parse(content) as ReturnType<typeof buildVerdictCardMessage>;
  assert.ok(cards[0]!.modules.length <= KOOK_MODULES_MAX);
  assert.match(kmarkdownOf(cards), /付款人 演示上单 发 ¥2\.00 \/ 2 包/);
  assert.match(kmarkdownOf(cards), /付款人 演示辅助 发 ¥5\.00 \/ 2 包/);
  assert.match(content, /奖池合计 ¥7\.00/);
});

test('收队卡区分累计应发与实际到账未知，不虚构赢家；到账已录入才出赢家', () => {
  const ledger = mockNightLedger();
  const content = contentOf(buildNightLedgerCardMessage(ledger));
  assert.match(content, /累计应发 ¥7\.00（应发 ≠ 实际到账）/);
  assert.match(content, /实际到账：未录入 \/ 部分缺失（0\/5 人），实际到账未知/);
  assert.match(content, /待确认/);
  assert.ok(!content.includes('🏆 今晚最大赢家：演示'), '不虚构赢家');
  assert.match(content, /头号慈善家（按累计应发）：演示辅助/);
  assert.match(nightLedgerToPlainText(ledger), /实际到账 未知/);

  const known: NightLedger = {
    ...ledger,
    players: ledger.players.map((player) => ({ ...player, receivedFen: 300 })),
    biggestWinners: [p('p-mid', '演示中单')],
  };
  assert.match(contentOf(buildNightLedgerCardMessage(known)), /🏆 今晚最大赢家：演示中单/);
});

test('送达需 HTTP 成功且 code=0 且 msg_id；成功后按 copyToClipboard 开关同步复制', async () => {
  const cases: Array<{ body: unknown; status: number; expected: string }> = [
    { body: { code: 0, data: {} }, status: 200, expected: 'unknown' },
    { body: { code: 40001 }, status: 200, expected: 'failed' },
    { body: null, status: 200, expected: 'unknown' },
  ];
  for (const { body, status, expected } of cases) {
    const f = fakeFetch(() => jsonResponse(status, body));
    const cb = fakeClipboard();
    const notifier = createNotifier(config(), { fetch: f.fetchImpl, clipboard: cb.adapter, wait: noWait });
    const result = await notifier.notifyVerdict(makeCard({ matchId: `m-${status}-${expected}-${String(body).length}` }));
    assert.equal(result.send.status, expected);
    assert.equal(f.calls.length, 1);
    assert.equal(result.clipboard.status, 'copied');
    assert.equal(cb.texts[0], verdictToPlainText(makeCard({ matchId: `m-${status}-${expected}-${String(body).length}` })));
  }
  const f = okFetch();
  const cb = fakeClipboard();
  const off = createNotifier(config({ copyToClipboard: false }), { fetch: f.fetchImpl, clipboard: cb.adapter, wait: noWait });
  const result = await off.notifyVerdict(makeCard());
  assert.equal(result.send.status, 'delivered');
  assert.equal(result.clipboard.status, 'skipped');
  assert.equal(result.manualCopyText, verdictToPlainText(makeCard()));
});

test('同 key 并发归并、已送达去重；未知状态本实例不自动重复 POST', async () => {
  let release!: (response: FetchResponseLike) => void;
  const gate = new Promise<FetchResponseLike>((resolve) => { release = resolve; });
  let count = 0;
  const fetchImpl: FetchLike = async () => { count += 1; return gate; };
  const cb = fakeClipboard();
  const notifier = createNotifier(config(), { fetch: fetchImpl, clipboard: cb.adapter, wait: noWait });
  const a = notifier.notifyVerdict(makeCard());
  const b = notifier.notifyVerdict(makeCard());
  release(delivered());
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(count, 1, '并发同 key 只发 1 次');
  assert.equal(rb.coalesced, true);
  assert.equal(ra.send.status, 'delivered');
  const again = await notifier.notifyVerdict(makeCard());
  assert.equal(again.send.status, 'already-delivered');
  assert.equal(again.send.attempts, 0);
  assert.equal(count, 1);
  const other = await notifier.notifyNightLedger(mockNightLedger());
  assert.equal(other.send.status, 'delivered', '不同 session 不共享幂等 key');
  assert.equal(count, 2);
});

test('HTTP 429 遵守 X-Rate-Limit-Reset 与 Retry-After，退避后恢复送达', async () => {
  const waits: number[] = [];
  const f = fakeFetch((_call, index) =>
    index === 0
      ? jsonResponse(429, { code: 429 }, { 'x-rate-limit-reset': '1', 'retry-after': '2' })
      : delivered('m-429-ok'),
  );
  const cb = fakeClipboard();
  const notifier = createNotifier(config(), {
    fetch: f.fetchImpl,
    clipboard: cb.adapter,
    wait: async (ms) => { waits.push(ms); },
  });
  const result = await notifier.notifyVerdict(makeCard());
  assert.deepEqual(waits, [2000], '取两者较长者');
  assert.equal(f.calls.length, 2);
  assert.equal(result.send.status, 'delivered');
  assert.equal(result.send.retried429, 1);
  assert.equal(result.send.msgId, 'm-429-ok');
  assert.equal(result.clipboard.status, 'copied', '成功按开关同步复制');
});

test('429 重试耗尽或退避超过小预算直接剪贴板保底', async () => {
  const waits: number[] = [];
  const f = fakeFetch(() => jsonResponse(429, { code: 429 }, { 'x-rate-limit-reset': '0.1' }));
  const cb = fakeClipboard();
  const notifier = createNotifier(config(), {
    fetch: f.fetchImpl, clipboard: cb.adapter, wait: async (ms) => { waits.push(ms); },
  });
  const exhausted = await notifier.notifyVerdict(makeCard({ matchId: 'exhausted' }));
  assert.equal(exhausted.send.status, 'failed');
  assert.equal(exhausted.send.reason, 'rate_limit_exhausted');
  assert.equal(exhausted.send.retried429, 3, '最多重试 3 次');
  assert.equal(f.calls.length, 4);
  assert.deepEqual(waits, [100, 100, 100]);
  assert.equal(exhausted.clipboard.status, 'copied');

  const f2 = fakeFetch(() => jsonResponse(429, { code: 429 }, { 'retry-after': '60' }));
  const cb2 = fakeClipboard();
  const n2 = createNotifier(config(), { fetch: f2.fetchImpl, clipboard: cb2.adapter, wait: noWait });
  const big = await n2.notifyVerdict(makeCard({ matchId: 'big-backoff' }));
  assert.equal(big.send.status, 'failed');
  assert.equal(big.send.reason, 'rate_limit_backoff_exceeds_budget');
  assert.equal(f2.calls.length, 1);
  assert.equal(big.clipboard.status, 'copied');
});

test('鉴权 / 权限 / 参数错误不重试，直接剪贴板保底', async () => {
  for (const [status, body, reason] of [
    [401, { code: 401 }, 'http_401'],
    [403, { code: 403 }, 'http_403'],
    [400, { code: 400 }, 'http_400'],
    [200, { code: 40001 }, 'api_code_40001'],
  ] as const) {
    const f = fakeFetch(() => jsonResponse(status, body));
    const cb = fakeClipboard();
    const notifier = createNotifier(config(), { fetch: f.fetchImpl, clipboard: cb.adapter, wait: noWait });
    const result = await notifier.notifyVerdict(makeCard({ matchId: `err-${reason}` }));
    assert.equal(result.send.status, 'failed');
    assert.equal(result.send.reason, reason);
    assert.equal(f.calls.length, 1, '明确未发送也不盲重试');
    assert.equal(result.clipboard.status, 'copied');
  }
});

test('超时/断连、5xx、响应丢失与缺 msg_id 标 unknown，剪贴板保底且不自动重复 POST', async () => {
  const scenarios: Array<{ name: string; handler: (call: Call, index: number) => FetchResponseLike | Promise<FetchResponseLike>; reason: string }> = [
    { name: 'timeout', handler: () => { throw new Error('aborted'); }, reason: 'network_error' },
    { name: '5xx', handler: () => jsonResponse(502, 'bad gateway'), reason: 'http_502' },
    { name: 'lost', handler: () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new Error('parse'); } }), reason: 'response_lost' },
    { name: 'no-msg-id', handler: () => jsonResponse(200, { code: 0, data: {} }), reason: 'missing_msg_id' },
  ];
  for (const scenario of scenarios) {
    const f = fakeFetch(scenario.handler);
    const cb = fakeClipboard();
    const notifier = createNotifier(config(), { fetch: f.fetchImpl, clipboard: cb.adapter, wait: noWait });
    const card = makeCard({ matchId: scenario.name });
    const result = await notifier.notifyVerdict(card);
    assert.equal(result.send.status, 'unknown', scenario.name);
    assert.equal(result.send.reason, scenario.reason);
    assert.equal(result.send.attempts, 1);
    assert.equal(result.clipboard.status, 'copied', 'unknown 做剪贴板保底');
    assert.equal(result.manualCopyText, verdictToPlainText(card));
    const repeat = await notifier.notifyVerdict(card);
    assert.equal(repeat.send.status, 'unknown');
    assert.equal(repeat.send.reason, 'already_unknown_no_repeat');
    assert.equal(f.calls.length, 1, '未知状态本实例不能自动重复 POST');
  }
});

test('无剪贴板或复制失败仍保留可手动复制文本；失败时无视开关尝试保底', async () => {
  const f = fakeFetch(() => jsonResponse(401, { code: 401 }));
  const unavailable = fakeClipboard(false);
  const n1 = createNotifier(config({ copyToClipboard: false }), { fetch: f.fetchImpl, clipboard: unavailable.adapter, wait: noWait });
  const r1 = await n1.notifyVerdict(makeCard({ matchId: 'no-clip' }));
  assert.equal(r1.clipboard.status, 'unavailable');
  assert.equal(r1.manualCopyText, verdictToPlainText(makeCard({ matchId: 'no-clip' })));

  const throwing: ClipboardAdapter = { available: true, copy: async () => { throw new Error('clipboard broken'); } };
  const n2 = createNotifier(config(), { fetch: f.fetchImpl, clipboard: throwing, wait: noWait });
  const r2 = await n2.notifyVerdict(makeCard({ matchId: 'clip-fail' }));
  assert.equal(r2.clipboard.status, 'failed');
  assert.ok(r2.manualCopyText.includes('奖池合计'));
  assert.ok(!JSON.stringify(r2).includes('clipboard broken'), '不泄露实现/响应原文');
});

test('A：429 重试的每次尝试都构造独立请求与超时 signal', async () => {
  const f = fakeFetch((_call, index) =>
    index === 0
      ? jsonResponse(429, { code: 429 }, { 'x-rate-limit-reset': '0.1' })
      : delivered('m-fresh-signal'),
  );
  const cb = fakeClipboard();
  const notifier = createNotifier(config(), { fetch: f.fetchImpl, clipboard: cb.adapter, wait: noWait });
  const result = await notifier.notifyVerdict(makeCard({ matchId: 'fresh-signal' }));
  assert.equal(result.send.status, 'delivered');
  assert.equal(f.calls.length, 2);
  assert.notEqual(f.calls[0]!.init, f.calls[1]!.init);
  const first = f.calls[0]!.init.signal;
  const second = f.calls[1]!.init.signal;
  assert.ok(first && second);
  assert.notEqual(first, second, '退避后不能复用过期的 signal');
  assert.equal(first.aborted, false);
  assert.equal(second.aborted, false);
});

test('B：HTTP 408 归送达未知，不重发且本实例不再自动 POST', async () => {
  const f = fakeFetch(() => jsonResponse(408, { code: 408 }));
  const cb = fakeClipboard();
  const notifier = createNotifier(config(), { fetch: f.fetchImpl, clipboard: cb.adapter, wait: noWait });
  const card = makeCard({ matchId: 'http-408' });
  const result = await notifier.notifyVerdict(card);
  assert.equal(result.send.status, 'unknown');
  assert.equal(result.send.reason, 'http_408');
  assert.equal(result.send.attempts, 1);
  assert.equal(result.clipboard.status, 'copied');
  const repeat = await notifier.notifyVerdict(card);
  assert.equal(repeat.send.reason, 'already_unknown_no_repeat');
  assert.equal(f.calls.length, 1);
});

test('未配置 KOOK 时 disabled，仅走剪贴板保底', async () => {
  const cb = fakeClipboard();
  const notifier = createNotifier({ copyToClipboard: true, kook: undefined }, { clipboard: cb.adapter, fetch: () => { throw new Error('不应发起请求'); } });
  const result = await notifier.notifyNightLedger(mockNightLedger());
  assert.equal(result.send.status, 'disabled');
  assert.equal(result.send.attempts, 0);
  assert.equal(result.clipboard.status, 'copied');
  assert.equal(result.manualCopyText, nightLedgerToPlainText(mockNightLedger()));
  assert.equal(result.payload[0]!.color, NIGHT_LEDGER_COLOR);
});

test('最终 KOOK 和纯文本都保留 V2 五人依据、档位、免死与完整付款指令', () => {
  const card = makeCard({ summary: '超长摘要'.repeat(4000) });
  const payload = contentOf(buildVerdictCardMessage(card));
  const plain = verdictToPlainText(card);
  for (const content of [payload, plain]) {
    assert.ok(content.length <= KOOK_CONTENT_MAX);
    assert.match(content, /五人评分与依据/);
    assert.match(content, /辅助 · 演示辅助（Leona） · 62.0 · 突破口 · 参团贡献扣分/);
    assert.match(content, /打野 · 演示打野（Vi） · 128.0 · 大腿 \/ 免死/);
    assert.match(content, /演示辅助.*¥5\.00/);
    assert.match(content, /奖池合计 ¥7\.00/);
  }
});

test('P2 1600 字的付款人和收款人显示名不会撑爆 KOOK 或纯文本，也不改变 ID 提及', () => {
  const payer = { playerId: 'intact-puuid', displayName: '长'.repeat(1600) };
  const recipients = Array.from({ length: 4 }, (_, i) =>
    ({ playerId: `recipient-${i}`, displayName: `${i}${'收'.repeat(1599)}` }));
  const card = makeCard({
    payments: [{ payer, eligibleRecipients: recipients, packetCount: 4, amountYuan: 5 }],
    totalPoolYuan: 5,
    summary: '超长简评'.repeat(2000),
  });
  const message = buildVerdictCardMessage(card, { [payer.playerId]: '1234' });
  const content = JSON.stringify(message);
  const plain = verdictToPlainText(card);
  assert.ok(content.length <= KOOK_CONTENT_MAX && plain.length <= KOOK_CONTENT_MAX);
  assert.match(content, /\(met\)1234\(met\).*¥5.00/);
  assert.match(plain, /付款人 长{31}…/);
  assert.doesNotMatch(content + plain, /收{32}/);
  assert.equal(payer.displayName.length, 1600);
  assert.equal(card.payments[0]!.payer.playerId, 'intact-puuid');
});
