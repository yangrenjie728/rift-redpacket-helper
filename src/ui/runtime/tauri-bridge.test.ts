import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { AppConfigSchema, type MatchPlayerRef } from '../../shared';
import {
  createNotifier,
  createOpeningClaimSession,
  createVotingSession,
  openingButtonValue,
  type KookButtonClickEvent,
} from '../../notifier';
import { createReadOnlyCollector } from '../../lcu';
import {
  createTauriClipboard,
  createTauriKookFetch,
  createTauriLcuClient,
  saveNativeAnonymizedJson,
  startNativeKookGateway,
  startNativeLcuWatcher,
  type TauriTransport,
} from './tauri-bridge';

const PLAYERS: MatchPlayerRef[] = [
  { playerId: 'p1', displayName: '上单' },
  { playerId: 'p2', displayName: '打野' },
  { playerId: 'p3', displayName: '中单' },
  { playerId: 'p4', displayName: 'AD' },
  { playerId: 'p5', displayName: '辅助' },
];

test('Tauri 原生桥接：KOOK HTTP 代理 + 原生剪贴板保底 + WebSocket 驱动 T05B 投票与 T05C 开盘认领', async () => {
  const invoked: { cmd: string; args?: Record<string, unknown> }[] = [];
  const listeners = new Map<string, (event: { payload: unknown }) => void>();

  const transport: TauriTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      invoked.push({ cmd, args });
      if (cmd === 'kook_post_json') {
        const isCreate = String(args?.url).endsWith('/create');
        return {
          ok: true,
          status: 200,
          retryAfter: null,
          rateLimitReset: null,
          json: { code: 0, data: isCreate ? { msg_id: `native-msg-${invoked.length}` } : {} },
        } as T;
      }
      if (cmd === 'clipboard_write_text') {
        return true as T;
      }
      if (cmd === 'kook_ws_start') {
        return { connected: true, reason: null } as T;
      }
      return undefined as T;
    },
    async listen<T>(event: string, handler: (event: { payload: T }) => void) {
      listeners.set(event, handler as (event: { payload: unknown }) => void);
      return () => {
        listeners.delete(event);
      };
    },
  };

  const nativeFetch = createTauriKookFetch(transport);
  const nativeClipboard = createTauriClipboard(transport);

  // 1. Notifier 走原生 HTTP + 原生剪贴板
  const config = AppConfigSchema.parse({
    kook: {
      botToken: 'secret-native-token',
      channelId: '123456',
      userIdsByPlayerId: { p1: '101', p2: '102', p3: '103', p4: '104', p5: '105' },
    },
  });
  const notifier = createNotifier(config, { fetch: nativeFetch, clipboard: nativeClipboard });
  const notifyRes = await notifier.notifyVerdict({
    matchId: 'm-native-1',
    kind: 'peaceful',
    won: true,
    title: '全员 Diff · 免单局',
    summary: '全员安全区',
    highlights: [],
    payments: [],
    totalPoolYuan: 0,
  });
  assert.equal(notifyRes.send.status, 'delivered');
  assert.equal(notifyRes.clipboard.status, 'copied');
  assert.ok(invoked.some((c) => c.cmd === 'kook_post_json' && c.args?.botToken === 'secret-native-token'));
  assert.ok(invoked.some((c) => c.cmd === 'clipboard_write_text'));

  // 2. T05C 开盘认领 + T05B 投票接入原生 KOOK WebSocket 事件
  const opening = createOpeningClaimSession(
    {
      sessionId: 'night-ws',
      channelId: '123456',
      botToken: 'secret-native-token',
      amounts: config.amounts,
      players: PLAYERS,
      initialBindings: { 'p3-main': '103' },
    },
    { fetch: nativeFetch },
  );
  const openStart = await opening.start();
  assert.equal(openStart.status, 'delivered');

  const voting = createVotingSession(
    {
      request: { kind: 'unanimousVote', verdict: 'atonement', subject: PLAYERS[4]! },
      userIdsByPlayerId: config.kook!.userIdsByPlayerId,
      players: PLAYERS,
      channelId: '123456',
      nowMs: 1_000_000,
      roundId: 'r-native-1',
      botToken: 'secret-native-token',
    },
    { fetch: nativeFetch },
  );
  const voteStart = await voting.start();
  assert.equal(voteStart.status, 'published');

  const gateway = await startNativeKookGateway({
    botToken: 'secret-native-token',
    transport,
    onButtonClick: (evt) => {
      opening.handleEvent(evt);
      voting.handleEvent(evt, 1_005_000);
    },
    onStatus: (status) => {
      if (!status.connected) voting.noteDisconnected();
    },
  });
  assert.equal(gateway.status.connected, true);

  // 模拟 KOOK WS 推送开盘小号认领点击
  const claimEvent: KookButtonClickEvent = {
    s: 0,
    d: {
      extra: {
        type: 'message_btn_click',
        body: {
          msg_id: openStart.state.msgId!,
          target_id: '123456',
          user_id: '103',
          value: openingButtonValue('night-ws', '123456', 'p3'),
        },
      },
    },
  };
  listeners.get('kook-button-click')?.({ payload: claimEvent });
  assert.equal(opening.getPersistentBindings().p3, '103');
  assert.equal(opening.getPersistentBindings()['p3-main'], '103');

  // 败局公审由四名队友各投一票，直至第四票才通过。
  const approve = voteStart.state.expectedButtonValues.find((v) => v.endsWith('|approve'))!;
  for (const user_id of ['101', '102', '103', '104']) {
    assert.equal(voting.getState().phase, 'channel');
    listeners.get('kook-button-click')?.({
      payload: {
        s: 0, d: { extra: {
          type: 'message_btn_click',
          body: { msg_id: voteStart.state.msgId!, target_id: '123456', user_id, value: approve },
        } },
      },
    });
  }
  assert.equal(voting.getState().phase, 'locked');
  assert.deepEqual(voting.getState().decision, { kind: 'unanimousApproval' });

  await gateway.stop();
});

