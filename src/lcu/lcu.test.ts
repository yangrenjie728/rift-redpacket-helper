import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import sample from '../shared/mock-match.json';
import type { MatchSnapshot } from '../shared';
import { scoreMatch } from '../scoring';
import { createSyntheticPanelCollector, PANEL_GAME_ID } from '../../fixtures/panel-only-sample';
import { AppConfigSchema } from '../shared';
import { processMatchSnapshot } from '../ui/runtime/session';
import { resolveArbitration } from '../billing';
import {
  assertReadOnlyLcuPath,
  anonymizeMatchSnapshot,
  normalizeMatchSnapshot,
  createReadOnlyCollector,
  validateFiveStackMatch,
  type LcuReadOnlyClient,
  type RawLcuMatch,
  type RawTimeline,
  type RawTimelineFrame,
  type SgpReadOnlyClient,
} from './index';
import { parseLcuCommandLine, parseLcuLockfile, saveAnonymizedSnapshot } from './windows-probe';
import { enrichFromEndOfGame } from './normalize';

function cloneSample(): MatchSnapshot {
  return structuredClone(sample) as MatchSnapshot;
}

function makeRawMatch(opts: { includeChallenges?: boolean; includeRoles?: boolean; afkPlayer1?: boolean } = {}): RawLcuMatch {
  const { includeChallenges = true, includeRoles = true, afkPlayer1 = false } = opts;
  const roles = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];
  return {
    gameId: 90001234,
    gameCreation: 1_760_000_000_000,
    gameDuration: 1920,
    mapId: 11,
    gameMode: 'CLASSIC',
    queueId: 440,
    teams: [
      { teamId: 100, win: 'Win' },
      { teamId: 200, win: 'Fail' },
    ],
    participants: Array.from({ length: 10 }, (_, idx) => ({
      participantId: idx + 1,
      teamId: idx < 5 ? 100 : 200,
      puuid: `puuid-${idx + 1}`,
      riotIdGameName: `玩家${idx + 1}`,
      championName: 'Ahri',
      teamPosition: includeRoles ? roles[idx % 5] : '',
      kills: 4,
      deaths: 3,
      assists: 8,
      totalDamageDealtToChampions: 20000,
      totalDamageTaken: 18000,
      damageDealtToTurrets: 3000,
      goldEarned: 13000,
      visionScore: 30,
      timeCCingOthers: 25,
      totalHealsOnTeammates: 0,
      totalDamageShieldedOnTeammates: 500,
      leaver: idx === 0 && afkPlayer1,
      challenges: includeChallenges ? { teamDamagePercentage: 0.2, baronTakedowns: 1 } : undefined,
    })),
  };
}

function makeRawTimeline(): RawTimeline {
  return {
    info: {
      frames: [
        {
          timestamp: 0,
          participantFrames: {
            '1': { participantId: 1, position: { x: 500, y: 500 }, totalGold: 500, xp: 0 },
          },
          events: [],
        },
        {
          timestamp: 1_920_000,
          participantFrames: {
            '1': { participantId: 1, position: { x: 7000, y: 7000 }, totalGold: 13000, xp: 15000 },
          },
          events: [{ type: 'GAME_END', timestamp: 1_920_000, winningTeam: 100 }],
        },
      ],
    },
  };
}

test('五排过滤规则：放行经典五排，过滤大乱斗/重开/非五排，AFK 标记人工协商', () => {
  assert.equal(validateFiveStackMatch(cloneSample()).eligible, true);

  const aram = cloneSample();
  aram.mapId = 12;
  aram.gameMode = 'ARAM';
  assert.equal(validateFiveStackMatch(aram).reason, 'not_classic_sr');

  const remake = cloneSample();
  remake.durationMs = 240_000;
  assert.equal(validateFiveStackMatch(remake).reason, 'remake_too_short');

  const fourStack = cloneSample();
  fourStack.premadePlayerIds = fourStack.premadePlayerIds!.slice(0, 4);
  assert.equal(validateFiveStackMatch(fourStack).reason, 'not_five_stack');

  const afk = cloneSample();
  afk.players[0]!.afk = true;
  const afkRes = validateFiveStackMatch(afk);
  assert.equal(afkRes.eligible, false);
  assert.equal(afkRes.reason, 'teammate_afk');
  assert.equal(afkRes.requiresManualReview, true);
});

test('LCU 字段不全时自动降级到 SGP，时间轴延迟重试 3 次后成功，对局中零请求', async () => {
  const visited: string[] = [];
  let timelineAttempts = 0;

  const lcu: LcuReadOnlyClient = {
    async getJson<T>(lcuPath: string): Promise<T> {
      visited.push(lcuPath);
      if (lcuPath === '/lol-lobby/v2/lobby') {
        return {
          members: [1, 2, 3, 4, 5].map((i) => ({ puuid: `puuid-${i}`, gameName: `玩家${i}` })),
        } as T;
      }
      if (lcuPath === '/lol-summoner/v1/current-summoner') {
        return { puuid: 'puuid-1' } as T;
      }
      if (lcuPath === '/lol-end-of-game/v1/eog-stats-block') {
        return { gameId: 90001234 } as T;
      }
      if (lcuPath === '/lol-match-history/v1/games/90001234') {
        // 故意缺失 challenges 触发 SGP 降级
        return makeRawMatch({ includeChallenges: false }) as T;
      }
      if (lcuPath === '/lol-match-history/v1/games/90001234/timeline') {
        timelineAttempts += 1;
        if (timelineAttempts < 3) throw new Error('timeline delayed');
        return makeRawTimeline() as T;
      }
      throw new Error(`unexpected path ${lcuPath}`);
    },
  };

  let sgpDetailCalled = false;
  const sgp: SgpReadOnlyClient = {
    async getMatchDetail() {
      sgpDetailCalled = true;
      return makeRawMatch({ includeChallenges: true });
    },
    async getMatchTimeline() {
      return null;
    },
  };

  let savedMatchId = '';
  const collector = createReadOnlyCollector({
    lcu,
    sgp,
    timelineMaxRetries: 3,
    retryDelayMs: 0,
    onSnapshotSaved: (snap) => {
      savedMatchId = snap.matchId;
    },
  });

  // 1. 大厅缓存五排
  await collector.handleGameflowPhase('Lobby');
  assert.equal(collector.getCachedPremade().length, 5);

  // 2. 对局进行中严禁发起任何请求
  const beforeInGame = visited.length;
  assert.equal(await collector.handleGameflowPhase('InProgress'), null);
  assert.equal(visited.length, beforeInGame);

  // 3. 赛后 EndOfGame 自动拉取 + SGP 补齐 + 时间轴第 3 次重试成功
  const result = await collector.handleGameflowPhase('EndOfGame');
  assert.equal(result?.status, 'collected');
  assert.equal(result?.source, 'sgp');
  assert.equal(sgpDetailCalled, true);
  assert.equal(timelineAttempts, 3);
  assert.equal(result?.timelineDegraded, false);
  assert.equal(savedMatchId, '90001234');
  assert.ok(result?.snapshot?.timeline);
});

test('时间轴 3 次均失败时优雅降级为 timeline=null，不阻塞结算', async () => {
  const lcu: LcuReadOnlyClient = {
    async getJson<T>(lcuPath: string): Promise<T> {
      if (lcuPath === '/lol-lobby/v2/lobby') {
        return {
          members: [1, 2, 3, 4, 5].map((i) => ({ puuid: `puuid-${i}`, gameName: `玩家${i}` })),
        } as T;
      }
      if (lcuPath === '/lol-match-history/v1/games/90001234') {
        return makeRawMatch() as T;
      }
      throw new Error('timeline missing');
    },
  };
  const collector = createReadOnlyCollector({ lcu, timelineMaxRetries: 3, retryDelayMs: 0 });
  await collector.captureLobbyPremade();
  const res = await collector.collectMatchById('90001234', 'puuid-1');
  assert.equal(res.status, 'collected');
  assert.equal(res.timelineDegraded, true);
  assert.equal(res.snapshot?.timeline, null);
});

