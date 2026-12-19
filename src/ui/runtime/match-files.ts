import { z } from 'zod';
import { anonymizeMatchSnapshot } from '../../lcu';
import { ROLES, ROLE_SOURCES, type MatchSnapshot } from '../../shared';
import { asJsonReplay } from './session';
import { saveNativeAnonymizedJson } from './tauri-bridge';

const amount = z.number().nonnegative();
const counter = amount.int();
const observed = amount.nullable();
const optionalObserved = observed.optional();
const text = z.string().trim().min(1);
const team = z.union([z.literal(100), z.literal(200)]);
const participantId = counter.positive();
const flag = z.boolean().optional();
const role = z.enum(ROLES);
const coords = z.object({ x: z.number(), y: z.number() }).nullable();
const stats = z.object({
  kills: counter, deaths: counter, assists: counter, pentakills: counter.optional(),
  damageToChampions: observed, damageTaken: observed, turretDamage: observed,
  goldEarned: observed, visionScore: observed, crowdControlSeconds: observed,
  allyHealing: observed, allyShielding: observed, killParticipation: amount.max(1).nullable(),
  epicMonsterParticipation: observed, damageSelfMitigated: optionalObserved, damageDealtToObjectives: optionalObserved,
  wardsPlaced: optionalObserved, wardsKilled: optionalObserved, controlWardsBought: optionalObserved,
  minionsKilled: optionalObserved, neutralMinionsKilled: optionalObserved, champLevel: optionalObserved,
  timeDeadSeconds: optionalObserved, turretKills: optionalObserved, epicMonsterOpportunities: optionalObserved,
  epicMonsterOpportunityCount: optionalObserved, epicMonsterParticipationComplete: flag,
  epicMonsterSource: z.enum(['timeline', 'challenges']).optional(),
  missingKda: z.array(z.enum(['kills', 'deaths', 'assists'])).optional(),
  challenges: z.record(z.string(), z.union([z.number(), z.boolean()])).nullable(),
});
const assists = z.array(participantId).nullable();
const killer = participantId.nullable();
const events = z.discriminatedUnion('type', [
  z.object({ type: z.literal('championKill'), timestampMs: amount, victimId: participantId, killerId: killer,
    enemyAbilitySources: counter.min(1).max(20).optional(),
    killerIdKnown: flag, assistingParticipantIds: assists, position: coords }),
  z.object({ type: z.literal('multiKill'), timestampMs: amount, participantId, count: counter }),
  z.object({ type: z.literal('epicMonsterKill'), timestampMs: amount,
    monster: z.enum(['baron', 'elderDragon', 'dragon', 'herald', 'voidGrub', 'other']),
    teamId: team, killerId: killer, assistingParticipantIds: assists, stolen: z.boolean().nullable() }),
  z.object({ type: z.literal('buildingKill'), timestampMs: amount, building: z.enum(['turret', 'inhibitor', 'nexus']),
    destroyedTeamId: team, lane: z.enum(['TOP', 'MIDDLE', 'BOTTOM']).nullable(), killerId: killer }),
  z.object({ type: z.literal('gameEnd'), timestampMs: amount, winningTeamId: team }),
]);
const snapshotSchema = z.object({
  matchId: text.max(160), endedAt: z.string().refine((value) => Number.isFinite(Date.parse(value))),
  endedAtKnown: flag, durationMs: amount, mapId: counter, gameMode: text, queueId: counter.nullable(),
  ourTeamId: team, winningTeamId: team, ourTeamKnown: flag, winningTeamKnown: flag,
  premadeVerified: flag, anonymized: flag, demonstration: flag, premadePlayerIds: z.array(text).nullable(),
  players: z.array(z.object({
    playerId: text, displayName: text, participantId: z.number().int(), participantIdKnown: flag, teamId: team,
    role: role.nullable(), roleSource: z.enum(ROLE_SOURCES).optional(), champion: text, afk: z.boolean().nullable(), stats,
    roleQuest: z.object({ role, source: z.enum(['panel', 'timeline', 'item']), timestampMs: counter.min(180_000) }).optional(),
  }).refine((player) => player.participantId > 0 || (player.participantId < 0 && player.participantIdKnown === false),
    { path: ['participantId'], message: '负数参赛者标识仅用于身份待核的选手' })).min(1).max(10),
  timeline: z.object({
    events: z.array(events),
    frames: z.array(z.object({ timestampMs: amount, participants: z.array(z.object({
      participantId, position: coords, totalGold: observed, experience: observed, alive: z.boolean().nullable(),
      minionsKilled: counter.max(5000).optional(), jungleMinionsKilled: counter.max(5000).optional(),
    })) })),
  }).nullable(),
}).refine(match => match.players.every(p => !p.roleQuest || p.roleQuest.timestampMs <= match.durationMs),
  { message: '分线任务时间超出对局时长' });

export function parseReplayFile(value: unknown): MatchSnapshot {
  return asJsonReplay(snapshotSchema.parse(value));
}

export interface ReplayEntry {
  snapshot: MatchSnapshot;
  label: string;
  local?: boolean;
}

export async function readReplayFiles(files: readonly Pick<File, 'name' | 'text'>[]) {
  return Promise.all(files.map(async (file) => {
    try { return { label: file.name, snapshot: parseReplayFile(JSON.parse(await file.text())) }; }
    catch { return { label: file.name, snapshot: null }; }
  }));
}

export function mergeReplayFiles(
  existing: ReplayEntry[], incoming: Awaited<ReturnType<typeof readReplayFiles>>, getAllowed?: (snapshot: MatchSnapshot) => boolean,
) {
  const byId = new Map(existing.map((entry) => [entry.snapshot.matchId, entry]));
  const counts = { imported: 0, duplicate: 0, broken: 0, unsupported: 0 };
  const details: string[] = [];
  let latestId: string | undefined;
  const timeOf = (entry: (typeof incoming)[number]) => entry.snapshot ? Date.parse(entry.snapshot.endedAt) : -Infinity;
  for (const entry of [...incoming].sort((a, b) => timeOf(a) - timeOf(b))) {
    const { snapshot, label } = entry;
    if (!snapshot) { counts.broken++; details.push(`${label} 格式损坏`); }
    else if (byId.has(snapshot.matchId)) { counts.duplicate++; details.push(`${label} 已存在`); }
    else if (getAllowed && !getAllowed(snapshot)) { counts.unsupported++; details.push(`${label} 不符合试算条件`); }
    else {
      counts.imported++;
      latestId = snapshot.matchId;
      byId.set(snapshot.matchId, { snapshot, label });
      details.push(`${label} 已导入`);
    }
  }
  return { entries: [...byId.values()].sort((a, b) => Date.parse(a.snapshot.endedAt) - Date.parse(b.snapshot.endedAt)),
    counts, details, latestId };
}

export function createMatchExport(snapshot: MatchSnapshot) {
  const safe = anonymizeMatchSnapshot(snapshot);
  const id = safe.matchId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 58) || 'match';
  return { filename: `rift-${id}.json`, content: JSON.stringify(safe, null, 2) };
}

export async function saveMatchExport(data: ReturnType<typeof createMatchExport>, desktop: boolean) {
  if (desktop) return { path: await saveNativeAnonymizedJson(data.filename, data.content) };
  const url = URL.createObjectURL(new Blob([data.content], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = data.filename;
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
  return { path: null };
}
