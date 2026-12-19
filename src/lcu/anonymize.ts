import { ROLES, ROLE_SOURCES, validQuestTime, type MatchSnapshot, type PlayerStats, type TimelineData } from '../shared';
import { isDemonstrationSnapshot } from './filter';

const STAT_KEYS = [
  'kills', 'deaths', 'assists', 'pentakills', 'damageToChampions', 'damageTaken', 'turretDamage',
  'goldEarned', 'visionScore', 'crowdControlSeconds', 'allyHealing', 'allyShielding',
  'killParticipation', 'epicMonsterParticipation', 'damageSelfMitigated', 'damageDealtToObjectives',
  'wardsPlaced', 'wardsKilled', 'controlWardsBought', 'minionsKilled', 'neutralMinionsKilled',
  'champLevel', 'timeDeadSeconds', 'turretKills', 'epicMonsterOpportunities', 'epicMonsterOpportunityCount', 'epicMonsterSource',
  'missingKda', 'epicMonsterParticipationComplete',
] as const satisfies readonly (keyof PlayerStats)[];

const CHALLENGE_KEYS = [
  'teamDamagePercentage', 'killParticipation', 'baronTakedowns', 'elderDragonTakedowns',
  'dragonTakedowns', 'riftHeraldTakedowns', 'voidMonsterKill', 'objectivesStolen',
  'effectiveHealAndShielding', 'damageTakenOnTeamPercentage', 'visionScorePerMinute',
  'visionScoreAdvantageLaneOpponent', 'controlWardsPlaced', 'wardTakedowns', 'soloKills',
  'laneMinionsFirst10Minutes', 'goldPerMinute', 'damagePerMinute',
] as const;

function exportChallenges(challenges: PlayerStats['challenges']): PlayerStats['challenges'] {
  const entries = CHALLENGE_KEYS.flatMap((key) => {
    const value = challenges?.[key];
    return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
      ? [[key, value] as const] : [];
  });
  return entries.length ? Object.fromEntries(entries) : null;
}

function exportTimeline(timeline: TimelineData | null): TimelineData | null {
  if (!timeline) return null;
  const point = (value: { x: number; y: number } | null) => value && { x: value.x, y: value.y };
  return {
    frames: timeline.frames.map(({ timestampMs, participants }) => ({
      timestampMs,
      participants: participants.map(({ participantId, position, totalGold, experience, alive, minionsKilled, jungleMinionsKilled }) => ({
        participantId, position: point(position), totalGold, experience, alive,
        ...(Number.isSafeInteger(minionsKilled) && { minionsKilled }),
        ...(Number.isSafeInteger(jungleMinionsKilled) && { jungleMinionsKilled }),
      })),
    })),
    events: timeline.events.map((event) => {
      const { type, timestampMs } = event;
      switch (type) {
        case 'championKill': return {
          type, timestampMs, victimId: event.victimId, killerId: event.killerId, killerIdKnown: event.killerIdKnown,
          ...(Number.isSafeInteger(event.enemyAbilitySources) && { enemyAbilitySources: event.enemyAbilitySources }),
          assistingParticipantIds: event.assistingParticipantIds, position: point(event.position),
        };
        case 'epicMonsterKill': return {
          type, timestampMs, monster: event.monster, teamId: event.teamId, stolen: event.stolen,
          killerId: event.killerId, assistingParticipantIds: event.assistingParticipantIds,
        };
        case 'buildingKill': return {
          type, timestampMs, building: event.building, destroyedTeamId: event.destroyedTeamId,
          lane: event.lane, killerId: event.killerId,
        };
        case 'multiKill': return { type, timestampMs, participantId: event.participantId, count: event.count };
        case 'gameEnd': return { type, timestampMs, winningTeamId: event.winningTeamId };
      }
    }),
  };
}

/** Exports only the snapshot fields. Imported JSON can have extra provider identity fields. */
export function anonymizeMatchSnapshot(snapshot: MatchSnapshot): MatchSnapshot {
  const ids = new Map<string, string>();
  const anonymousId = (oldId: string): string => {
    const existing = ids.get(oldId);
    if (existing) return existing;
    const replacement = `anon-player-${ids.size + 1}`;
    ids.set(oldId, replacement);
    return replacement;
  };
  const { matchId, endedAt, durationMs, mapId, gameMode, queueId, ourTeamId, winningTeamId,
    ourTeamKnown, winningTeamKnown, endedAtKnown, premadeVerified, demonstration, timeline } = snapshot;
  const demo = demonstration || isDemonstrationSnapshot(snapshot);
  const verified = !demo && !snapshot.anonymized && premadeVerified === true &&
    (snapshot.origin === 'live-lobby' || snapshot.origin === 'lcu-history');
  const players = [...snapshot.players].sort((a, b) => a.participantId - b.participantId)
    .map(({ playerId, participantId, participantIdKnown, teamId, role, roleSource, champion, afk, stats, roleQuest }) => {
      const id = anonymousId(playerId);
      return {
        playerId: id, displayName: `玩家 ${ids.size}`, participantId, participantIdKnown, teamId, role, roleSource: roleSource && ROLE_SOURCES.includes(roleSource) ? roleSource : undefined, champion, afk,
        ...(roleQuest && ROLES.includes(roleQuest.role) && ['item', 'panel', 'timeline'].includes(roleQuest.source) &&
          validQuestTime(roleQuest.timestampMs, durationMs) && {
            roleQuest: { role: roleQuest.role, timestampMs: roleQuest.timestampMs, source: roleQuest.source },
          }),
        stats: {
          ...Object.fromEntries(STAT_KEYS.filter((key) => stats[key] !== undefined).map((key) => [key, stats[key]])),
          challenges: exportChallenges(stats.challenges),
        } as unknown as PlayerStats,
      };
    });
  return {
    matchId, endedAt, durationMs, mapId, gameMode, queueId, ourTeamId, winningTeamId,
    ourTeamKnown, winningTeamKnown, endedAtKnown,
    ...(verified ? {
      origin: snapshot.origin, premadeVerified: true, localVerifiedCapture: true,
      scoringMode: snapshot.panelOnlyTrusted === true ? 'panel-only' : 'full',
    } : { origin: 'json-import', premadeVerified: false }),
    ...(demo ? { demonstration: true } : {}),
    anonymized: true,
    players, timeline: exportTimeline(timeline),
    premadePlayerIds: verified ? snapshot.premadePlayerIds?.map(anonymousId) ?? null : null,
  };
}
