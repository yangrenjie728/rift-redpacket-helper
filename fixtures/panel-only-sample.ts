import { createReadOnlyCollector, normalizeMatchSnapshot, type RawLcuMatch, type RawTimeline } from '../src/lcu';

export const PANEL_GAME_ID = '840001';
const CREATION = Date.UTC(2026, 0, 10, 13);

function panelMatch(): RawLcuMatch {
  const champions = ['Ornn', 'Vi', 'Orianna', 'Jinx', 'Leona'];
  const roles = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];
  const baseline = [
    [4, 3, 8, 23000, 32000, 13600, 28, 44, 4200, 7800],
    [5, 3, 11, 21000, 26000, 13600, 38, 37, 4200, 22000],
    [6, 3, 8, 28000, 20000, 13600, 29, 33, 4200, 7800],
    [8, 3, 7, 33000, 17000, 13600, 26, 20, 4200, 7800],
    [1, 4, 21, 9500, 26000, 9000, 78, 68, 800, 7800],
  ];
  const home = [
    [3, 5, 6, 17870, 28162, 11548, 25, 35, 2965, 6546],
    // Two below-baseline players still exercise both ¥5 transfers.
    [3, 6, 8, 16554, 24442, 11738, 32, 31, 2794, 16110],
    [9, 1, 12, 39000, 20000, 16000, 27, 39, 4600, 9000],
    [8, 3, 8, 30000, 17000, 14500, 24, 23, 4400, 7500],
    [2, 1, 22, 12000, 30000, 9800, 94, 86, 900, 8400],
  ];
  return {
    gameId: PANEL_GAME_ID, gameCreation: CREATION, gameDuration: 1800, mapId: 11, gameMode: 'CLASSIC', queueId: 440,
    teams: [{ teamId: 100, win: true }, { teamId: 200, win: false }],
    participants: Array.from({ length: 10 }, (_, index) => {
      const lane = index % 5;
      const teamId = index < 5 ? 100 : 200;
      const [kills, deaths, assists, damage, taken, gold, vision, cc, tower, objectives] =
        (teamId === 100 ? home : baseline)[lane]!;
      return {
        participantId: index + 1, puuid: 'synthetic-' + (index + 1), teamId,
        championName: champions[lane], teamPosition: roles[lane],
        kills, deaths, assists, totalDamageDealtToChampions: damage, totalDamageTaken: taken,
        goldEarned: gold, visionScore: vision, timeCCingOthers: cc, damageDealtToTurrets: tower,
        damageDealtToObjectives: objectives, damageSelfMitigated: taken! * 0.9,
        wardsKilled: lane === 4 ? 10 : 5, controlWardsBought: 6,
      };
    }),
  };
}

export function createSyntheticPanelSnapshot() {
  return {
    ...normalizeMatchSnapshot({
      rawMatch: panelMatch(), rawTimeline: null, premadePlayerIds: lobbyMembers().map((p) => p.puuid),
    }),
    origin: 'live-lobby' as const, premadeVerified: true, panelOnlyTrusted: true,
  };
}

function lobbyMembers() {
  return Array.from({ length: 5 }, (_, index) => ({ puuid: 'synthetic-' + (index + 1) }));
}

export function createSyntheticPanelCollector(options: {
  wait?: (ms: number) => Promise<void>;
  lobby?: () => { members: { puuid: string }[] };
  timeline?: (path: string) => RawTimeline | null;
} = {}) {
  return createReadOnlyCollector({
    nativeLive: true, now: () => CREATION - 1500, wait: options.wait ?? (async () => {}),
    lcu: {
      async getJson<T>(path: string): Promise<T> {
        const responses: Record<string, () => unknown> = {
          '/lol-lobby/v2/lobby': options.lobby ?? (() => ({ members: lobbyMembers() })),
          '/lol-summoner/v1/current-summoner': () => ({ puuid: 'synthetic-1' }),
          '/lol-end-of-game/v1/eog-stats-block': () => ({ gameId: PANEL_GAME_ID }),
          ['/lol-match-history/v1/games/' + PANEL_GAME_ID]: panelMatch,
        };
        const handler = responses[path];
        return (handler ? handler() : options.timeline?.(path) ?? null) as T;
      },
    },
  });
}
