import { z } from 'zod';
import { CHAMPION_IDS, championName } from '../../scoring/archetypes';
import { deathRiskNote } from '../../scoring/explain';
import { laneSummary } from '../../scoring/laning';
import { ROLES, type MatchPlayer, type MatchSnapshot, type PlayerScore } from '../../shared';

const monsters = { baron: '大龙', dragon: '小龙', elderDragon: '远古龙', herald: '先锋', voidGrub: '巢虫', other: '史诗野怪' };
const champions = new Set(Object.values(CHAMPION_IDS));
const minute = 60_000;
const clock = (ms: number) => Math.floor(ms / minute) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0');

export function reviewTimeline(snapshot: MatchSnapshot, player: MatchPlayer) {
  const id = player.participantId;
  const unavailable = { periods: [] as string[], events: [] as string[], partial: true };
  if (!snapshot.timeline || player.participantIdKnown === false || id <= 0 ||
      snapshot.players.filter(p => p.participantId === id).length !== 1) return unavailable;

  const stats = player.stats;
  const stages = [0, 15, 25].map(() => ({ kills: 0, deaths: 0, assists: 0 }));
  const events: string[] = [];
  const ordered = [...snapshot.timeline.events].sort((a, b) => a.timestampMs - b.timestampMs);
  for (const event of ordered) {
    const t = event.timestampMs;
    const stage = stages[t < 15 * minute ? 0 : t < 25 * minute ? 1 : 2]!;
    let detail = '';
    if (event.type === 'championKill') {
      if (event.victimId === id) { stage.deaths++; detail = '阵亡'; }
      else if (event.killerId === id) { stage.kills++; detail = '击杀'; }
      else if (event.assistingParticipantIds?.includes(id)) { stage.assists++; detail = '助攻'; }
    } else if (event.type === 'epicMonsterKill') {
      // The last hitter owns the objective. Cross-team damage cannot imply an assist.
      const killers = snapshot.players.filter(p => p.participantIdKnown !== false && p.participantId === event.killerId);
      if (killers.length !== 1 || killers[0]!.teamId !== event.teamId) {
        detail = monsters[event.monster] + '归属待核';
      } else {
        const ours = event.teamId === player.teamId;
        detail = (ours ? '我方' : '敌方') + '拿下' + monsters[event.monster];
        if (event.killerId === id) detail += '（本人击杀）';
        else if (ours && event.assistingParticipantIds?.includes(id)) detail += '（本人助攻）';
      }
    } else if (event.type === 'multiKill' && event.participantId === id) {
      detail = event.count + ' 连杀';
    } else if (event.type === 'buildingKill' && (event.building !== 'turret' || event.killerId === id)) {
      detail = (event.destroyedTeamId === player.teamId ? '我方' : '敌方') +
        ({ turret: '防御塔', inhibitor: '水晶', nexus: '基地' })[event.building] + '被摧毁';
    }
    if (detail) events.push(clock(t) + ' ' + detail);
  }
  if (!events.length) return unavailable;
  const partialKda = (['kills', 'deaths', 'assists'] as const).some(key =>
    stages.reduce((sum, s) => sum + s[key], 0) !== stats[key]);
  const partial = partialKda || !!stats.missingKda?.length || events.length > 71;
  const periods = ['前期（15 分前）', '中期（15 至 25 分）', '后期（25 分起）']
    .slice(0, snapshot.durationMs >= 25 * minute ? 3 : snapshot.durationMs >= 15 * minute ? 2 : 1)
    .map((label, i) => {
      const { kills, deaths, assists } = stages[i]!;
      return label + ' ' + [kills, deaths, assists].join('/');
    });
  return { periods, events: events.slice(-71), partial };
}

const credentials = /(?:token|bearer|password|api[-_ ]?key|secret|密码|密钥|口令|sk-|:\/\/|@|\p{Cc})/iu;
const identifiers = /#|\d{9,}|[a-z0-9_-]{24,}/i;

const judgmentSchema = z.strictObject({
  delta: z.number().int().min(-15).max(15),
  reason: z.string().trim().min(1).refine(text =>
    [...text].length <= 160 && /\p{Script=Han}/u.test(text) && !credentials.test(text) && !identifiers.test(text)),
  needsReview: z.boolean(),
}).refine(answer => !answer.needsReview || answer.delta === 0);

export function parseJudgment(value: unknown) {
  return judgmentSchema.parse(value);
}

export function cleanPlayNote(snapshot: MatchSnapshot, note: string): string {
  const text = note.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!text || text.length > 500) throw new Error('请填写 1 至 500 字复盘。');
  if (credentials.test(text)) throw new Error('请先移除账号、联系方式、链接和密钥。');
  const privateNames = snapshot.players.flatMap(p => [p.playerId, p.displayName, p.displayName.split('#')[0]!]);
  privateNames.push(snapshot.matchId);
  const names = privateNames.map(s => s.normalize('NFKC').replace(/\s+/gu, ' ').trim())
    .filter(Boolean).sort((a, b) => b.length - a.length).map(s => s.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'));
  const clean = names.length ? text.replace(new RegExp(names.join('|'), 'giu'), '某人') : text;
  if (identifiers.test(clean)) throw new Error('请移除账号和长串标识符后重试。');
  if (clean.length > 500) throw new Error('脱敏后超过 500 字，请精简描述。');
  return clean;
}

export function buildPlayContext(snapshot: MatchSnapshot, score: PlayerScore, note: string) {
  const player = snapshot.players.find(p => p.playerId === score.playerId && p.teamId === snapshot.ourTeamId);
  if (!player || snapshot.winningTeamKnown === false || snapshot.ourTeamKnown === false) {
    throw new Error('我方或胜负信息不完整，暂时无法判分。');
  }
  const { periods, events, partial } = reviewTimeline(snapshot, player);
  const hero = championName(player.champion);
  const { kills, deaths, assists, damageToChampions } = player.stats;
  const protection = score.protection;
  const summary = protection ? [
    (protection.reviewed ? '房主核对' : '面板') + ' · 队友治疗 ' + (protection.healing ?? '未知') +
    '，队友护盾 ' + (protection.shielding ?? '未知') + '，合计 ' + (protection.total ?? '未知') + '。勿重复计分。',
  ] : [];
  if (score.deathRisk) summary.push('自动分已计入频繁阵亡。' + deathRiskNote(score));
  if (score.roleQuest || score.laneEvidence) {
    const growth = score.dimensions?.some(d => d.key === 'laneLead' && d.laneAdvantage !== null);
    summary.push((growth ? '本人对线发育差已计入，勿重复计分。' : '对线差值仅供核实。') +
      (score.roleQuest ? '任务差已计入。' : '任务时间不足。') +
      '技能来源数不等于命中数，不能据此认定责任。', ...laneSummary(score));
  }
  const limited = partial || summary.length + periods.length + events.length > 75;
  if (limited && events.length) summary.push('时间轴仅有部分记录，未记录不代表未参与');
  return {
    hero: champions.has(hero) ? hero : 'Unknown',
    role: score.roleKnown === false || !ROLES.includes(score.role) ? 'UNKNOWN' : score.role,
    won: player.teamId === snapshot.winningTeamId,
    durationSeconds: Math.floor(snapshot.durationMs / 1000),
    kills, deaths, assists,
    damage: damageToChampions === null ? null : Math.round(damageToChampions),
    automaticScore: Number((score.normalizedScore - (score.review?.delta ?? 0)).toFixed(1)),
    events: [...summary, ...periods, ...events.slice(-(75 - summary.length - periods.length))],
    note: cleanPlayNote(snapshot, note),
  };
}
