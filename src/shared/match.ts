export const ROLES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'] as const;
export type Role = (typeof ROLES)[number];
export type TeamId = 100 | 200;

/** Source data only. An item transition is a hint until a host confirms the pair. */
export interface RoleQuest {
  role: Role;
  timestampMs: number;
  source: 'timeline' | 'panel' | 'item';
}

export const validQuestTime = (ms: unknown, durationMs: number): ms is number =>
  typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 180_000 &&
  Number.isFinite(durationMs) && ms <= durationMs;

export interface PlayerStats {
  kills: number;
  pentakills?: number;
  deaths: number;
  assists: number;
  damageToChampions: number | null;
  damageTaken: number | null;
  turretDamage: number | null;
  goldEarned: number | null;
  visionScore: number | null;
  crowdControlSeconds: number | null;
  allyHealing: number | null;
  allyShielding: number | null;
  /** Fraction in [0, 1]. */
  killParticipation: number | null;
  epicMonsterParticipation: number | null;
  damageSelfMitigated?: number | null;
  damageDealtToObjectives?: number | null;
  wardsPlaced?: number | null;
  wardsKilled?: number | null;
  controlWardsBought?: number | null;
  minionsKilled?: number | null;
  neutralMinionsKilled?: number | null;
  champLevel?: number | null;
  timeDeadSeconds?: number | null;
  turretKills?: number | null;
  /** Weighted total across both teams, using the same units as participation. */
  epicMonsterOpportunities?: number | null;
  /** Number of encounters. A wave of Void Grubs is a single encounter. */
  epicMonsterOpportunityCount?: number | null;
  epicMonsterParticipationComplete?: boolean;
  epicMonsterSource?: 'timeline' | 'challenges';
  missingKda?: ('kills' | 'deaths' | 'assists')[];
  challenges: Record<string, number | boolean> | null;
}

export const ROLE_SOURCES = ['teamPosition', 'individualPosition', 'eog', 'legacyLane', 'unknown'] as const;
export type RoleSource = (typeof ROLE_SOURCES)[number];

export interface MatchPlayer {
  /** Stable anonymized identity used by the lobby, match, and local KOOK mapping. */
  playerId: string;
  displayName: string;
  participantId: number;
  /** False when the provider identity could not be joined to the timeline. */
  participantIdKnown?: boolean;
  teamId: TeamId;
  role: Role | null;
  roleSource?: RoleSource;
  roleQuest?: RoleQuest;
  champion: string;
  afk: boolean | null;
  stats: PlayerStats;
}

export interface MapPosition {
  x: number;
  y: number;
}

export interface TimelineParticipantFrame {
  participantId: number;
  position: MapPosition | null;
  totalGold: number | null;
  experience: number | null;
  minionsKilled?: number;
  jungleMinionsKilled?: number;
  alive: boolean | null;
}

export interface TimelineFrame {
  timestampMs: number;
  participants: TimelineParticipantFrame[];
}

export type TimelineEvent =
  | {
      type: 'championKill';
      timestampMs: number;
      victimId: number;
      killerId: number | null;
      /** False if the source omitted the killer field, as opposed to an explicit execution. */
      killerIdKnown?: boolean;
      /** Distinct enemy ability slots with damage recorded at this death. Not a hit count. */
      enemyAbilitySources?: number;
      assistingParticipantIds: number[] | null;
      position: MapPosition | null;
    }
  | {
      type: 'multiKill';
      timestampMs: number;
      participantId: number;
      count: number;
    }
  | {
      type: 'epicMonsterKill';
      timestampMs: number;
      monster: 'baron' | 'elderDragon' | 'dragon' | 'herald' | 'voidGrub' | 'other';
      teamId: TeamId;
      killerId: number | null;
      assistingParticipantIds: number[] | null;
      stolen: boolean | null;
    }
  | {
      type: 'buildingKill';
      timestampMs: number;
      building: 'turret' | 'inhibitor' | 'nexus';
      destroyedTeamId: TeamId;
      lane: 'TOP' | 'MIDDLE' | 'BOTTOM' | null;
      killerId: number | null;
    }
  | {
      type: 'gameEnd';
      timestampMs: number;
      winningTeamId: TeamId;
    };

/** One match-relative clock in milliseconds. Arrays are sorted by timestamp. */
export interface TimelineData {
  frames: TimelineFrame[];
  events: TimelineEvent[];
}

export interface MatchSnapshot {
  matchId: string;
  origin?: 'live-lobby' | 'lcu-history' | 'json-import';
  premadeVerified?: boolean;
  premadeVerifiedAt?: number;
  anonymized?: boolean;
  panelOnlyTrusted?: boolean;
  /** Local anonymized export provenance, stripped on import. */
  localVerifiedCapture?: boolean;
  scoringMode?: 'panel-only' | 'full';
  demonstration?: boolean;
  endedAt: string;
  endedAtKnown?: boolean;
  durationMs: number;
  mapId: number;
  gameMode: string;
  queueId: number | null;
  ourTeamId: TeamId;
  winningTeamId: TeamId;
  winningTeamKnown?: boolean;
  ourTeamKnown?: boolean;
  /** Captured in the lobby before the match. Null means party membership is unknown. */
  premadePlayerIds: string[] | null;
  players: MatchPlayer[];
  /** Null if unavailable after the collector's retries. */
  timeline: TimelineData | null;
}