test('Windows LCU 命令行与 lockfile 解析 + 非白名单路径拒绝', () => {
  const fromCmd = parseLcuCommandLine(
    '"C:\\Riot\\LeagueClientUx.exe" "--remoting-auth-token=abc_123-XYZ" "--app-port=54321"',
  );
  assert.deepEqual(fromCmd, { port: 54321, password: 'abc_123-XYZ', protocol: 'https' });

  const fromLock = parseLcuLockfile('LeagueClient:12345:54321:tok999:https');
  assert.deepEqual(fromLock, { port: 54321, password: 'tok999', protocol: 'https' });

  assert.throws(() => assertReadOnlyLcuPath('/lol-matchmaking/v1/ready-check/accept'));
});

test('ACE 安全红线静态自检：src/lcu 源码不含任何高危内存/对局进程/写入接口', async () => {
  const lcuDir = path.resolve(process.cwd(), 'src', 'lcu');
  const entries = (await readdir(lcuDir)).filter(
    (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
  );
  const forbidden = [
    'OpenProcess',
    'ReadProcessMemory',
    'WriteProcessMemory',
    'League of Legends.exe',
    'liveclientdata',
    ':2999',
    "method: 'POST'",
    "method: 'PUT'",
    "method: 'DELETE'",
    "method: 'PATCH'",
  ];

  for (const file of entries) {
    const content = await readFile(path.join(lcuDir, file), 'utf8');
    for (const token of forbidden) {
      assert.equal(
        content.includes(token),
        false,
        `ACE 红线违规：${file} 不得包含 ${token}`,
      );
    }
  }
});

test('历史对局纯只读拉取：listRecentMatches 倒序返回，collectHistoricalMatch 仅认可缓存大厅名单且仍过滤大乱斗', async () => {
  const aramMatch = { ...makeRawMatch(), gameId: 90009999, gameMode: 'ARAM', mapId: 12 };
  const classicMatch = { ...makeRawMatch(), gameId: 90008888 };

  const collector = createReadOnlyCollector({
    lcu: {
      async getJson<T = unknown>(reqPath: string): Promise<T> {
        if (reqPath === '/lol-summoner/v1/current-summoner') {
          return { puuid: 'puuid-1' } as T;
        }
        if (reqPath.startsWith('/lol-match-history/v1/products/lol/puuid-1/matches')) {
          return {
            games: {
              games: [
                {
                  gameId: 90009999,
                  gameCreation: 1_700_000_000_000,
                  gameDuration: 1200,
                  gameMode: 'ARAM',
                  mapId: 12,
                  queueId: 450,
                  participants: [{ stats: { win: false } }],
                },
                {
                  gameId: 90008888,
                  gameCreation: 1_700_005_000_000,
                  gameDuration: 1920,
                  gameMode: 'CLASSIC',
                  mapId: 11,
                  queueId: 430,
                  participantIdentities: [{ participantId: 2, player: { puuid: 'puuid-1' } }],
                  participants: [{ participantId: 1, stats: { win: false } }, { participantId: 2, stats: { win: true } }],
                },
              ],
            },
          } as T;
        }
        if (reqPath === '/lol-lobby/v2/lobby') {
          return { members: Array.from({ length: 5 }, (_, i) => ({ puuid: `puuid-${i + 1}` })) } as T;
        }
        if (reqPath === '/lol-match-history/v1/games/90008888') return classicMatch as T;
        if (reqPath === '/lol-match-history/v1/games/90009999') return aramMatch as T;
        if (reqPath.endsWith('/timeline')) return makeRawTimeline() as T;
        return null as T;
      },
    },
    wait: async () => {},
    now: () => 1_760_000_000_000 - 30_000,
  });

  const list = await collector.listRecentMatches(10);
  assert.equal(list.ourPuuid, 'puuid-1');
  assert.equal(list.matches.length, 2);
  assert.equal(list.matches[0]?.gameId, '90008888');
  assert.equal(list.matches[0]?.won, true);
  assert.equal(list.matches[1]?.won, null);
  assert.equal(list.matches[0]?.durationMs, 1_920_000);

  // 未缓存大厅时，默认按非五排拦截
  const withoutFlag = await collector.collectHistoricalMatch('90008888', { ourPuuid: 'puuid-1' });
  assert.equal(withoutFlag.status, 'ignored');

  assert.equal(withoutFlag.snapshot?.premadePlayerIds, null);
  assert.equal(withoutFlag.snapshot?.premadeVerified, false);

  await collector.captureLobbyPremade();
  const withFlag = await collector.collectHistoricalMatch('90008888', {
    ourPuuid: 'puuid-1',
  });
  assert.equal(withFlag.status, 'collected');
  assert.equal(withFlag.snapshot?.premadePlayerIds?.length, 5);
  assert.equal(withFlag.snapshot?.origin, 'lcu-history');
  assert.equal(withFlag.snapshot?.premadeVerified, true);

  // 大厅名单一致仍需核验模式。
  const aramRes = await collector.collectHistoricalMatch('90009999', {
    ourPuuid: 'puuid-1',
  });
  assert.equal(aramRes.status, 'ignored');
  assert.equal(aramRes.eligibility?.reason, 'not_classic_sr');
});

test('V2 国服详情兼容 v4 stats 与 v5 根级别名，0 与未观察值严格区分', () => {
  const raw = makeRawMatch({ includeChallenges: false });
  const first = raw.participants![0]!;
  first.stats = {
    damageSelfMitigated: 0, wardsPlaced: 0, totalMinionsKilled: 178,
    visionWardsBoughtInGame: 3, totalTimeSpentDead: 66, turretKills: 0,
  };
  first.totalHealsOnTeammates = undefined;
  first.damageDealtToObjectives = 0;
  first.wardsKilled = 0;
  first.neutralMinionsKilled = 0;
  first.champLevel = 14;
  const snap = normalizeMatchSnapshot({
    rawMatch: raw, rawTimeline: null, premadePlayerIds: null, ourPuuid: first.puuid,
  });
  const stats = snap.players[0]!.stats;
  assert.deepEqual([
    stats.damageSelfMitigated, stats.damageDealtToObjectives, stats.wardsPlaced, stats.wardsKilled,
    stats.controlWardsBought, stats.minionsKilled, stats.neutralMinionsKilled, stats.champLevel,
    stats.timeDeadSeconds, stats.turretKills, stats.allyHealing, stats.allyShielding, stats.epicMonsterParticipation,
  ], [0, 0, 0, 0, 3, 178, 0, 14, 66, 0, null, 500, null]);
  assert.equal(snap.players[1]!.stats.damageSelfMitigated, null);
  assert.equal(snap.winningTeamKnown, true);
  assert.equal(snap.ourTeamKnown, true);
});

test('V2 缺 challenges 从时间轴补齐加权史诗参与、统计机会与巢虫单波封顶', () => {
  const raw = makeRawMatch({ includeChallenges: false });
  const events: NonNullable<RawTimeline['events']> = [
    ...['HORDE', 'HORDE', 'HORDE', 'DRAGON', 'RIFTHERALD', 'BARON_NASHOR', 'DRAGON']
      .map((monsterType, i) => ({
        type: 'ELITE_MONSTER_KILL', timestamp: 300_000 + i * 5000, killerId: i < 5 ? 2 : 7,
        monsterType, monsterSubType: i === 6 ? 'ELDER_DRAGON' : undefined,
        assistingParticipantIds: i === 5 ? [6, 7] : [],
      })),
  ];
  const match = normalizeMatchSnapshot({
    rawMatch: raw, rawTimeline: { events: [...events, events[0]!] },
    premadePlayerIds: null, ourPuuid: 'puuid-1',
  });
  const ourJungle = match.players[1]!.stats;
  const enemyJungle = match.players[6]!.stats;
  assert.ok(Math.abs(ourJungle.epicMonsterParticipation! - 3.3) < 1e-9);
  assert.equal(enemyJungle.epicMonsterParticipation, 4);
  assert.ok(Math.abs(ourJungle.epicMonsterOpportunities! - 7.3) < 1e-9);
  assert.equal(ourJungle.epicMonsterSource, 'timeline');
  assert.equal(ourJungle.epicMonsterOpportunityCount, 5);
  assert.equal(match.players[0]!.stats.epicMonsterParticipation, 0);
});

test('争龙双方都有伤害时，按最后一击归队，仅给同队助攻记一次参与', () => {
  const match = normalizeMatchSnapshot({
    rawMatch: makeRawMatch({ includeChallenges: false }), premadePlayerIds: null, ourPuuid: 'puuid-1',
    rawTimeline: { events: [
      { type: 'ELITE_MONSTER_KILL', timestamp: 500_000, monsterType: 'DRAGON',
        killerId: 2, assistingParticipantIds: [7, 8, 1, 2, 1] },
      { type: 'ELITE_MONSTER_KILL', timestamp: 1_500_000, monsterType: 'BARON_NASHOR',
        killerId: 7, killerTeamId: 200, assistingParticipantIds: [1, 2, 6, 6] },
    ] },
  });
  const kills = match.timeline!.events.filter((event) => event.type === 'epicMonsterKill');
  assert.deepEqual(kills.map((e) => [e.teamId, e.killerId, e.assistingParticipantIds, e.stolen]), [
    [100, 2, [1], null], [200, 7, [6], null],
  ]);
  assert.deepEqual(match.players.map((p) => p.stats.epicMonsterParticipation), [1.2, 1.2, 0, 0, 0, 2, 2, 0, 0, 0]);
  assert.ok(match.players.every((p) => p.stats.epicMonsterParticipationComplete !== false &&
    p.stats.epicMonsterOpportunityCount === 2 && p.stats.epicMonsterOpportunities === 3.2));
});

test('龙的助攻名单全是敌方时只给击杀者记参与，阵营矛盾或身份不明时仍保留待核', () => {
  const dragon = {
    type: 'ELITE_MONSTER_KILL', timestamp: 500_000, monsterType: 'DRAGON',
    killerId: 2, killerTeamId: 100, assistingParticipantIds: [6, 7], stolen: false,
  };
  const infer = (
    event: NonNullable<RawTimeline['events']>[number],
    rawMatch = makeRawMatch({ includeChallenges: false }),
  ) => normalizeMatchSnapshot({
    rawMatch, premadePlayerIds: null, ourPuuid: 'puuid-1', rawTimeline: { events: [event] },
  });
  const solo = infer(dragon);
  const kill = solo.timeline!.events[0]!;
  assert.ok(kill.type === 'epicMonsterKill');
  assert.deepEqual(kill.assistingParticipantIds, []);
  assert.equal(kill.stolen, false);
  assert.deepEqual(solo.players.map((p) => p.stats.epicMonsterParticipation), [0, 1.2, 0, 0, 0, 0, 0, 0, 0, 0]);
  for (const event of [
    { ...dragon, killerId: undefined },
    { ...dragon, killerId: 999 },
    { ...dragon, killerTeamId: 200 },
    { ...dragon, assistingParticipantIds: [1, 6, 999] },
    { ...dragon, assistingParticipantIds: undefined },
  ]) {
    assert.ok(infer(event).players.every((p) => p.stats.epicMonsterParticipationComplete === false &&
      p.stats.epicMonsterParticipation === null));
  }
  const missingTeam = makeRawMatch({ includeChallenges: false });
  missingTeam.participants![5]!.teamId = undefined;
  assert.equal(infer(dragon, missingTeam).players[1]!.stats.epicMonsterParticipationComplete, false);
});

test('桌面与 Windows 探针共用脱敏，JSON 往返校验通过且无额外原始 ID', async () => {
  const match = cloneSample();
  match.matchId = 'synthetic-export';
  match.origin = 'live-lobby';
  match.premadeVerified = true;
  for (const player of match.players) player.playerId = player.playerId.replace('mock-player-', 'synthetic-player-');
  match.premadePlayerIds = match.premadePlayerIds!.map((id) => id.replace('mock-player-', 'synthetic-player-'));
  const privateId = 'private-puuid-for-test';
  const original = match.players[0]!;
  match.premadePlayerIds![0] = privateId;
  original.playerId = privateId;
  original.displayName = 'Private Summoner';
  original.stats.challenges = {
    teamDamagePercentage: .17, accountId: 90123456789,
    puuid: privateId, summonerId: 987654321, soloKills: 'not-a-number',
  } as unknown as typeof original.stats.challenges;
  Object.assign(original, { puuid: privateId });
  Object.assign(match, { raw: { puuid: privateId } });
  const browserOutput = JSON.stringify(anonymizeMatchSnapshot(match));
  assert.ok(!browserOutput.includes(privateId));
  assert.ok(!browserOutput.includes(original.displayName));
  assert.doesNotMatch(browserOutput, /accountId|summonerId|90123456789|987654321|not-a-number/);
  assert.deepEqual(JSON.parse(browserOutput).players[0].stats.challenges, { teamDamagePercentage: .17 });
  assert.equal(validateFiveStackMatch(JSON.parse(browserOutput)).eligible, true);
  const dir = await mkdtemp(path.join(tmpdir(), 'rift-export-'));
  try {
    const file = await saveAnonymizedSnapshot(match, dir);
    const exported = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(exported, JSON.parse(browserOutput));
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('SGP 补齐角色与 challenges 时保留 LCU 独有扩展字段', async () => {
  const raw = makeRawMatch({ includeChallenges: false });
  raw.participants![1]!.stats = { wardsKilled: 7, totalMinionsKilled: 19 };
  const collector = createReadOnlyCollector({
    lcu: { getJson: async <T,>(url: string) => (url.endsWith('/timeline') ? null : raw) as T },
    sgp: { getMatchDetail: async () => ({ ...makeRawMatch(), matchId: 'REGION_90001234' }), getMatchTimeline: async () => null },
    timelineMaxRetries: 1,
  });
  const res = await collector.collectHistoricalMatch('90001234', { ourPuuid: 'puuid-1' });
  assert.equal(res.snapshot?.matchId, '90001234');
  assert.equal(res.snapshot?.players[1]?.stats.wardsKilled, 7);
  assert.equal(res.snapshot?.players[1]?.stats.minionsKilled, 19);
  assert.equal(res.snapshot?.players[1]?.stats.challenges?.baronTakedowns, 1);
});

test('未报告阵营的史诗与基地事件不会伪造为蓝方', () => {
  const result = normalizeMatchSnapshot({
    rawMatch: makeRawMatch(), rawTimeline: { events: [
      { type: 'BUILDING_KILL', buildingType: 'NEXUS', timestamp: 1_700_000 },
      { type: 'ELITE_MONSTER_KILL', monsterType: 'BARON_NASHOR', timestamp: 1_700_000 },
    ] }, premadePlayerIds: null,
  });
  assert.equal(result.ourTeamKnown, false);
  assert.deepEqual(result.timeline?.events.map((e) => e.type), ['gameEnd']);
});

test('P0-3 详情仅有 baronTakedowns:0 时仍采纳时间轴打野的四条小龙', () => {
  const raw = makeRawMatch({ includeChallenges: false });
  raw.participants![1]!.challenges = { baronTakedowns: 0 };
  const events: NonNullable<RawTimeline['events']> = Array.from({ length: 4 }, (_, i) => ({
    type: 'ELITE_MONSTER_KILL', timestamp: 300_000 + i * 310_000, monsterType: 'DRAGON',
    killerTeamId: 100, killerId: 2, assistingParticipantIds: [],
  }));
  const result = normalizeMatchSnapshot({ rawMatch: raw, rawTimeline: { events }, premadePlayerIds: null, ourPuuid: 'puuid-1' });
  const stats = result.players[1]!.stats;
  assert.equal(stats.epicMonsterParticipation, 4.8);
  assert.equal(stats.epicMonsterOpportunityCount, 4);
  assert.equal(stats.epicMonsterSource, 'timeline');
  assert.equal(stats.challenges?.baronTakedowns, 0);
  events.push({ type: 'ELITE_MONSTER_KILL', timestamp: 1_600_000, monsterType: 'BARON_NASHOR',
    killerTeamId: 200, killerId: 7 });
  const partial = normalizeMatchSnapshot({ rawMatch: raw, rawTimeline: { events }, premadePlayerIds: null });
  assert.equal(partial.players[1]!.stats.epicMonsterParticipation, 4.8);
  assert.equal(partial.players[1]!.stats.epicMonsterParticipationComplete, false);
});

test('P0-3 时间轴 K/D 与详情互证后回填辅助 1 击杀，助攻须有明确名单', () => {
  const raw = makeRawMatch();
  for (const p of raw.participants!) Object.assign(p, { kills: 0, deaths: 0, assists: 0 });
  raw.participants![4]!.kills = undefined;
  raw.participants![4]!.assists = undefined;
  raw.participants![0]!.kills = 1;
  raw.participants![1]!.assists = 1;
  raw.participants![5]!.deaths = 1;
  raw.participants![6]!.deaths = 1;
  const events: NonNullable<RawTimeline['events']> = [
    { type: 'CHAMPION_KILL', timestamp: 400_000, killerId: 5, victimId: 6, assistingParticipantIds: [2] },
    { type: 'CHAMPION_KILL', timestamp: 500_000, killerId: 1, victimId: 7, assistingParticipantIds: [5] },
  ];
  const normalize = () => normalizeMatchSnapshot({ rawMatch: raw, rawTimeline: { events }, premadePlayerIds: null });
  const complete = normalize();
  assert.equal(complete.players[4]!.stats.kills, 1);
  assert.equal(complete.players[4]!.stats.assists, 1);
  assert.equal(complete.players[4]!.stats.killParticipation, 1);
  assert.equal(complete.players[4]!.stats.missingKda, undefined);
  // 明确空数组 [] 代表单杀 0 助攻，不应阻断同队助攻回填
  events[1]!.assistingParticipantIds = [];
  const soloKill = normalize().players[4]!.stats;
  assert.equal(soloKill.kills, 1);
  assert.equal(soloKill.assists, 0);
  assert.equal(soloKill.missingKda, undefined);
  // 缺失助攻数组（undefined）时，才保留 assists 未知
  events[1]!.assistingParticipantIds = undefined;
  const partial = normalize().players[4]!.stats;
  assert.equal(partial.kills, 1);
  assert.deepEqual(partial.missingKda, ['assists']);
  raw.participants![0]!.kills = 2;
  assert.deepEqual(normalize().players[4]!.stats.missingKda, ['kills', 'assists']);
});

test('P0-5 26:00 近处队友同帧血量 1200 已存活，缺血量也不能用复活时间判死', () => {
  const raw = makeRawMatch();
  const timestamp = 1_560_000;
  const participantFrames: NonNullable<RawTimelineFrame['participantFrames']> = Object.fromEntries(raw.participants!.map((p, index) => [String(p.participantId), {
    participantId: p.participantId,
    position: index === 0 ? { x: 5010, y: 5000 } : { x: 9000, y: 9000 },
    championStats: index === 0 ? { health: 1200 } : { currentHealth: 800 },
  }]));
  const events: NonNullable<RawTimeline['events']> = [
    { type: 'CHAMPION_KILL', timestamp: 1_516_000, killerId: 6, victimId: 1,
      position: { x: 5000, y: 5000 }, assistingParticipantIds: [] },
    { type: 'CHAMPION_KILL', timestamp, killerId: 7, victimId: 2,
      position: { x: 5000, y: 5000 }, assistingParticipantIds: [] },
    { type: 'ELITE_MONSTER_KILL', timestamp: 1_615_000, monsterType: 'BARON_NASHOR',
      killerTeamId: 200, killerId: 7, assistingParticipantIds: [] },
  ];
  const snapshot = () => normalizeMatchSnapshot({
    rawMatch: raw, rawTimeline: { frames: [{ timestamp, participantFrames }], events },
    premadePlayerIds: null, ourPuuid: 'puuid-1',
  });
  const withHealth = snapshot();
  assert.equal(withHealth.timeline?.frames[0]?.participants[0]?.alive, true);
  assert.equal(scoreMatch(withHealth).scores.find((p) => p.role === 'JUNGLE')?.isolatedDeathAtMs, null);
  participantFrames['1']!.championStats = undefined;
  const withoutHealth = scoreMatch(snapshot());
  assert.equal(withoutHealth.scores.find((p) => p.role === 'JUNGLE')?.isolatedDeathAtMs, null);
  assert.ok(withoutHealth.highlights.some((h) => h.description.includes('脱节证据不足')));
  participantFrames['1']!.championStats = { currentHealth: 0 };
  assert.equal(snapshot().timeline?.frames[0]?.participants[0]?.alive, false);
});

test('P0-6 缺 participantId 用唯一 PUUID 反查，乱序五杀归上单，身份不明不关联时间轴', () => {
  const raw = makeRawMatch();
  raw.participantIdentities = raw.participants!.map((p) => ({ participantId: p.participantId, player: { puuid: p.puuid } }));
  raw.participants![0]!.participantId = undefined;
  raw.participants![2]!.participantId = undefined;
  Object.assign(raw.participants![2]!, { kills: 0, deaths: 12, assists: 0, totalDamageDealtToChampions: 2500 });
  [raw.participants![0], raw.participants![2]] = [raw.participants![2]!, raw.participants![0]!];
  const normalized = () => normalizeMatchSnapshot({
    rawMatch: raw, rawTimeline: { events: [{ type: 'CHAMPION_SPECIAL_KILL', timestamp: 1_300_000,
      killerId: 1, multiKillLength: 5 }] },
    ourPuuid: 'puuid-1', premadePlayerIds: null,
  });
  const known = normalized();
  assert.equal(known.players.find((p) => p.role === 'TOP' && p.teamId === 100)?.participantId, 1);
  const knownScores = scoreMatch(known).scores;
  assert.equal(knownScores.find((p) => p.role === 'TOP')?.hasImmunity, true);
  assert.equal(knownScores.find((p) => p.role === 'MIDDLE')?.hasImmunity, false);
  raw.participantIdentities = raw.participantIdentities.filter((p) => p.player?.puuid !== 'puuid-1');
  const unverified = normalized();
  assert.equal(unverified.players.find((p) => p.playerId === 'puuid-1')?.participantIdKnown, false);
  const blocked = scoreMatch(unverified);
  assert.equal(blocked.scores.some((p) => p.hasImmunity), false);
  assert.match(blocked.billingEligibility?.reasons.join('') ?? '', /时间轴身份无法核实/);
});

test('P0-8 即使单排历史五人恰巧与大厅一致也不标记为已验五排', async () => {
  const raw = { ...makeRawMatch(), queueId: 420 };
  const collector = createReadOnlyCollector({
    lcu: { getJson: async <T,>(url: string) => (url === '/lol-lobby/v2/lobby'
      ? { members: Array.from({ length: 5 }, (_, i) => ({ puuid: `puuid-${i + 1}` })) }
      : url.endsWith('/timeline') ? null : raw) as T },
    timelineMaxRetries: 1,
  });
  await collector.captureLobbyPremade();
  const result = await collector.collectHistoricalMatch('90001234', { ourPuuid: 'puuid-1' });
  assert.equal(result.eligibility?.reason, 'not_five_stack');
  assert.equal(result.snapshot?.premadeVerified, false);
  assert.equal(result.snapshot?.premadePlayerIds, null);
});

test('P2 归一化只截断显示名，完整玩家 ID 仍用于名单和投递匹配', () => {
  const raw = makeRawMatch();
  raw.participants![0]!.riotIdGameName = '甲'.repeat(1600);
  const result = normalizeMatchSnapshot({ rawMatch: raw, rawTimeline: null, premadePlayerIds: null, ourPuuid: 'puuid-1' });
  assert.equal(result.players[0]!.displayName, '甲'.repeat(31) + '…');
  assert.equal(result.players[0]!.playerId, 'puuid-1');
});

test('R2 回归：反向史诗不覆盖四条小龙、冲突显式 ID 判未知、赛后大厅不验五排、脱敏保留演练标记', async () => {
  // 1) P0-3 反向覆盖：详情含 4 条小龙、时间轴仅剩 1 条敌方龙时，不把打野四条小龙覆写为 0
  const rawEpic = makeRawMatch({ includeChallenges: false });
  rawEpic.participants![1]!.challenges = { dragonTakedowns: 4 };
  const partialTimeline: RawTimeline = {
    events: [
      { type: 'ELITE_MONSTER_KILL', timestamp: 600_000, monsterType: 'DRAGON', killerId: 7, killerTeamId: 200, assistingParticipantIds: [] },
    ],
  };
  const epicSnap = normalizeMatchSnapshot({ rawMatch: rawEpic, rawTimeline: partialTimeline, premadePlayerIds: null, ourPuuid: 'puuid-1' });
  assert.equal(epicSnap.players[1]!.stats.epicMonsterParticipation, 4.8);
  assert.equal(epicSnap.players[1]!.stats.epicMonsterParticipationComplete, false);

  // 2) P0-6 显式 participantId 与 participantIdentities 自相矛盾时，不将五杀错误授予 0/12 中单
  const rawConflict = makeRawMatch();
  rawConflict.participantIdentities = rawConflict.participants!.map((p, i) => ({
    participantId: i + 1, player: { puuid: p.puuid },
  }));
  // 交换上单与中单的显式 participantId，使其与身份表矛盾
  rawConflict.participants![0]!.participantId = 3;
  rawConflict.participants![2]!.participantId = 1;
  const conflictSnap = normalizeMatchSnapshot({
    rawMatch: rawConflict,
    rawTimeline: { events: [{ type: 'CHAMPION_SPECIAL_KILL', timestamp: 1_500_000, killerId: 1, multiKillLength: 5 }] },
    premadePlayerIds: null,
    ourPuuid: 'puuid-1',
  });
  assert.equal(conflictSnap.players[0]!.participantIdKnown, false);
  assert.equal(conflictSnap.players[2]!.participantIdKnown, false);
  const conflictScored = scoreMatch(conflictSnap);
  assert.equal(conflictScored.scores.some((p) => p.hasImmunity), false);
  assert.equal(conflictScored.billingEligibility?.eligible, false);

  // 3) P0-8 赛后 10 分钟才组队的大厅不得把上一局 3+2 标为已验五排
  const rawPost = { ...makeRawMatch(), gameId: 90007777, gameCreation: 1_760_000_000_000, gameDuration: 1800 };
  const postCollector = createReadOnlyCollector({
    lcu: {
      getJson: async <T,>(url: string) => (url === '/lol-lobby/v2/lobby'
        ? { members: Array.from({ length: 5 }, (_, i) => ({ puuid: `puuid-${i + 1}` })) }
        : url.endsWith('/timeline') ? null : rawPost) as T,
    },
    timelineMaxRetries: 1,
    now: () => 1_760_000_000_000 + 1_800_000 + 600_000,
  });
  await postCollector.captureLobbyPremade();
  const postRes = await postCollector.collectHistoricalMatch('90007777', { ourPuuid: 'puuid-1' });
  assert.equal(postRes.snapshot?.premadeVerified, false);
  assert.equal(postRes.status, 'ignored');

  // 4) P1-3 数字局号 + mock-player 经脱敏导出后保留 demonstration 标记
  const demoSnap = cloneSample();
  demoSnap.matchId = '987654321';
  const exportedDemo = anonymizeMatchSnapshot(demoSnap);
  assert.equal(exportedDemo.demonstration, true);
});

test('优先读取国服时间轴，无有效帧才回退旧路径与战绩网关', async () => {
  const currentPath = '/lol-match-history/v1/game-timelines/90001234';
  const legacyPath = '/lol-match-history/v1/games/90001234/timeline';
  assert.doesNotThrow(() => assertReadOnlyLcuPath(currentPath));
  assert.throws(() => assertReadOnlyLcuPath('/lol-match-history/v1/game-timelines/%2e%2e'));
  for (const newPathWorks of [true, false]) {
    const reads: string[] = [];
    const collector = createReadOnlyCollector({
      lcu: { async getJson<T>(url: string) {
        reads.push(url);
        if (url === currentPath) return (newPathWorks ? makeRawTimeline() : { frames: [{ timestamp: -1 }, { timestamp: 0, participantFrames: {}, events: [] }] }) as T;
        if (url === legacyPath) throw new Error('legacy unavailable');
        return makeRawMatch() as T;
      } },
      sgp: {
        async getMatchDetail() { return null; },
        async getMatchTimeline() { reads.push('sgp-timeline'); return makeRawTimeline(); },
      },
    });
    const result = await collector.collectHistoricalMatch('90001234', { ourPuuid: 'puuid-1' });
    assert.equal(result.timelineDegraded, false);
    assert.deepEqual(reads.slice(1), newPathWorks ? [currentPath] : [currentPath, legacyPath, 'sgp-timeline']);
  }
});

test('三种对局阶段拒绝历史与大厅读取，退避中的重试立即结束', async () => {
  const reads: string[] = [];
  let waiting!: () => void;
  const startedWaiting = new Promise<void>((resolve) => { waiting = resolve; });
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const collector = createReadOnlyCollector({
    lcu: { async getJson<T>(url: string) {
      reads.push(url);
      return (url.endsWith('/games/90001234') ? makeRawMatch() : null) as T;
    } },
    wait: () => { waiting(); return wait; },
  });
  const ongoing = collector.collectHistoricalMatch('90001234');
  const rejected = assert.rejects(ongoing, /对局进行中/);
  await startedWaiting;
  for (const phase of ['GameStart', 'InProgress', 'Reconnect']) {
    await collector.handleGameflowPhase(phase);
    assert.equal(collector.isInGame(), true);
    await assert.rejects(collector.listRecentMatches(), /对局进行中/);
    await assert.rejects(collector.collectHistoricalMatch('90001234'), /对局进行中/);
    await assert.rejects(collector.captureLobbyPremade(), /对局进行中/);
  }
  await rejected;
  await collector.handleGameflowPhase('None');
  release();
  assert.equal(reads.length, 3);
});

test('大厅成员变更和赛前三阶段复核，旧大厅列表不会替代完整的新队伍', async () => {
  let count = 3;
  let firstId = 1;
  let reads = 0;
  const collector = createReadOnlyCollector({
    lcu: { async getJson<T>() {
      reads++;
      return { members: Array.from({ length: count }, (_, i) => ({ puuid: 'anon-' + (i + firstId) })) } as T;
    } },
  });
  await collector.handleGameflowPhase('Lobby');
  assert.equal(collector.getCachedPremade().length, 3);
  count = 5;
  await collector.handleGameflowPhase('Matchmaking');
  await collector.handleGameflowPhase('Matchmaking');
  assert.equal(reads, 2);
  assert.equal(collector.getCachedPremade().length, 5);
  await collector.handleGameflowPhase('ReadyCheck');
  await collector.handleGameflowPhase('ChampSelect');
  await collector.handleGameflowPhase('Lobby');
  count = 3;
  firstId = 6;
  await collector.handleGameflowPhase('Lobby');
  assert.deepEqual(collector.getCachedPremade().map((player) => player.playerId), ['anon-6', 'anon-7', 'anon-8']);
});

test('赛后面板复用已有请求，按身份填入队友治疗和有效护盾，保留原有数值与 0', async () => {
  const raw = makeRawMatch();
  const rows = raw.participants!;
  delete rows[0]!.totalHealsOnTeammates;
  delete rows[0]!.totalDamageShieldedOnTeammates;
  delete rows[1]!.totalDamageShieldedOnTeammates;
  rows[1]!.stats = { TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES: '0' };
  delete rows[2]!.totalHealsOnTeammates;
  const panel = { gameId: 90001234, teams: [{ teamId: 100, players: [
    { puuid: 'puuid-3', totalHealsOnTeammates: 123, totalDamageShieldedOnTeammates: 999 },
    { puuid: 'puuid-1', stats: { TOTAL_HEAL_ON_TEAMMATES: '1024', TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES: '0' } },
    { puuid: 'puuid-2', stats: { totalHealsOnTeammates: 444, totalDamageShieldedOnTeammates: 888 } },
  ] }] };
  const calls: string[] = [];
  const collector = createReadOnlyCollector({
    nativeLive: true, now: () => raw.gameCreation! - 1000,
    lcu: { async getJson<T>(url: string) {
      calls.push(url);
      if (url.includes('/lobby')) return { members: rows.slice(0, 5) } as T;
      if (url.includes('current-summoner')) return { puuid: 'puuid-1' } as T;
      if (url.includes('eog-stats-block')) return panel as T;
      if (url.includes('game-timelines')) return makeRawTimeline() as T;
      return raw as T;
    } },
  });
  await collector.handleGameflowPhase('Lobby');
  await collector.handleGameflowPhase('InProgress');
  assert.equal(calls.length, 1);
  const result = await collector.handleGameflowPhase('EndOfGame');
  assert.equal(result?.status, 'collected');
  assert.equal(calls.filter(path => path.includes('eog-stats-block')).length, 1);
  const clean = anonymizeMatchSnapshot(result!.snapshot!);
  assert.deepEqual(clean.players.slice(0, 3).map(p => [p.stats.allyHealing, p.stats.allyShielding]),
    [[1024, 0], [0, 0], [123, 500]]);
  assert.equal(rows[0]!.totalHealsOnTeammates, undefined);
});

test('保护合计不拆分，总治疗、治疗单位、减伤、无效数字和冲突别名不补值', () => {
  const raw = makeRawMatch({ includeChallenges: false });
  for (const row of raw.participants!) {
    delete row.totalHealsOnTeammates;
    delete row.totalDamageShieldedOnTeammates;
  }
  raw.participants![0]!.stats = { totalHeal: 40000, totalUnitsHealed: 10, totalShielded: 7000 };
  raw.participants![1]!.stats = { challenges: { effectiveHealAndShielding: 0 } };
  raw.participants![2]!.stats = { TOTAL_HEALS_ON_TEAMMATES: 600, totalHealsOnTeammates: 300 };
  const panel = { gameId: 90001234, teams: [{ teamId: 100, players: [
    { puuid: 'puuid-1', stats: { TOTAL_HEAL: 8000, DAMAGE_SELF_MITIGATED: 3000, EFFECTIVE_HEAL_AND_SHIELDING: '1234.5' } },
    { puuid: 'puuid-2', challenges: { effectiveHealAndShielding: 2000 }, stats: {
      TOTAL_HEALS_ON_TEAMMATES: ' ', TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES: false,
    } },
    { puuid: 'puuid-3', totalHealsOnTeammates: 600, stats: {
      TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES: 2000, totalDamageShieldedOnTeammates: 1000,
    } },
    { puuid: 'puuid-4', stats: { totalHealsOnTeammates: -1, totalDamageShieldedOnTeammates: Infinity } },
  ] }] };
  const enriched = enrichFromEndOfGame(raw, panel, '90001234');
  const clean = anonymizeMatchSnapshot(normalizeMatchSnapshot({
    rawMatch: enriched, rawTimeline: null, premadePlayerIds: null,
  }));
  assert.ok(clean.players.every(p => p.stats.allyHealing === null && p.stats.allyShielding === null));
  assert.equal(clean.players[0]!.stats.challenges?.effectiveHealAndShielding, 1234.5);
  assert.equal(clean.players[1]!.stats.challenges?.effectiveHealAndShielding, 0);
});

test('赛后保护数据必须来自同一场对局、同队且身份双向唯一', () => {
  const raw = makeRawMatch();
  for (const row of raw.participants!) delete row.totalHealsOnTeammates;
  raw.participants![1]!.puuid = 'puuid-1';
  delete raw.participants![4]!.puuid;
  raw.participantIdentities = [{ participantId: 5, player: { puuid: 'puuid-5' } }];
  const row = (i: number) => ({ puuid: 'puuid-' + i, totalHealsOnTeammates: 2500 });
  const panel = { gameId: 90001234, teams: [
    { teamId: 100, players: [row(1), row(3), row(3), row(5), { ...row(6), teamId: 200 }] },
    { teamId: 200, players: [row(4), { ...row(7), teamId: 100 }] },
  ] };
  assert.equal(enrichFromEndOfGame(raw, { ...panel, gameId: 999 }, '90001234'), raw);
  assert.equal(enrichFromEndOfGame({ ...raw, gameId: 999 }, panel, '90001234').participants, raw.participants);
  const result = enrichFromEndOfGame(raw, panel, '90001234');
  assert.deepEqual(result.participants!.filter(p => p.totalHealsOnTeammates === 2500).map(p => p.participantId), [5]);
});

test('仅核实的原生赛后结算可标记面板可信，赛后数据仅补同队同身份的空项', async () => {
  const raw = makeRawMatch({ includeRoles: false });
  raw.participants![1]!.teamPosition = 'JUNGLE';
  raw.participants![1]!.stats = { pentakills: 0 };
  const eog = { gameId: 90001234, teams: [
    { teamId: 100, players: [
      { puuid: 'puuid-1', selectedPosition: 'TOP', pentakills: 1 },
      { puuid: 'puuid-2', selectedPosition: 'MIDDLE', pentakills: 2, leaver: true },
    ] },
    { teamId: 200, players: [{ puuid: 'puuid-3', selectedPosition: 'JUNGLE', pentakills: 1, leaver: true }] },
  ] };
  const collector = createReadOnlyCollector({
    nativeLive: true, now: () => raw.gameCreation! - 1000,
    timelineMaxRetries: 1,
    lcu: { async getJson<T>(url: string) {
      if (url.includes('/lobby')) return { members: [1, 2, 3, 4, 5].map((id) => ({ puuid: 'puuid-' + id })) } as T;
      if (url.includes('current-summoner')) return { puuid: 'puuid-1' } as T;
      if (url.includes('eog-stats-block')) return eog as T;
      if (url.endsWith('/games/90001234')) return raw as T;
      return null as T;
    } },
  });
  await collector.handleGameflowPhase('Lobby');
  await collector.handleGameflowPhase('InProgress');
  const result = await collector.handleGameflowPhase('EndOfGame');
  assert.equal(result?.snapshot?.panelOnlyTrusted, true);
  const players = result?.snapshot?.players;
  assert.equal(players?.[0]?.roleSource, 'eog');
  assert.equal(players?.[0]?.stats.pentakills, 1);
  assert.equal(players?.[1]?.roleSource, 'teamPosition');
  assert.equal(players?.[1]?.stats.pentakills, 0);
  assert.equal(players?.[1]?.afk, false);
  assert.equal(players?.[2]?.stats.pentakills, undefined);
  const sanitized = anonymizeMatchSnapshot(result!.snapshot!);
  assert.equal(sanitized.panelOnlyTrusted, undefined);
  assert.equal(sanitized.players[0]?.roleSource, 'eog');
  const history = await collector.collectHistoricalMatch('90001234', { ourPuuid: 'puuid-1' });
  assert.equal(history.snapshot?.panelOnlyTrusted, undefined);
});

test('R1 P0-3 只返回事件或残缺帧时保留五杀证据并阻止计费', async () => {
  const penta = { type: 'CHAMPION_SPECIAL_KILL', timestamp: 800_000, killerId: 1, multiKillLength: 5 };
  for (const firstPayload of [{ events: [penta] }, { info: { frames: [{ events: [penta] }] } }]) {
    let attempts = 0;
    const collector = createSyntheticPanelCollector({
      timeline: (url) => {
        if (url.includes('/game-timelines/')) return ++attempts === 1 ? firstPayload : { frames: [{ timestamp: 60_000 }] };
        return null;
      },
    });
    await collector.handleGameflowPhase('Lobby');
    await collector.handleGameflowPhase('InProgress');
    const result = await collector.handleGameflowPhase('EndOfGame');
    assert.equal(attempts, 3);
    const snapshot = result?.snapshot;
    assert.ok(snapshot?.timeline);
    assert.equal(snapshot.timeline.frames.length, 0);
    assert.ok(snapshot.timeline.events.some((event) => event.type === 'multiKill' && event.count === 5));
    const intake = processMatchSnapshot({
      snapshot, config: AppConfigSchema.parse({}), consecutiveLossesBefore: 0, nowMs: 0,
    });
    assert.ok(intake.ok);
    assert.match(intake.draft.lockedCard?.evidenceNotice ?? '', /时间轴存在，缺少可核对的对局帧/);
    assert.equal(intake.draft.lockedCard?.totalPoolYuan, 0);
    assert.equal(intake.scored.scores[0]?.hasImmunity, true);
  }
});

test('R2 P0-3 主路径独有五杀且回退路径返回有效帧时，合并保留五杀免死并将奖池降为 5 元', async () => {
  const pentakillEvent = { type: 'CHAMPION_SPECIAL_KILL', timestamp: 900_000, killerId: 2, multiKillLength: 5 };
  const homeKills = [3, 3, 9, 8, 2];
  const enemyKills = [4, 5, 6, 8, 1];
  const killEvents: Record<string, unknown>[] = [];
  let ts = 240_000;
  for (let i = 0; i < 5; i += 1) {
    for (let k = 0; k < homeKills[i]!; k += 1) {
      killEvents.push({
        type: 'CHAMPION_KILL', timestamp: ts, killerId: i + 1, victimId: 6 + ((i + k) % 5),
        assistingParticipantIds: [], position: { x: 7000, y: 7000 },
      });
      ts += 15_000;
    }
    for (let k = 0; k < enemyKills[i]!; k += 1) {
      killEvents.push({
        type: 'CHAMPION_KILL', timestamp: ts, killerId: 6 + i, victimId: 1 + ((i + k) % 5),
        assistingParticipantIds: [], position: { x: 7000, y: 7000 },
      });
      ts += 15_000;
    }
  }
  const frames = Array.from({ length: 16 }, (_, minute) => ({
    timestamp: minute * 60_000,
    participantFrames: Object.fromEntries(Array.from({ length: 10 }, (_, idx) => [
      String(idx + 1),
      { participantId: idx + 1, totalGold: 500 + minute * 380, xp: minute * 460, position: { x: 7000, y: 7000 } },
    ])),
    events: minute === 15 ? killEvents : [],
  }));
  const collector = createSyntheticPanelCollector({
    timeline(url) {
      if (url.includes('/game-timelines/')) return { frames: [{ timestamp: 900_000, events: [pentakillEvent] }] };
      if (url.endsWith('/timeline')) return { frames };
      return null;
    },
  });
  await collector.handleGameflowPhase('Lobby');
  await collector.handleGameflowPhase('InProgress');
  const result = await collector.handleGameflowPhase('EndOfGame');
  const snapshot = result?.snapshot;
  assert.ok(snapshot?.timeline);
  assert.equal(snapshot.timeline.frames.length, 16);
  assert.ok(snapshot.timeline.events.some((event) => event.type === 'multiKill' && event.participantId === 2 && event.count === 5));
  const intake = processMatchSnapshot({
    snapshot, config: AppConfigSchema.parse({}), consecutiveLossesBefore: 0, nowMs: 0,
  });
  assert.ok(intake.ok);
  assert.equal(intake.scored.scores.find((player) => player.role === 'JUNGLE')?.hasImmunity, true);
  assert.equal(resolveArbitration(intake.draft, { kind: 'useDefault' }, { nowMs: 0 }).totalPoolYuan, 5);
});

test('R1 P0-4 赛后时间轴退避期间重回大厅，上一局核验批次与十元奖池保持有效', async () => {
  let reachedRetry!: () => void;
  let releaseRetry!: () => void;
  const reached = new Promise<void>((resolve) => { reachedRetry = resolve; });
  const retry = new Promise<void>((resolve) => { releaseRetry = resolve; });
  let memberCount = 5;
  const collector = createSyntheticPanelCollector({
    lobby: () => ({ members: Array.from({ length: memberCount }, (_, i) => ({ puuid: 'synthetic-' + (i + 1) })) }),
    wait: () => { reachedRetry(); return retry; },
  });
  await collector.handleGameflowPhase('Lobby');
  await collector.handleGameflowPhase('InProgress');
  const settling = collector.handleGameflowPhase('EndOfGame');
  await reached;
  memberCount = 0;
  await collector.handleGameflowPhase('Lobby');
  assert.deepEqual(collector.getCachedPremade(), []);
  releaseRetry();
  const result = await settling;
  assert.equal(result?.snapshot?.matchId, PANEL_GAME_ID);
  assert.equal(result?.snapshot?.premadeVerified, true);
  assert.equal(result?.snapshot?.panelOnlyTrusted, true);
  const intake = processMatchSnapshot({
    snapshot: result!.snapshot!, config: AppConfigSchema.parse({}), consecutiveLossesBefore: 0, nowMs: 0,
  });
  assert.ok(intake.ok);
  assert.equal(resolveArbitration(intake.draft, { kind: 'useDefault' }, { nowMs: 0 }).totalPoolYuan, 10);
});

test('R1 P0-5 赛前成功读取空或不足五人的名单即撤销核验，暂时读取错误保留本批已知名单', async () => {
  for (const count of [0, 4, null]) {
    let reads = 0;
    const collector = createSyntheticPanelCollector({
      lobby: () => {
        const size = reads++ === 0 ? 5 : count;
        if (size === null) throw new Error('lobby unavailable');
        return { members: Array.from({ length: size }, (_, i) => ({ puuid: 'synthetic-' + (i + 1) })) };
      },
    });
    await collector.handleGameflowPhase('Lobby');
    assert.equal(collector.getCachedPremade().length, 5);
    await collector.handleGameflowPhase('Matchmaking');
    assert.equal(collector.getCachedPremade().length, count ?? 5);
    await collector.handleGameflowPhase('InProgress');
    const result = await collector.handleGameflowPhase('EndOfGame');
    assert.equal(result?.snapshot?.premadeVerified, count === null);
    assert.equal(result?.snapshot?.premadeVerifiedAt !== undefined, count === null);
  }
});

test('首次在选人页接入，组队接口缺失时只回退成员列表，并等待延迟结算面板', async () => {
  const calls: string[] = [];
  let reads = 0;
  const collector = createReadOnlyCollector({
    nativeLive: true, now: () => 1_759_999_999_000, wait: async () => {},
    lcu: { async getJson<T>(url: string) {
      calls.push(url);
      if (url === '/lol-lobby/v2/lobby') throw Error('not available');
      if (url === '/lol-lobby/v2/lobby/members') return makeRawMatch().participants!.slice(0, 5) as T;
      if (url.endsWith('current-summoner')) return { puuid: 'puuid-1' } as T;
      if (url.endsWith('eog-stats-block')) return { gameId: ++reads === 1 ? 0 : 90001234 } as T;
      if (url.endsWith('games/90001234')) return makeRawMatch() as T;
      return makeRawTimeline() as T;
    } },
  });
  await collector.handleGameflowPhase('ChampSelect');
  await collector.handleGameflowPhase('ChampSelect');
  assert.equal(collector.getCachedPremade().length, 5);
  await collector.handleGameflowPhase('GameStart');
  await collector.handleGameflowPhase('InProgress');
  assert.deepEqual(calls, ['/lol-lobby/v2/lobby', '/lol-lobby/v2/lobby/members']);
  const result = await collector.handleGameflowPhase('EndOfGame');
  assert.equal(reads, 2);
  assert.equal(result?.status, 'collected');
  assert.equal(result?.snapshot?.premadeVerified, true);
  assert.equal(result?.snapshot?.panelOnlyTrusted, true);
});

test('选人首局详情延迟后仅同一局可用赛前名单补录，新大厅不能覆盖或复用该证明', async () => {
  let reads = 0, waits = 0, inLobby = false;
  const collector = createReadOnlyCollector({
    nativeLive: true, now: () => 1_759_999_999_000, wait: async () => { waits++; },
    lcu: { async getJson<T>(url: string) {
      if (url.endsWith('/lobby')) return { members: inLobby ? [] : makeRawMatch().participants!.slice(0, 5) } as T;
      if (url.endsWith('current-summoner')) return { puuid: 'puuid-1' } as T;
      if (url.endsWith('eog-stats-block')) return { gameId: 90001234 } as T;
      if (url.endsWith('games/90001234')) {
        reads++;
        if (reads === 1) throw Error('not ready');
        if (reads === 2) return {} as T;
        if (reads === 3) return { ...makeRawMatch(), gameId: 80001234 } as T;
        return makeRawMatch() as T;
      }
      if (url.endsWith('games/90001235')) return { ...makeRawMatch(), gameId: 90001235 } as T;
      return makeRawTimeline() as T;
    } },
  });
  await collector.handleGameflowPhase('ChampSelect');
  await collector.handleGameflowPhase('InProgress');
  const error = await collector.handleGameflowPhase('EndOfGame');
  assert.equal(error?.status, 'error');
  assert.equal(reads, 3);
  assert.equal(waits, 2);
  inLobby = true;
  await collector.handleGameflowPhase('Lobby');
  const load = (id: string) => collector.collectHistoricalMatch(id, { ourPuuid: 'puuid-1' });
  assert.equal((await load('90001235')).snapshot?.premadeVerified, false);
  const previous = (await load('90001234')).snapshot!;
  assert.equal(previous.premadeVerified, true);
  assert.equal(previous.premadeVerifiedAt, 1_759_999_999_000);
  assert.equal(previous.panelOnlyTrusted, undefined);
  assert.equal(previous.origin, 'lcu-history');
});

test('上局面板未更新时等待新编号，详情空响应仅低频重读，连续两局不重不漏', async () => {
  let ids = 0;
  const reads: string[] = [];
  const collector = createReadOnlyCollector({
    nativeLive: true, now: () => 1_759_999_999_000, wait: async () => {},
    lcu: { async getJson<T>(url: string) {
      if (url.endsWith('/lobby')) return { members: makeRawMatch().participants!.slice(0, 5) } as T;
      if (url.endsWith('current-summoner')) return { puuid: 'puuid-1' } as T;
      if (url.endsWith('eog-stats-block')) return { gameId: ++ids <= 2 ? 90001234 : 90001235 } as T;
      if (url.includes('/games/')) {
        reads.push(url);
        if (reads.length === 2) return { participants: [] } as T;
        return { ...makeRawMatch(), gameId: Number(url.split('/').at(-1)) } as T;
      }
      return makeRawTimeline() as T;
    } },
  });
  for (const matchId of ['90001234', '90001235']) {
    await collector.handleGameflowPhase('ChampSelect');
    await collector.handleGameflowPhase('InProgress');
    const next = await collector.handleGameflowPhase('EndOfGame');
    assert.equal(next?.snapshot?.matchId, matchId);
    assert.equal(next?.status, 'collected');
    assert.equal(await collector.handleGameflowPhase('EndOfGame'), null);
  }
  assert.equal(reads.length, 3);
});

test('选人五个席位仅部分可读时只向同一组队的成员接口再核实一次', async () => {
  const team = makeRawMatch().participants!.slice(0, 5);
  const reads: string[] = [];
  const collector = createReadOnlyCollector({ lcu: { async getJson<T>(path: string) {
    reads.push(path);
    if (path.endsWith('/lobby')) return { members: [{}, ...team.slice(1)] } as T;
    if (path.endsWith('/lobby/members')) return team as T;
    throw Error('unexpected request');
  } } });
  await collector.handleGameflowPhase('ChampSelect');
  assert.equal(collector.getCachedPremade().length, 5);
  assert.deepEqual(reads, ['/lol-lobby/v2/lobby', '/lol-lobby/v2/lobby/members']);
});

test('选人名单缺失、重复、超员或局中才接入时仍可复盘，不能获得正式五排资格', async () => {
  for (const ids of [[], [1, 2, 3], [1, 1, 2, 3, 4], [1, 2, 3, 4, 0], [1, 2, 3, 4, 5, 6], null]) {
    const collector = createSyntheticPanelCollector({ lobby: () => ({
      members: (ids ?? []).map(n => ({ puuid: n ? 'synthetic-' + n : '0000-0000' })),
    }) });
    if (ids) await collector.handleGameflowPhase('ChampSelect');
    assert.ok(collector.getCachedPremade().length < 5);
    await collector.handleGameflowPhase('InProgress');
    const result = await collector.handleGameflowPhase('EndOfGame');
    assert.equal(result?.eligibility?.reason, 'not_five_stack');
    assert.equal(result?.snapshot?.premadeVerified, false);
    assert.equal(!!result?.unverifiedPreview, !ids?.length || ids.length === 5);
    const params = { snapshot: result!.snapshot!, config: AppConfigSchema.parse({}), consecutiveLossesBefore: 0 };
    assert.equal(processMatchSnapshot(params).ok, false);
    assert.ok(processMatchSnapshot({ ...params, mode: 'replay' }).ok);
  }
});

test('进入游戏时作废选人名单的延迟响应，不触发后续请求', async () => {
  const paths: string[] = [];
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const collector = createReadOnlyCollector({ lcu: { async getJson<T>(url: string) {
    paths.push(url);
    await ready;
    return { members: [] } as T;
  } } });
  const pending = collector.handleGameflowPhase('ChampSelect');
  await collector.handleGameflowPhase('InProgress');
  release();
  await pending;
  assert.deepEqual(paths, ['/lol-lobby/v2/lobby']);
  assert.deepEqual(collector.getCachedPremade(), []);
});

test('R1 P1-15 战绩胜负间接身份匹配要求两个方向都唯一', async () => {
  const entry = (gameId: number, identities: [number, string][]) => ({
    gameId, gameCreation: gameId,
    participantIdentities: identities.map(([participantId, puuid]) => ({ participantId, player: { puuid } })),
    participants: [{ participantId: 2, win: false }, { participantId: 1, win: true }],
  });
  const collector = createReadOnlyCollector({
    lcu: {
      async getJson<T>(path: string): Promise<T> {
        return (path.includes('current-summoner') ? { puuid: 'synthetic-self' } : { games: [
          entry(3, [[1, 'synthetic-self'], [1, 'synthetic-other']]),
          entry(2, [[1, 'synthetic-self'], [2, 'synthetic-self']]),
          entry(1, [[1, 'synthetic-self'], [2, 'synthetic-other']]),
        ] }) as T;
      },
    },
  });
  assert.deepEqual((await collector.listRecentMatches()).matches.map((match) => match.won), [null, null, true]);
});
