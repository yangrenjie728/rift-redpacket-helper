import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppConfigSchema, type MatchPlayerRef } from '../shared';
import {
  buildOpeningCardMessage,
  createOpeningClaimSession,
  KOOK_BUTTONS_PER_GROUP,
  KOOK_MESSAGE_CREATE_URL,
  KOOK_MESSAGE_UPDATE_URL,
  openingButtonValue,
  type FetchLike,
} from './index';

const defaultAmounts = AppConfigSchema.parse({}).amounts;

const PLAYERS: MatchPlayerRef[] = [
  { playerId: 'puuid-1', displayName: '上单大号' },
  { playerId: 'puuid-2', displayName: '打野大号' },
  { playerId: 'puuid-3', displayName: '中单新小号' },
  { playerId: 'puuid-4', displayName: 'AD大号' },
  { playerId: 'puuid-5', displayName: '辅助大号' },
];

test('开盘认领卡：5 人认领按钮自动拆成 4 + 1 两组 action-group，老号自动带出', () => {
  const card = buildOpeningCardMessage({
    sessionId: 'night-01',
    channelId: '777888',
    amounts: defaultAmounts,
    players: PLAYERS,
    userIdsByPlayerId: { 'puuid-1': '1001', 'puuid-2': '1002' },
  });
  const groups = card[0].modules.filter((m) => m.type === 'action-group');
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.elements.length, KOOK_BUTTONS_PER_GROUP);
  assert.equal(groups[1]!.elements.length, 1);

  const json = JSON.stringify(card);
  assert.ok(json.includes('(met)1001(met)'));
  assert.ok(json.includes('待认领'));
  assert.ok(json.includes('微躺 ¥2'));
  assert.match(json, /低于 80 分为突破口，80 至不足 85 分为微躺.*超过 115 分可抢/);
});

test('小号自助认领：绑定新 puuid 保留历史大号（一人多号记忆）并原地 update 原卡', async () => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const mockFetch: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ url, body });
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        code: 0,
        data: url === KOOK_MESSAGE_CREATE_URL ? { msg_id: 'open-msg-1' } : {},
      }),
    };
  };

  const session = createOpeningClaimSession(
    {
      sessionId: 'night-01',
      channelId: '777888',
      botToken: 'secret-token',
      amounts: defaultAmounts,
      players: PLAYERS,
      // 队友 1003 历史上已有大号 puuid-3-main
      initialBindings: { 'puuid-3-main': '1003', 'puuid-1': '1001' },
    },
    { fetch: mockFetch },
  );

  const startRes = await session.start();
  assert.equal(startRes.status, 'delivered');
  assert.equal(startRes.state.msgId, 'open-msg-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, KOOK_MESSAGE_CREATE_URL);

  // 队友 1003 在 KOOK 点击「中单新小号」认领按钮
  const claimRes = session.handleEvent({
    s: 0,
    d: {
      extra: {
        type: 'message_btn_click',
        body: {
          msg_id: 'open-msg-1',
          target_id: '777888',
          user_id: '1003',
          value: openingButtonValue('night-01', '777888', 'puuid-3'),
        },
      },
    },
  });
  assert.equal(claimRes.accepted, true);
  assert.equal(claimRes.playerId, 'puuid-3');

  // 持久化映射同时保留大号与新小号
  const persisted = session.getPersistentBindings();
  assert.equal(persisted['puuid-3-main'], '1003');
  assert.equal(persisted['puuid-3'], '1003');

  // 原地 update 同一 msg_id
  const syncRes = await session.syncCard();
  assert.equal(syncRes.status, 'updated');
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.url, KOOK_MESSAGE_UPDATE_URL);
  assert.equal(calls[1]!.body.msg_id, 'open-msg-1');
  assert.ok(String(calls[1]!.body.content).includes('(met)1003(met)'));
});

test('安全校验与房主桌面兜底：错消息/错频道拒绝，房主可随时改绑与清空', async () => {
  const mockFetch: FetchLike = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ code: 0, data: { msg_id: 'open-msg-2' } }),
  });
  const session = createOpeningClaimSession(
    {
      sessionId: 'night-02',
      channelId: '777888',
      botToken: 'secret-token',
      amounts: defaultAmounts,
      players: PLAYERS,
    },
    { fetch: mockFetch },
  );
  await session.start();

  // 错频道点击被拒绝
  const wrongChannel = session.handleEvent({
    s: 0,
    d: {
      extra: {
        type: 'message_btn_click',
        body: {
          msg_id: 'open-msg-2',
          target_id: '999999',
          user_id: '1004',
          value: openingButtonValue('night-02', '777888', 'puuid-4'),
        },
      },
    },
  });
  assert.equal(wrongChannel.accepted, false);
  assert.equal(wrongChannel.reason, 'wrong_channel');

  // 房主桌面兜底改绑 & 拒绝非法非数字 ID
  assert.equal(session.overrideBinding('puuid-4', 'not-a-number').accepted, false);
  const override = session.overrideBinding('puuid-4', '1004');
  assert.equal(override.accepted, true);
  assert.equal(override.state.bindings['puuid-4'], '1004');

  const cleared = session.overrideBinding('puuid-4', null);
  assert.equal(cleared.accepted, true);
  assert.equal(cleared.state.bindings['puuid-4'], undefined);
});