test('Tauri 原生 LCU 只读桥接：订阅 gameflow-phase 并在 Lobby 缓存五排 PUUID', async () => {
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  const lcuGets: string[] = [];

  const transport: TauriTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      if (cmd === 'lcu_discover') {
        return {
          status: 'ready',
          credentials: { port: 54321, password: 'pw' },
          hint: 'ok',
        } as T;
      }
      if (cmd === 'lcu_watcher_start') {
        listeners.get('lcu-gameflow-phase')?.({ payload: 'Lobby' });
        return { connected: true, port: 54321, hint: 'watching' } as T;
      }
      if (cmd === 'lcu_get_json') {
        lcuGets.push(String(args?.path));
        if (args?.path === '/lol-lobby/v2/lobby') {
          return {
            members: [1, 2, 3, 4, 5].map((i) => ({ puuid: `puuid-${i}`, gameName: `队友${i}` })),
          } as T;
        }
      }
      return undefined as T;
    },
    async listen<T>(event: string, handler: (event: { payload: T }) => void) {
      listeners.set(event, handler as (event: { payload: unknown }) => void);
      return () => {
        listeners.delete(event);
      };
    },
  };

  let collector: ReturnType<typeof createReadOnlyCollector> | undefined;
  let firstPhase: Promise<unknown> | undefined;
  const watcher = await startNativeLcuWatcher({
    transport,
    onCredentials: (credentials) => { collector = createReadOnlyCollector({ lcu: createTauriLcuClient(credentials, transport) }); },
    onPhase: (phase) => { firstPhase = collector?.handleGameflowPhase(phase); },
  });
  assert.equal(watcher.status.connected, true);
  assert.ok(watcher.credentials);

  await firstPhase;
  assert.equal(collector?.getCachedPremade().length, 5);
  assert.deepEqual(lcuGets, ['/lol-lobby/v2/lobby']);

  // 对局中零请求
  listeners.get('lcu-gameflow-phase')?.({ payload: 'InProgress' });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(lcuGets, ['/lol-lobby/v2/lobby']);

  await watcher.stop();
});

test('P0-9 网关启动失败会解绑本代两条订阅，重启只保留新一代监听', async () => {
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  let fail = true;
  const transport: TauriTransport = {
    async invoke<T>(cmd: string): Promise<T> {
      if (cmd === 'kook_ws_start' && fail) throw new Error('mock gateway startup failure');
      return { connected: true } as T;
    },
    async listen<T>(event: string, handler: (event: { payload: T }) => void) {
      listeners.set(event, handler as (event: { payload: unknown }) => void);
      return () => { listeners.delete(event); };
    },
  };
  const options = { botToken: 'test-token', transport, onButtonClick() {} };
  await assert.rejects(startNativeKookGateway(options), /mock gateway startup failure/);
  assert.equal(listeners.size, 0);
  fail = false;
  const connected = await startNativeKookGateway(options);
  assert.equal(listeners.size, 2);
  await connected.stop();
  assert.equal(listeners.size, 0);
});

test('原生保存调用携带脱敏文件名与完整 JSON 并返回真实保存路径', async () => {
  const calls: unknown[] = [];
  const transport: TauriTransport = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>) {
      calls.push([cmd, args]);
      return 'C:\\Downloads\\峡谷红包局\\rift-example.json' as T;
    },
    async listen() { return () => {}; },
  };
  const path = await saveNativeAnonymizedJson('rift-example.json', '[1]', transport);
  assert.match(path, /^C:\\/);
  assert.deepEqual(calls, [['save_anonymized_json', { filename: 'rift-example.json', content: '[1]' }]]);
});

test('R1 P0-1 桌面主窗口显式获得四类原生事件需要的订阅和取消订阅权限', async () => {
  const [config, capability] = await Promise.all([
    readFile(new URL('../../../src-tauri/tauri.conf.json', import.meta.url), 'utf8').then((raw) => JSON.parse(raw)),
    readFile(new URL('../../../src-tauri/capabilities/default.json', import.meta.url), 'utf8').then((raw) => JSON.parse(raw)),
  ]);
  assert.equal(config.app.windows[0].label, 'main');
  assert.deepEqual(capability.windows, ['main']);
  assert.deepEqual(capability.permissions, ['core:event:allow-listen', 'core:event:allow-unlisten']);
  assert.equal(capability.$schema, undefined);
  assert.ok(!config.app.security.capabilities || config.app.security.capabilities.includes(capability.identifier));

  const subscribed: string[] = [];
  const removed: string[] = [];
  const transport: TauriTransport = {
    async invoke<T>(cmd: string) {
      if (cmd === 'lcu_discover') return { status: 'ready', credentials: { port: 123, password: 'synthetic' } } as T;
      return { connected: true } as T;
    },
    async listen(event) {
      subscribed.push(event);
      return () => { removed.push(event); };
    },
  };
  const client = await startNativeLcuWatcher({ transport, onPhase() {}, onStatus() {} });
  const gateway = await startNativeKookGateway({ transport, botToken: 'synthetic', onButtonClick() {}, onStatus() {} });
  await client.stop();
  await gateway.stop();
  const required = ['kook-button-click', 'kook-ws-status', 'lcu-gameflow-phase', 'lcu-status'];
  assert.deepEqual(subscribed.sort(), required);
  assert.deepEqual(removed.sort(), required);
});
