import assert from 'node:assert/strict';
import { test } from 'node:test';
import sample from '../shared/mock-match.json';
import { AppConfigSchema, ROLES, type MatchSnapshot, type PlayerStats, type TeamId, type TimelineFrame } from '../shared';
import { evaluateMatch, resolveArbitration } from '../billing';
import { resolveMatchRoles } from './roles';
import { protectionRoles } from './protection';
import { deathCost, deathRisk } from './death-risk';
import { damageReference } from './metrics';
import { laneWindows } from './laning';
import { buildPlayContext } from '../ui/runtime/play-context';
import { deathRiskNote, explainScore, metricReading, scoreHighlights } from './explain';
import { createSyntheticPanelSnapshot } from '../../fixtures/panel-only-sample';
import {
  interpolateParticipantPosition,
  normalizeTeamScores,
  scoreMatch,
} from './index';

function cloneSample(): MatchSnapshot {
  return structuredClone(sample) as MatchSnapshot;
}

test('mock-match 样本：队内均值严格 100，识别落后抢大龙免死金牌与中单孤身脱节阵亡', () => {
  const result = scoreMatch(cloneSample(), { version: 'v1' });
  assert.equal(result.scores.length, 5);

  const avg =
    result.scores.reduce((sum, item) => sum + item.normalizedScore, 0) / result.scores.length;
  assert.equal(Math.round(avg * 10) / 10, 100);

  const jungle = result.scores.find((p) => p.role === 'JUNGLE')!;
  const middle = result.scores.find((p) => p.role === 'MIDDLE')!;
  assert.equal(jungle.hasImmunity, true);
  assert.equal(middle.hasImmunity, false);
  assert.equal(middle.isolatedDeathAtMs, 2_032_000);
  assert.equal(
    result.scores.filter((p) => p.isolatedDeathAtMs !== null).length,
    1,
  );
  assert.ok(result.highlights.some((h) => h.description.includes('抢下大龙')));
  assert.ok(result.highlights.some((h) => h.description.includes('孤身脱节阵亡')));
});

test('五路防误伤：低参团单带上单推塔补分、0 输出工具人辅助靠视野与控制拿高分', () => {
  const match = cloneSample();
  match.timeline = null;
  const top = match.players.find((p) => p.teamId === 100 && p.role === 'TOP')!;
  top.stats.killParticipation = 0.2;
  top.stats.turretDamage = 12500;
  top.stats.goldEarned = 16500;
  top.stats.damageTaken = 46000;

  const sup = match.players.find((p) => p.teamId === 100 && p.role === 'UTILITY')!;
  sup.stats.damageToChampions = 2000;
  sup.stats.visionScore = 130;
  sup.stats.crowdControlSeconds = 85;
  sup.stats.allyShielding = 9000;
  sup.stats.killParticipation = 0.9;
  sup.stats.deaths = 1;

  const { scores } = scoreMatch(match);
  const topScore = scores.find((p) => p.role === 'TOP')!;
  const supScore = scores.find((p) => p.role === 'UTILITY')!;
  assert.ok(topScore.normalizedScore >= 100, `单带上单应不低于均值: ${topScore.normalizedScore}`);
  assert.ok(supScore.normalizedScore >= 105, `高视野高控辅助应获高分: ${supScore.normalizedScore}`);
});

test('100 分归一化防止极端离群值导致全员塌缩', () => {
  const scores = normalizeTeamScores([3.0, 0.02, 0.0, -0.01, -0.01]);
  const mean = scores.reduce((s, v) => s + v, 0) / scores.length;
  assert.equal(Math.round(mean * 10) / 10, 100);
  assert.ok(scores[0]! > 115, '绝对大腿仍应进入 >115 收款组');
  for (const score of scores.slice(1)) {
    assert.ok(score >= 85, `正常发挥队友不应被离群值拉崩: ${score}`);
  }
});

test('高光免死金牌：五杀触发、经济领先抢龙不触发、开关关闭不触发', () => {
  const match = cloneSample();
  // 把我方 1800s 经济调成领先敌方，抢大龙不应触发免死金牌
  for (const frame of match.timeline!.frames) {
    if (frame.timestampMs === 1_800_000 || frame.timestampMs === 1_860_000) {
      for (const p of frame.participants) {
        if (p.participantId <= 5) p.totalGold = 15000;
      }
    }
  }
  match.timeline!.events.unshift({
    type: 'multiKill',
    timestampMs: 1_500_000,
    participantId: 4,
    count: 5,
  });

  const enabled = scoreMatch(match, { highlightImmunity: true });
  assert.equal(enabled.scores.find((p) => p.role === 'JUNGLE')!.hasImmunity, false);
  assert.equal(enabled.scores.find((p) => p.role === 'BOTTOM')!.hasImmunity, true);

  const disabled = scoreMatch(match, { highlightImmunity: false });
  assert.equal(disabled.scores.every((p) => !p.hasImmunity), true);
});

test('孤身脱节判定防误伤：25 分钟前、超时 60 秒、队友插值距离近、正面团灭均不误伤', () => {
  // 1) 正面高地团灭（队友在 3 秒内接连阵亡）→ 不判脱节
  const teamWipe = cloneSample();
  teamWipe.timeline!.events.splice(2, 0, {
    type: 'championKill',
    timestampMs: 2_034_500,
    victimId: 1,
    killerId: 6,
    assistingParticipantIds: [7, 8],
    position: { x: 4000, y: 5200 },
  });
  const wipeRes = scoreMatch(teamWipe);
  assert.equal(wipeRes.scores.every((p) => p.isolatedDeathAtMs === null), true);

  // 2) 线性插值到阵亡时刻，有存活队友在 2000 码内 → 不判脱节
  const allyNearby = cloneSample();
  // 在 1980s 到 2040s 之间让队友 #2 从 (8500, 9500) 走向 (9300, 10000)，2032s 时距中单 (9500, 10200) < 500 码
  for (const frame of allyNearby.timeline!.frames) {
    if (frame.timestampMs === 1_980_000) {
      frame.participants.find((p) => p.participantId === 2)!.position = { x: 8500, y: 9500 };
    }
    if (frame.timestampMs === 2_040_000) {
      frame.participants.find((p) => p.participantId === 2)!.position = { x: 9300, y: 10000 };
    }
  }
  const nearRes = scoreMatch(allyNearby);
  assert.equal(nearRes.scores.every((p) => p.isolatedDeathAtMs === null), true);

  // 3) 25 分钟前阵亡或超过 60 秒 → 不判脱节
  const early = cloneSample();
  early.durationMs = 1_480_000;
  early.timeline!.events = [
    {
      type: 'championKill',
      timestampMs: 1_450_000,
      victimId: 3,
      killerId: 8,
      assistingParticipantIds: [],
      position: { x: 9500, y: 10200 },
    },
    { type: 'gameEnd', timestampMs: 1_480_000, winningTeamId: 200 },
  ];
  assert.equal(scoreMatch(early).scores.every((p) => p.isolatedDeathAtMs === null), true);
});

test('已阵亡队友的残留坐标不算「存活队友」；时间轴缺失时优雅降级', () => {
  const match = cloneSample();
  // 把队友 #1 设为已阵亡且坐标紧挨中单，但其余存活队友都在 7000 码外 → 仍应判定中单孤身脱节
  for (const frame of match.timeline!.frames) {
    if (frame.timestampMs === 1_980_000 || frame.timestampMs === 2_040_000) {
      const p1 = frame.participants.find((p) => p.participantId === 1)!;
      p1.position = { x: 9400, y: 10100 };
      p1.alive = false;
    }
  }
  match.timeline!.events.find((event) => event.type === 'buildingKill')!.building = 'nexus';
  const withDeadAlly = scoreMatch(match, { version: 'v2' });
  assert.equal(withDeadAlly.scores.find((p) => p.role === 'MIDDLE')!.isolatedDeathAtMs, 2_032_000);

  // 时间轴缺失（降级仅用结算面板算分）
  const noTimeline = cloneSample();
  noTimeline.timeline = null;
  const degraded = scoreMatch(noTimeline);
  assert.equal(degraded.scores.length, 5);
  assert.equal(degraded.highlights.length, 0);
  assert.equal(degraded.scores.every((p) => !p.hasImmunity && p.isolatedDeathAtMs === null), true);
});

test('坐标线性插值精度校验', () => {
  const frames: TimelineFrame[] = [
    {
      timestampMs: 1_800_000,
      participants: [{ participantId: 1, position: { x: 1000, y: 2000 }, totalGold: 10000, experience: 10000, alive: true }],
    },
    {
      timestampMs: 1_860_000,
      participants: [{ participantId: 1, position: { x: 4000, y: 5000 }, totalGold: 10500, experience: 10500, alive: true }],
    },
  ];
  const mid = interpolateParticipantPosition(frames, 1, 1_830_000);
  assert.deepEqual(mid, { x: 2500, y: 3500 });
});

function completeMatch(won = true, minutes = 30): MatchSnapshot {
  const match = cloneSample();
  match.durationMs = minutes * 60_000;
  match.winningTeamId = won ? 100 : 200;
  const profiles: [string, number, number, number, number, number, number, number][] = [
    ['Ornn', 4, 3, 8, 23000, 32000, 28, 44],
    ['Vi', 5, 3, 11, 21000, 26000, 38, 37],
    ['Orianna', 6, 3, 8, 28000, 20000, 29, 33],
    ['Jinx', 8, 3, 7, 33000, 17000, 26, 20],
    ['Leona', 1, 4, 21, 9500, 26000, 78, 68],
  ];
  const minutesFactor = minutes / 30;
  match.players.forEach((p, i) => {
    const lane = i % 5;
    const [champion, kills, deaths, assists, damage, taken, vision, cc] = profiles[lane]!;
    p.champion = champion;
    p.stats = {
      kills: Math.max(0, Math.round(kills * minutesFactor)),
      deaths: Math.round(deaths * minutesFactor), assists: Math.round(assists * minutesFactor),
      damageToChampions: damage * minutesFactor, damageTaken: taken * minutesFactor,
      damageSelfMitigated: taken * .9 * minutesFactor,
      turretDamage: (lane === 4 ? 800 : 4200) * minutesFactor, turretKills: lane === 4 ? 0 : 2,
      goldEarned: (lane === 4 ? 9000 : 13600) * minutesFactor,
      visionScore: vision * minutesFactor, crowdControlSeconds: cc * minutesFactor,
      allyHealing: 0, allyShielding: 0, killParticipation: null,
      epicMonsterParticipation: 4, damageDealtToObjectives: (lane === 1 ? 22000 : 7800) * minutesFactor,
      wardsPlaced: lane === 4 ? 28 : 8, wardsKilled: lane === 4 ? 10 : 5, controlWardsBought: 6,
      minionsKilled: lane === 4 ? 27 : 202, neutralMinionsKilled: lane === 1 ? 136 : 6,
      champLevel: lane === 4 ? 13 : 16, timeDeadSeconds: deaths * 32, challenges: null,
    };
  });
  const stage = minutes < 14 ? match.durationMs / 2 : 840_000;
  const phases = [0, stage].map((timestampMs) => ({
    timestampMs, participants: match.players.map((p) => ({
      participantId: p.participantId, position: { x: 6000, y: 6000 }, alive: true,
      totalGold: timestampMs ? (p.role === 'UTILITY' ? 250 : 400) * stage / 60_000 : 500,
      experience: timestampMs ? 530 * stage / 60_000 : 0,
    })),
  }));
  match.timeline = { frames: phases, events: [] };
  rebuildFightTimeline(match);
  return match;
}

function rebuildFightTimeline(match: MatchSnapshot) {
  const events = match.players.flatMap((p) => {
    const teammates = match.players.filter((ally) => ally.teamId === p.teamId && ally !== p);
    return Array.from({ length: p.stats.kills }, (_, i) => ({
      type: 'championKill' as const, timestampMs: 100_000 + i * 72_000 + p.participantId * 400,
      victimId: p.teamId === 100 ? 6 : 1, killerId: p.participantId, position: null,
      assistingParticipantIds: teammates.slice(i % 3, i % 3 + 2).map((ally) => ally.participantId),
    }));
  });
  match.timeline!.events = events.sort((a, b) => a.timestampMs - b.timestampMs);
}

function rateRole(match: MatchSnapshot, role: typeof ROLES[number]) {
  return scoreMatch(match).scores.find((s) => s.role === role)!;
}

function setStats(match: MatchSnapshot, role: typeof ROLES[number], stats: Partial<PlayerStats>, team: TeamId = 100) {
  const target = match.players.find((p) => p.teamId === team && p.role === role)!;
  Object.assign(target.stats, stats);
  return target;
}

function bill(match: MatchSnapshot) {
  return evaluateMatch({
    matchId: match.matchId, won: match.ourTeamId === match.winningTeamId,
    scored: scoreMatch(match), consecutiveLossesBefore: 0, config: AppConfigSchema.parse({}),
  });
}

function bottomLaneGame() {
  const match = completeMatch(true, 25);
  const late = match.timeline!.frames[1]!;
  late.participants.forEach((p, i) => {
    p.minionsKilled = 90;
    if (i % 5 === 3) Object.assign(p, { totalGold: 4900, experience: 4700 });
  });
  const early = structuredClone(late);
  early.timestampMs = 600_000;
  for (const p of early.participants) Object.assign(p, { minionsKilled: 60, totalGold: 3400, experience: 3100 });
  match.timeline!.frames.splice(1, 0, early);
  const ad = setStats(match, 'BOTTOM', { kills: 9, deaths: 4, assists: 6, damageToChampions: 18100,
    goldEarned: 12600, crowdControlSeconds: 25, turretDamage: 4400 });
  ad.champion = 'Jhin';
  setStats(match, 'BOTTOM', { kills: 2, deaths: 6, assists: 4, damageToChampions: 10700,
    goldEarned: 8800 }, 200).champion = 'Viktor';
  rebuildFightTimeline(match);
  function takeLead() {
    Object.assign(early.participants[3]!, { totalGold: 3900, experience: 3500, minionsKilled: 74 });
    Object.assign(late.participants[3]!, { totalGold: 6400, experience: 5660, minionsKilled: 112 });
  }
  return { match, ad, early, late, takeLead };
}

test('下路基准随时长连续变化，功能射手按位置匹配，个人专长和校准只用一次', () => {
  for (const [time, expected] of [[10, 1.35], [20, 1.35], [25, 1.575], [30, 1.8], [60, 1.8]] as const) {
    assert.ok(Math.abs(damageReference('BOTTOM', 'marksman_carry', time) - expected) < 1e-9);
    assert.ok(Math.abs(damageReference('BOTTOM', 'utility_marksman', time) - expected * .95) < 1e-9);
    assert.equal(damageReference('UTILITY', 'mage_carry', time), 1.35);
    assert.equal(damageReference('MIDDLE', 'control_mage', time), 1.6);
  }
  const { match, ad } = bottomLaneGame();
  const first = rateRole(match, 'BOTTOM');
  assert.equal(first.archetype, '功能射手');
  assert.equal(first.dimensions!.find(d => d.key === 'laneXp')!.referenceValue, 5040);
  assert.equal(rateRole(match, 'TOP').dimensions!.find(d => d.key === 'laneXp')!.referenceValue, 6510);
  for (const name of ['Champion#202', 'Ashe', 'Senna']) {
    ad.champion = name;
    const rated = scoreMatch(match, { roleCalibration: { BOTTOM: { baselines: { damageEfficiency: .9 } } } });
    const p = rated.scores[3]!;
    assert.equal(p.archetype, first.archetype);
    const item = explainScore(p)!.items.find(i => i.key === 'damageEfficiency')!;
    assert.equal(item.dimensions.length, 2);
    assert.ok(item.dimensions.every(d => Math.abs(d.referenceValue! - 1.575 * .95 * .9) < 1e-9));
    assert.ok(p.dimensions!.some(d => d.key === 'cc-specialty'));
  }
  ad.champion = 'Jinx';
  assert.equal(rateRole(match, 'BOTTOM').archetype, '持续输出');
  setStats(match, 'UTILITY', {}).champion = 'Ashe';
  assert.equal(rateRole(match, 'UTILITY').archetype, '输出辅助');
});

test('无任务时对线发育仍按 10 和 14 分钟差距计分，同一差距不会在经济、经验中重复奖励', () => {
  const { match, early, late, ad, takeLead } = bottomLaneGame();
  const original = rateRole(match, 'BOTTOM');
  const reading = () => rateRole(match, 'BOTTOM').dimensions!.find(d => d.key === 'laneLead')!;
  assert.equal(reading().contribution, 0);
  for (const [key, scale, fraction] of [['totalGold', 1400, .5], ['experience', 1100, .3], ['minionsKilled', 25, .2]] as const) {
    const their = late.participants[8]!;
    const saved = their[key]!;
    their[key] = saved - scale;
    const value = reading().contribution;
    assert.ok(Math.abs(value - .72 * .13 * .65 * fraction * Math.tanh(1)) < 1e-10);
    their[key] = saved + scale;
    assert.equal(reading().contribution, -value);
    their[key] = saved;
    early.participants[8]![key]! -= 10;
    assert.ok(reading().contribution > 0);
    early.participants[8]![key]! += 10;
  }
  takeLead();
  const rated = scoreMatch(match);
  assert.equal(rated.billingEligibility?.eligible, true);
  const p = rated.scores[3]!;
  assert.ok(p.normalizedScore > original.normalizedScore && p.normalizedScore >= 85);
  assert.equal(p.roleQuest, undefined);
  assert.ok(!p.dimensions!.some(d => d.key === 'roleQuest'));
  for (const player of rated.scores) {
    assert.ok(Math.abs(player.dimensions!.reduce((n, d) => n + d.weight, 0) - 1) < 1e-9);
    const lead = player.dimensions!.find(d => d.key === 'laneLead');
    assert.equal(Boolean(lead), ['TOP', 'MIDDLE', 'BOTTOM'].includes(player.role));
    if (lead) assert.ok(player.dimensions!.filter(d => ['laneGold', 'laneXp'].includes(d.key))
      .every(d => d.laneAdvantage === null));
  }
  const e = explainScore(p)!;
  const lead = e.items.find(i => i.key === 'laneLead')!;
  assert.equal(lead.laneTenths, lead.tenths);
  assert.ok(lead.tenths > 0);
  assert.match(buildPlayContext(match, p, '核实').events.join(' '), /对线发育差已计入/);
  ad.roleQuest = { role: 'BOTTOM', source: 'panel', timestampMs: 600000 };
  assert.deepEqual(rateRole(match, 'BOTTOM'), p);
  match.players[8]!.roleQuest = { role: 'BOTTOM', source: 'timeline', timestampMs: 810000 };
  const paired = rateRole(match, 'BOTTOM');
  assert.equal(paired.dimensions!.filter(d => d.key === 'roleQuest').length, 1);
  assert.equal(reading().contribution, lead.dimensions[0]!.contribution);
  assert.equal(paired.absoluteScore, p.absoluteScore);
  assert.ok(paired.normalizedScore >= p.normalizedScore);
});

test('同帧对线只用唯一有效数据，缺项可能跨 80 或 115 时阻断结算', () => {
  const { match, ad, early, late } = bottomLaneGame();
  const opponent = late.participants[8]!;
  setStats(match, 'TOP', { deaths: 8, damageToChampions: 7000, assists: 3 });
  for (const [deaths, damage, boundary] of [[4, 30000, 115], [9, 17000, 80]] as const) {
    ad.stats.deaths = deaths;
    ad.stats.damageToChampions = damage;
    opponent.totalGold = 3000;
    const high = scoreMatch(match);
    opponent.totalGold = 7300;
    const low = scoreMatch(match);
    assert.ok(high.billingEligibility?.eligible && low.billingEligibility?.eligible);
    assert.ok(high.scores[3]!.normalizedScore > boundary && low.scores[3]!.normalizedScore < boundary);
    opponent.totalGold = null;
    const missing = bill(match);
    assert.match(missing.scored.billingEligibility!.reasons.join(' '), /缺项上下界/);
    assert.equal(missing.lockedCard?.totalPoolYuan, 0);
  }
  late.participants.push({ ...opponent, totalGold: 1 });
  assert.ok(!rateRole(match, 'BOTTOM').laneEvidence?.frames.some(f => f.timestampMs === 840000));
  early.timestampMs = 585000;
  match.timeline!.frames.push({ ...early, timestampMs: 615000 });
  assert.deepEqual(laneWindows(match).map(w => w.target), [840000]);
  late.timestampMs = 855001;
  assert.deepEqual(laneWindows(match), []);
  assert.ok(!rateRole(match, 'BOTTOM').dimensions?.some(d => d.key === 'laneLead'));
});

test('胜局达标者不会因队友强势跌出安全区，自动分合计 500，AI 复核独立生效', () => {
  const { match, ad, takeLead } = bottomLaneGame();
  takeLead();
  for (const role of ['TOP', 'JUNGLE', 'MIDDLE', 'UTILITY'] as const) {
    setStats(match, role, { deaths: 0, assists: 18, visionScore: 80, crowdControlSeconds: 80,
      turretDamage: 8000, damageToChampions: 24500 });
  }
  rebuildFightTimeline(match);
  const auto = scoreMatch(match);
  assert.equal(auto.scores[3]!.normalizedScore, 85);
  assert.equal(auto.scores.reduce((sum, p) => sum + Math.round(p.normalizedScore * 10), 0), 5000);
  assert.ok(auto.scores.every(p => p.projection?.winFloor && p.normalizedScore >= 85 && p.normalizedScore <= 115));
  assert.equal(bill(match).kind, 'peaceful');
  const reviewed = scoreMatch(match, { reviews: new Map([[ad.playerId, { delta: -7, reason: '独立复核' }]]) });
  assert.equal(reviewed.scores[3]!.normalizedScore, 78);
  assert.deepEqual(reviewed.scores.filter(p => p.role !== 'BOTTOM'), auto.scores.filter(p => p.role !== 'BOTTOM'));
  match.winningTeamId = 200;
  assert.ok(scoreMatch(match).scores.every(p => !p.projection?.winFloor));
});

test('频繁阵亡按时长递进，短局按 20 分钟折算，三类前排有额外余量', () => {
  const stats = completeMatch().players[0]!.stats;
  const at = (deaths: number, minutes: number, type?: Parameters<typeof deathRisk>[2]) =>
    deathRisk({ ...stats, deaths }, minutes * 60_000, type);
  assert.equal(at(9, 30), undefined);
  assert.equal(at(6, 8), undefined);
  assert.equal(at(7, 8)?.shortGame, true);
  assert.equal(at(7, 8)?.limited, false);
  assert.equal(at(8, 12)?.limited, true);
  assert.equal(at(12, 30)?.limited, true);
  assert.equal(at(12, 40), undefined);
  for (const type of ['engage_tank', 'tank_frontline', 'utility_tank_jungle'] as const) {
    assert.equal(at(7, 20, type), undefined);
    assert.equal(at(8, 20, type)?.limited, false);
    assert.equal(at(9, 20, type)?.limited, true);
  }
  const costs = [10, 11, 12, 13, 14, 15, 16, 17].map(d => deathCost(at(d, 30)!));
  for (let i = 2; i < costs.length; i++) {
    assert.ok(costs[i]! - costs[i - 1]! > costs[i - 1]! - costs[i - 2]!);
  }
  assert.equal(deathCost(at(50, 20)!), .35);
  assert.equal(at(16, 0), undefined);
  assert.equal(at(Number.NaN, 30), undefined);
});

function damageSupportPanel() {
  const match: MatchSnapshot = createSyntheticPanelSnapshot();
  const support = setStats(match, 'UTILITY', { kills: 2, deaths: 16, assists: 11, visionScore: 76,
    damageToChampions: 18500, wardsKilled: 9, controlWardsBought: 6, crowdControlSeconds: 58, goldEarned: 9000 });
  support.champion = 'Lux';
  match.players[9]!.champion = 'Seraphine';
  setStats(match, 'BOTTOM', { kills: 12, deaths: 8, assists: 5, damageToChampions: 36000, goldEarned: 18000 });
  return { match, support };
}

test('输出辅助两项伤害合计 9.8%，高死亡会压低自动分，阵亡明细加回总分', () => {
  const { match, support } = damageSupportPanel();
  const panel = { allowStructuralPanelFallback: true };
  const result = scoreMatch(match, panel);
  const p = result.scores[4]!;
  const e = explainScore(p)!;
  const damage = e.items.filter(i => ['damageShare', 'damageEfficiency'].includes(i.key));
  assert.ok(Math.abs(damage.reduce((sum, d) => sum + d.weight, 0) - .098) < 1e-10);
  assert.ok(Math.abs(e.items.reduce((sum, d) => sum + d.weight, 0) - 1) < 1e-10);
  assert.equal(p.deathRisk?.limited, true);
  assert.ok(e.items.some(i => i.key === 'excessDeaths' && i.tenths < 0 && !i.paired));
  assert.ok(p.normalizedScore < result.scores[3]!.normalizedScore);
  assert.match(scoreHighlights(p).join(' '), /频繁阵亡 -.*自动分上限 115/);
  for (const hero of ['Lux', 'Zyra', 'Brand']) {
    support.champion = hero;
    let previous = Infinity;
    for (let deaths = 8; deaths <= 20; deaths++) {
      support.stats.deaths = deaths;
      const { scores } = scoreMatch(match, panel);
      const row = scores[4]!;
      assert.ok(row.normalizedScore <= previous);
      previous = row.normalizedScore;
      assert.equal(scores.reduce((s, x) => s + Math.round(x.normalizedScore * 10), 0), 5000);
      const detail = explainScore(row)!;
      assert.equal(1000 + detail.positive + detail.negative + detail.team + detail.calibration, Math.round(row.normalizedScore * 10));
      assert.equal(row.deathRisk?.limited ?? false, deaths >= 12);
    }
  }
});

test('阵亡频率在临界点按实际时长计算，明细显示临界点的正确一侧', () => {
  const { match, support } = damageSupportPanel();
  for (const [deaths, seconds, label] of [[9, 1799, '略高于 3'], [12, 1801, '略低于 4']] as const) {
    support.stats.deaths = deaths;
    match.durationMs = seconds * 1000;
    const player = scoreMatch(match, { allowStructuralPanelFallback: true }).scores[4]!;
    assert.equal(player.deathRisk?.limited, false);
    assert.ok(deathRiskNote(player).includes(label));
    assert.ok(metricReading(explainScore(player)!.items.find(i => i.key === 'excessDeaths')!).includes(label));
    assert.doesNotMatch(scoreHighlights(player).join(' '), /上限/);
  }
});

test('控制缺项可能跨过 80 分时不计费，阵亡扣分在两端都生效', () => {
  const { match, support } = damageSupportPanel();
  const trial = (crowdControlSeconds: number | null) => {
    support.stats.crowdControlSeconds = crowdControlSeconds;
    return scoreMatch(match, { allowStructuralPanelFallback: true });
  };
  support.stats.deaths = 14;
  assert.ok(trial(0).scores[4]!.normalizedScore < 80);
  assert.ok(trial(120).scores[4]!.normalizedScore >= 80);
  const uncertain = trial(null);
  assert.equal(uncertain.billingEligibility?.eligible, false);
  assert.match(uncertain.billingEligibility!.reasons.join(' '), /缺项上下界/);
  support.stats.deaths = 15;
  assert.ok(trial(120).scores[4]!.normalizedScore < 80);
  assert.equal(trial(null).billingEligibility?.eligible, true);
});

test('自动分 115 不收款，房主确认有效牺牲才可过线，撤销和超限建议不影响原分', () => {
  const { match, support } = damageSupportPanel();
  Object.assign(support.stats, { kills: 10, deaths: 12, assists: 22, visionScore: 130, damageToChampions: 46500,
    wardsKilled: 16, controlWardsBought: 9, crowdControlSeconds: 90, goldEarned: 11500 });
  for (const p of match.players.slice(0, 4)) Object.assign(p.stats, {
    kills: 6, assists: 2, deaths: 9, damageToChampions: 13600, visionScore: 19,
    crowdControlSeconds: 9, goldEarned: 10400, turretDamage: 1400,
  });
  setStats(match, 'TOP', { kills: 0, assists: 1, damageToChampions: 3000, turretDamage: 0,
    goldEarned: 7700, damageTaken: 5000, damageSelfMitigated: 1900, crowdControlSeconds: 2 });
  const original = structuredClone(match);
  const trial = (delta?: number) => {
    const scored = scoreMatch(match, {
      allowStructuralPanelFallback: true,
      reviews: delta == null ? undefined : new Map([[support.playerId, { delta, reason: '挡住关键技能保住打野' }]]),
    });
    return evaluateMatch({ matchId: match.matchId, won: true, scored, config: AppConfigSchema.parse({}),
      consecutiveLossesBefore: 0, nowMs: 0 });
  };
  const automatic = trial();
  assert.equal(automatic.scored.scores[4]!.normalizedScore, 115);
  assert.equal(automatic.lockedCard!.totalPoolYuan, 0);
  const reviewed = trial(3);
  assert.equal(reviewed.scored.scores[4]!.normalizedScore, 118);
  assert.deepEqual(reviewed.scored.scores.slice(0, 4), automatic.scored.scores.slice(0, 4));
  assert.deepEqual(reviewed.lockedCard!.payments[0]!.eligibleRecipients.map(p => p.playerId), [support.playerId]);
  assert.equal(trial(15).scored.scores[4]!.normalizedScore, 130);
  assert.deepEqual(trial(16).scored, automatic.scored);
  assert.deepEqual(trial().scored, automatic.scored);
  assert.deepEqual(match, original);
  support.stats.crowdControlSeconds = null;
  assert.equal(trial().scored.billingEligibility?.eligible, true);
  assert.equal(trial().lockedCard!.totalPoolYuan, 0);
  assert.equal(trial(3).lockedCard!.totalPoolYuan, 5);
});

test('频繁阵亡的限制与证据上下界共用，缺死亡不当零，不影响高光免死', () => {
  const { match, support } = damageSupportPanel();
  const score = () => scoreMatch(match, { allowStructuralPanelFallback: true, highlightImmunity: true });
  const initial = score();
  assert.ok(initial.billingEligibility?.eligible);
  assert.ok(initial.scores[4]!.normalizedScore < 70);
  support.stats.missingKda = ['deaths'];
  assert.equal(score().scores[4]!.deathRisk, undefined);
  assert.equal(score().billingEligibility?.eligible, false);
  assert.equal(scoreMatch(match).billingEligibility?.eligible, false);
  delete support.stats.missingKda;
  support.stats.pentakills = 1;
  const immune = score();
  assert.equal(immune.scores[4]!.hasImmunity, true);
  assert.equal(immune.scores[4]!.normalizedScore, initial.scores[4]!.normalizedScore);
  const draft = evaluateMatch({ matchId: match.matchId, won: true, scored: immune, config: AppConfigSchema.parse({}),
    consecutiveLossesBefore: 0, nowMs: 0 });
  assert.ok(!draft.lockedCard!.payments.some(p => p.payer.playerId === support.playerId));
});

test('V2 职业模板是赛前静态分工，硬辅/软辅/输出辅跨模板专长采用绝对值', () => {
  const match = completeMatch();
  const opponent = setStats(match, 'UTILITY', { allyHealing: 4400, allyShielding: 5200, crowdControlSeconds: 20 }, 200);
  opponent.champion = 'Lu Lu';
  const hard = rateRole(match, 'UTILITY');
  assert.equal(hard.archetype, '开团硬辅');
  assert.ok(hard.dimensions!.filter((d) => d.key.endsWith('-specialty'))
    .every((d) => d.laneAdvantage === null));
  assert.ok(hard.absoluteScore! >= 58);
  match.ourTeamId = 200;
  const soft = rateRole(match, 'UTILITY');
  assert.equal(soft.archetype, '保护软辅');
  assert.ok(soft.dimensions!.some((d) => d.key === 'allyProtection-specialty' && d.contribution > 0 && d.laneAdvantage === null));
  match.ourTeamId = 100;
  setStats(match, 'UTILITY', { damageToChampions: 24000 }).champion = 'Vel’Koz';
  const mage = rateRole(match, 'UTILITY');
  assert.equal(mage.archetype, '输出辅助');
  assert.ok(mage.dimensions!.some((d) => d.key === 'damageEfficiency-specialty' && d.contribution > 0));
  for (const player of [hard, soft, mage]) {
    const specialty = player.dimensions!.filter((d) => d.key.endsWith('-specialty')).reduce((s, d) => s + d.weight, 0);
    assert.ok(specialty >= .25 && specialty <= .30);
  }
  setStats(match, 'UTILITY', {}).champion = '未收录英雄';
  const common = rateRole(match, 'UTILITY');
  assert.equal(common.archetype, undefined);
  assert.ok(common.dimensions!.every((d) => !d.key.endsWith('-specialty')));
});

test('V2 坦克对分推、野核对工具野、0/0/2 保 KDA 和 0/10 刷承伤', () => {
  const match = completeMatch();
  setStats(match, 'TOP', { turretDamage: 14000 }, 200).champion = 'Fiora';
  setStats(match, 'JUNGLE', { damageToChampions: 32000 }).champion = 'Graves';
  const tank = rateRole(match, 'TOP');
  assert.equal(tank.archetype, '坦克前排');
  assert.ok(tank.dimensions!.some((d) => d.key === 'durability-specialty' && d.laneAdvantage === null));
  const carry = rateRole(match, 'JUNGLE');
  assert.equal(carry.archetype, '野核');
  assert.ok(carry.dimensions!.some((d) => d.key === 'damageEfficiency-specialty' && d.laneAdvantage === null));
  setStats(match, 'TOP', { kills: 0, deaths: 10, assists: 1, damageTaken: 50000,
    damageSelfMitigated: 40000, turretDamage: 200, damageToChampions: 4000 });
  const feeder = rateRole(match, 'TOP');
  assert.ok(feeder.absoluteScore! < tank.absoluteScore!);
  assert.ok(feeder.dimensions!.find((d) => d.key === 'durability-specialty')!.contribution < 0);
  setStats(match, 'UTILITY', { kills: 0, deaths: 0, assists: 2, visionScore: 12, wardsKilled: 0,
    controlWardsBought: 0, crowdControlSeconds: 6, damageToChampions: 1600 });
  const idle = rateRole(match, 'UTILITY');
  assert.ok(idle.dimensions!.find((d) => d.key === 'survival')!.absolute! < .15);
  assert.ok(idle.absoluteScore! < 40);
});

test('V2 完整顺风五人全优 0 元，单人真划水出账而 1/4/21 好辅助受保护', () => {
  const match = completeMatch();
  const allGood = bill(match);
  assert.equal(allGood.scored.billingEligibility?.eligible, true);
  assert.equal(allGood.kind, 'peaceful');
  assert.ok(allGood.scored.scores.every((p) => p.normalizedScore >= 85 && p.normalizedScore <= 115));
  assert.ok(allGood.scored.scores.every((p) => p.absoluteScore! >= 58));

  setStats(match, 'TOP', { kills: 0, deaths: 10, assists: 1, damageToChampions: 1500,
    damageTaken: 15000, damageSelfMitigated: 2000, turretDamage: 0, goldEarned: 7000,
    crowdControlSeconds: 2 });
  setStats(match, 'BOTTOM', { kills: 15, assists: 11, deaths: 1, damageToChampions: 62000,
    goldEarned: 16000, turretDamage: 18000 });
  rebuildFightTimeline(match);
  const oneWeak = bill(match);
  assert.equal(oneWeak.scored.billingEligibility?.eligible, true, JSON.stringify([oneWeak.scored.billingEligibility, oneWeak.scored.scores.map((p) => [p.role, p.normalizedScore, p.evidenceCoverage, p.dimensions?.filter((d) => d.absolute === null).map((d) => d.key)])]));
  assert.equal(oneWeak.kind, 'carry');
  const settlement = resolveArbitration(oneWeak, { kind: 'useDefault' });
  assert.deepEqual(settlement.payments.map((p) => p.payer.playerId), [match.players[0]!.playerId]);
  assert.ok(oneWeak.scored.scores.find((p) => p.role === 'UTILITY')!.normalizedScore >= 85);
});

test('V2 败局全员小劣免单，0/12 的最低分进入公审', () => {
  const match = completeMatch(false);
  for (const p of match.players.filter((p) => p.teamId === 100)) {
    p.stats.damageToChampions! *= .88;
    p.stats.goldEarned! *= .91;
    p.stats.deaths += 1;
  }
  const smallLoss = bill(match);
  assert.equal(smallLoss.kind, 'effort');
  assert.ok(smallLoss.scored.scores.every((p) => p.normalizedScore >= 85 && p.normalizedScore <= 115));
  const culprit = setStats(match, 'MIDDLE', { kills: 0, deaths: 12, assists: 0, goldEarned: 7100, damageToChampions: 2500 });
  setStats(match, 'UTILITY', { assists: 15 });
  rebuildFightTimeline(match);
  const badLoss = bill(match);
  assert.equal(badLoss.scored.billingEligibility?.eligible, true, JSON.stringify([badLoss.scored.billingEligibility, badLoss.scored.scores.map((p) => [p.role, p.normalizedScore, p.evidenceCoverage, p.dimensions?.filter((d) => d.absolute === null).map((d) => d.key)])]));
  assert.ok(badLoss.scored.scores.find((p) => p.playerId === culprit.playerId)!.normalizedScore < 70);
  assert.equal(badLoss.request?.kind, 'unanimousVote');
  assert.equal(badLoss.subject?.playerId, culprit.playerId);
});

test('V2 低人头机会收缩、短局取中点、焦灼长局满证据仍可结算', () => {
  const low = completeMatch(true, 12);
  for (const p of low.players) Object.assign(p.stats, { kills: 0, assists: 0, deaths: 0 });
  low.timeline!.events = [{ type: 'gameEnd', timestampMs: low.durationMs, winningTeamId: 100 }];
  const short = scoreMatch(low);
  assert.equal(short.billingEligibility?.eligible, true);
  assert.ok(short.scores.every((p) => p.dimensions!.find((d) => d.key === 'participation')?.absolute === 0));
  assert.ok(short.scores[0]!.dimensions!.find((d) => d.key === 'laneGold')?.ourValue !== null);
  assert.ok(short.scores.every((p) => p.isolatedDeathAtMs === null));

  const long = completeMatch(false, 52);
  const result = bill(long);
  assert.equal(result.scored.billingEligibility?.eligible, true);
  assert.equal(Math.round(result.scored.scores.reduce((sum, p) => sum + p.normalizedScore * 10, 0)), 5000);
});

test('V2 只有时间轴缺失且不影响结算时放行，删除可比敌方字段也不补权', () => {
  const match = completeMatch();
  match.timeline = null;
  setStats(match, 'MIDDLE', { kills: 7, assists: 12, deaths: 2, damageToChampions: 35000 });
  let scored = scoreMatch(match);
  assert.equal(scored.billingEligibility?.eligible, true);
  const ourSupport = scored.scores.find((p) => p.role === 'UTILITY')!;
  const kept = ourSupport.dimensions!.find((d) => d.key === 'vision')!;
  setStats(match, 'UTILITY', { visionScore: null, crowdControlSeconds: null,
    wardsKilled: null, controlWardsBought: null }, 200);
  scored = scoreMatch(match);
  const missing = scored.scores.find((p) => p.role === 'UTILITY')!.dimensions!.find((d) => d.key === 'vision')!;
  assert.equal(missing.weight, kept.weight);
  assert.equal(missing.absolute, kept.absolute);
  assert.equal(missing.laneAdvantage, null);
  assert.equal(scored.billingEligibility?.eligible, true);
  assert.equal(bill(match).lockedCard?.totalPoolYuan, 0);
  assert.equal(bill(match).lockedCard?.evidenceNotice, undefined);
});

test('V2 跨线敏感性会拦账，即使十人均达到 65% 数据覆盖', () => {
  const match = completeMatch();
  setStats(match, 'TOP', { damageToChampions: 12000, turretDamage: 1500, deaths: 6 });
  setStats(match, 'BOTTOM', { damageToChampions: 56000, goldEarned: 15500 });
  match.timeline = null;
  setStats(match, 'TOP', { turretDamage: null });
  const scored = scoreMatch(match);
  assert.ok(scored.scores.every((p) => p.evidenceCoverage! >= .65));
  assert.ok(scored.billingEligibility?.reasons.some((reason) => reason.includes('上下界')),
    JSON.stringify(scored.billingEligibility));
});

test('V2 双 BOTTOM 按补刀与视野解歧，无依据则保留分路冲突；打乱与阵营编号对调等价', () => {
  const match = completeMatch();
  const support = match.players[4]!;
  support.role = 'BOTTOM';
  const resolved = scoreMatch(match);
  assert.equal(resolved.billingEligibility?.roleConflict, false);
  assert.equal(resolved.scores.find((p) => p.playerId === support.playerId)?.role, 'UTILITY');
  const rotated = structuredClone(match);
  rotated.players = [rotated.players[9]!, ...rotated.players.slice(0, 9).reverse()];
  rotated.timeline?.frames.reverse();
  rotated.timeline?.events.reverse();
  rotated.timeline?.frames.forEach((f) => f.participants.reverse());
  rotated.ourTeamId = 200;
  rotated.winningTeamId = 200;
  for (const p of rotated.players) p.teamId = p.teamId === 100 ? 200 : 100;
  assert.deepEqual(scoreMatch(rotated), resolved);
  support.stats.minionsKilled = null;
  const unresolved = scoreMatch(match);
  assert.equal(unresolved.billingEligibility?.eligible, false);
  assert.equal(unresolved.billingEligibility?.roleConflict, true);
  assert.equal(unresolved.scores.find((p) => p.playerId === support.playerId)?.roleKnown, false);
  assert.equal(bill(match).lockedCard?.totalPoolYuan, 0);
});

test('V2 时间轴仅凭明确基地被毁或丢大龙且四个队友坐标可靠才标脱节', () => {
  const draft = cloneSample();
  const verdict = () => scoreMatch(draft).scores.find((p) => p.role === 'MIDDLE')?.isolatedDeathAtMs;
  assert.equal(verdict(), null, 'gameEnd 与水晶不构成基地被毁');
  draft.timeline!.events.find((event) => event.type === 'buildingKill')!.building = 'nexus';
  assert.equal(verdict(), 2_032_000);
  const backup = structuredClone(draft.timeline!);
  for (const f of draft.timeline!.frames.slice(-2)) {
    for (const pid of [1, 2, 4]) f.participants.find((p) => p.participantId === pid)!.position = null;
  }
  assert.equal(verdict(), null);
  assert.ok(scoreMatch(draft).highlights.some((h) => h.description.includes('脱节证据不足')));
  draft.timeline = backup;
  draft.timeline.frames.at(-2)!.timestampMs -= 40_000;
  assert.equal(verdict(), null);
});

test('V2 抢龙免死需双方完整金钱帧，缺一人或时间帧超限均不授予', () => {
  const match = cloneSample();
  assert.equal(rateRole(match, 'JUNGLE').hasImmunity, true);
  const frame = match.timeline!.frames[1]!;
  frame.participants = frame.participants.filter((p) => p.participantId !== 7);
  assert.equal(rateRole(match, 'JUNGLE').hasImmunity, false);
  const stale = cloneSample();
  stale.timeline!.frames[2]!.timestampMs += 20_000;
  assert.equal(rateRole(stale, 'JUNGLE').hasImmunity, false);
});

test('原 V1 反例可复现：删除敌辅四字段让中单从 85.2 跌到 78.2 付 5 元，V2 自动免单', () => {
  const original = cloneSample();
  original.timeline = null;
  original.winningTeamId = 100;
  setStats(original, 'BOTTOM', { damageToChampions: 55000, goldEarned: 16000, turretDamage: 10500, deaths: 2 });
  const mid = setStats(original, 'MIDDLE', { damageToChampions: 15000, goldEarned: 8000 });
  setStats(original, 'UTILITY', { visionScore: 110, crowdControlSeconds: 85, allyHealing: 2500, allyShielding: 7000 }, 200);
  const deleted = structuredClone(original);
  setStats(deleted, 'UTILITY', { visionScore: null, crowdControlSeconds: null, allyHealing: null, allyShielding: null }, 200);
  const oldBill = (match: MatchSnapshot) => resolveArbitration(evaluateMatch({
    matchId: match.matchId, won: true, scored: scoreMatch(match, { version: 'v1' }),
    config: AppConfigSchema.parse({}), consecutiveLossesBefore: 0,
  }), { kind: 'useDefault' });
  assert.ok(!oldBill(original).payments.some((p) => p.payer.playerId === mid.playerId));
  assert.equal(oldBill(deleted).payments.find((p) => p.payer.playerId === mid.playerId)?.amountYuan, 5);
  const safe = bill(deleted);
  assert.equal(safe.scored.billingEligibility?.eligible, false);
  assert.equal(safe.lockedCard?.totalPoolYuan, 0);
  assert.equal(safe.lockedCard?.payments.length, 0);
});

test('分路校准真实作用于 V2 分数和基准，并保持队内总分 500', () => {
  const match = completeMatch();
  const base = scoreMatch(match);
  const tuned = scoreMatch(match, { roleCalibration: { TOP: { offset: -.08, scale: .92, baselines: { kda: 1.1 } } } });
  assert.notDeepEqual(tuned.scores, base.scores);
  assert.ok(tuned.scores[0]!.absoluteScore! < base.scores[0]!.absoluteScore!);
  assert.equal(Math.round(tuned.scores.reduce((sum, p) => sum + p.normalizedScore, 0) * 10), 5000);
});

test('国服只给数字英雄 ID 也能匹配静态子职业，兼容 Data Dragon 内部别名', () => {
  const match = completeMatch();
  setStats(match, 'TOP', {}).champion = 'Champion#36';
  setStats(match, 'JUNGLE', {}).champion = 'MonkeyKing';
  setStats(match, 'UTILITY', { allyShielding: 3400 }).champion = 'Champion#888';
  assert.equal(rateRole(match, 'TOP').champion, 'Dr. Mundo');
  assert.equal(rateRole(match, 'TOP').archetype, '坦克前排');
  assert.equal(rateRole(match, 'JUNGLE').archetype, '节奏工具野');
  assert.equal(rateRole(match, 'UTILITY').archetype, '保护软辅');
});

test('可靠 alive 帧确认队友提前复活时，不用复活估算误判孤身脱节', () => {
  const match = cloneSample();
  match.timeline = {
    frames: [1_540_000, 1_560_000].map((timestampMs) => ({
      timestampMs, participants: match.players.map((p) => ({
        participantId: p.participantId,
        position: p.participantId === 1 ? { x: 5000, y: 5000 } : { x: 9500, y: 9500 },
        totalGold: null, experience: null, alive: true,
      })),
    })),
    events: [
      { type: 'championKill', timestampMs: 1_501_000, victimId: 1, killerId: 6,
        assistingParticipantIds: [], position: { x: 5000, y: 5000 } },
      { type: 'championKill', timestampMs: 1_545_000, victimId: 2, killerId: 6,
        assistingParticipantIds: [], position: { x: 5000, y: 5000 } },
      { type: 'epicMonsterKill', timestampMs: 1_600_000, monster: 'baron', teamId: 200,
        killerId: 7, assistingParticipantIds: [], stolen: false },
    ],
  };
  assert.equal(rateRole(match, 'JUNGLE').isolatedDeathAtMs, null);
  for (const frame of match.timeline.frames) frame.participants[0]!.alive = null;
  assert.equal(rateRole(match, 'JUNGLE').isolatedDeathAtMs, null);
  assert.ok(scoreMatch(match).highlights.some((h) => h.description.includes('脱节证据不足')));
});

test('P0-1 达标辅助受保护，未达标时缺排眼可能跨 80 分就拦账，高光免死仍有效', () => {
  const match = completeMatch();
  setStats(match, 'TOP', { assists: 16, damageToChampions: 48000, deaths: 1 });
  setStats(match, 'BOTTOM', { kills: 15, assists: 10, deaths: 1, damageToChampions: 65000, turretDamage: 13000 });
  const support = setStats(match, 'UTILITY', { kills: 1, deaths: 4, assists: 12, visionScore: 83,
    wardsKilled: 12, controlWardsBought: 0, crowdControlSeconds: 45, damageTaken: 18500,
    damageSelfMitigated: 900, damageToChampions: 1000,
  });
  rebuildFightTimeline(match);
  assert.equal(rateRole(match, 'UTILITY').normalizedScore, 85.9);
  assert.equal(bill(match).kind, 'peaceful');
  // The original 1/4/12 support now meets the personal baseline. Exercise
  // the sensitive payment boundary with a weaker support and a clear carry.
  setStats(match, 'TOP', { deaths: 3 });
  support.stats.deaths = 6;
  assert.equal(rateRole(match, 'UTILITY').normalizedScore, 80.7);
  const full = resolveArbitration(bill(match), { kind: 'useDefault' });
  assert.equal(full.payments.find((p) => p.payer.playerId === support.playerId)?.amountYuan, 2);
  support.stats.wardsKilled = null;
  assert.equal(rateRole(match, 'UTILITY').normalizedScore, 75.5);
  const missing = bill(match);
  assert.equal(missing.lockedCard?.totalPoolYuan, 0);
  assert.match(missing.lockedCard?.evidenceNotice ?? '', /缺项上下界/);
  match.timeline!.events.push({ type: 'multiKill', timestampMs: 1_450_000,
    participantId: support.participantId, count: 5 });
  const immune = bill(match);
  assert.equal(immune.scored.billingEligibility?.eligible, true);
  assert.equal(immune.kind, 'peaceful');
});

test('P0-2 对手 Lulu 治疗护盾缺失不影响我方 Leona 与真实 5 元带飞账单', () => {
  const match = completeMatch();
  const target = setStats(match, 'TOP', { kills: 0, deaths: 10, assists: 1, damageToChampions: 1500,
    damageTaken: 15000, damageSelfMitigated: 2000, turretDamage: 0, goldEarned: 7000, crowdControlSeconds: 2 });
  setStats(match, 'BOTTOM', { kills: 15, assists: 11, deaths: 1, damageToChampions: 62000,
    goldEarned: 16000, turretDamage: 18000 });
  setStats(match, 'UTILITY', { allyHealing: 5500, allyShielding: 8000 }, 200).champion = 'Lulu';
  rebuildFightTimeline(match);
  const full = bill(match);
  assert.equal(full.scored.billingEligibility?.eligible, true);
  assert.deepEqual(resolveArbitration(full, { kind: 'useDefault' }).payments.map((p) => [p.payer.playerId, p.amountYuan]),
    [[target.playerId, 5]]);
  setStats(match, 'UTILITY', { allyHealing: null, allyShielding: null }, 200);
  const missing = bill(match);
  assert.deepEqual(missing.scored.scores, full.scored.scores);
  assert.equal(missing.scored.billingEligibility?.eligible, true);
  assert.deepEqual(resolveArbitration(missing, { kind: 'useDefault' }).payments,
    resolveArbitration(full, { kind: 'useDefault' }).payments);
});

test('P0-4 42 分中单的大龙免死资格待核时拦住公审，安全选手或已证实非抢夺时放行', () => {
  const match = completeMatch(false);
  const mid = setStats(match, 'MIDDLE', { kills: 0, deaths: 12, assists: 0, goldEarned: 7100, damageToChampions: 2500 });
  setStats(match, 'UTILITY', { assists: 15 });
  rebuildFightTimeline(match);
  const timestampMs = 1_550_000;
  match.timeline!.frames.push({ timestampMs, participants: match.players.map((p) => ({
    participantId: p.participantId, position: null, alive: true,
    totalGold: p.teamId === 100 ? 12000 : 13000, experience: 10000,
  })) });
  const stolen = { type: 'epicMonsterKill', timestampMs, monster: 'baron', teamId: 100,
    killerId: mid.participantId, assistingParticipantIds: [], stolen: true,
  } as const;
  match.timeline!.events.push({ ...stolen, assistingParticipantIds: [] });
  const event = match.timeline!.events.at(-1)!;
  assert.equal(event.type, 'epicMonsterKill');
  assert.equal(rateRole(match, 'MIDDLE').normalizedScore, 42);
  assert.equal(rateRole(match, 'MIDDLE').hasImmunity, true);
  assert.equal(bill(match).kind, 'effort');

  const incompleteEconomy = structuredClone(match);
  incompleteEconomy.timeline!.frames.at(-1)!.participants[9]!.totalGold = null;
  assert.equal(bill(incompleteEconomy).lockedCard?.totalPoolYuan, 0);
  assert.match(bill(incompleteEconomy).lockedCard?.evidenceNotice ?? '', /抢龙免死资格待核/);
  incompleteEconomy.timeline!.frames.at(-1)!.participants[9]!.totalGold = -1;
  assert.match(bill(incompleteEconomy).lockedCard?.evidenceNotice ?? '', /抢龙免死资格待核/);
  event.stolen = null;
  assert.equal(bill(match).request, null);
  assert.match(bill(match).lockedCard?.evidenceNotice ?? '', /抢龙免死资格待核/);
  mid.stats.challenges = { objectivesStolen: 0 };
  assert.equal(bill(match).subject?.playerId, mid.playerId);

  const safe = completeMatch(false);
  safe.timeline!.events.push({ ...stolen, assistingParticipantIds: [], killerId: 2, stolen: null });
  assert.equal(bill(safe).kind, 'effort');
  assert.equal(bill(safe).scored.billingEligibility?.eligible, true);
});

test('P1-1 30 分钟 23:15 胜局的 12k 单治疗、单护盾、各半保护等分，半项缺失留不确定', () => {
  const match = completeMatch();
  setStats(match, 'TOP', { kills: 3 });
  for (const [i, kills] of [2, 3, 4, 5, 1].entries()) match.players[i + 5]!.stats.kills = kills!;
  const support = setStats(match, 'UTILITY', { kills: 1, deaths: 4, assists: 8, visionScore: 83 });
  rebuildFightTimeline(match);
  const results = [
    { champion: 'Soraka', allyHealing: 12000, allyShielding: 0 },
    { champion: 'Lulu', allyHealing: 0, allyShielding: 12000 },
    { champion: 'Sona', allyHealing: 6000, allyShielding: 6000 },
  ].map(({ champion, ...stats }) => {
    setStats(match, 'UTILITY', stats).champion = champion;
    const score = rateRole(match, 'UTILITY');
    assert.ok(score.normalizedScore >= 85 && score.evidenceCoverage === 1);
    assert.equal(score.dimensions?.find((d) => d.key === 'allyProtection-specialty')?.ourValue, 400);
    return [score.normalizedScore, score.absoluteScore];
  });
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[1], results[2]);
  support.stats.allyShielding = null;
  const partial = rateRole(match, 'UTILITY').dimensions?.find((d) => d.key === 'allyProtection-specialty');
  assert.equal(partial?.ourValue, 200);
  assert.equal(partial?.ourValueIsLowerBound, true);
  assert.ok((partial?.absolute ?? 0) > 0.99);
  assert.equal(partial?.evidence, 'missing');
});

test('P0-1 删打野目标伤害从 80.7 降到 72.3，缺项门禁挡住误公审', () => {
  const match = completeMatch(false);
  const jungle = setStats(match, 'JUNGLE', { kills: 5, deaths: 5, assists: 11, damageToChampions: 16000,
    damageDealtToObjectives: 50000, epicMonsterParticipation: 0, crowdControlSeconds: 20,
    visionScore: 38, damageTaken: 15000, damageSelfMitigated: 4000,
  });
  setStats(match, 'JUNGLE', { damageDealtToObjectives: 50000 }, 200);
  rebuildFightTimeline(match);
  assert.equal(rateRole(match, 'JUNGLE').normalizedScore, 80.7);
  assert.equal(bill(match).kind, 'effort');
  const reviewed = scoreMatch(match, { reviews: new Map([
    [jungle.playerId, { delta: -1, reason: '复核确认关键团开团时机失误' }],
  ]) });
  assert.equal(reviewed.scores[1]!.normalizedScore, 79.7);
  const verdict = evaluateMatch({ matchId: match.matchId, won: false, scored: reviewed,
    config: AppConfigSchema.parse({}), consecutiveLossesBefore: 0 });
  assert.equal(verdict.request?.subject.playerId, jungle.playerId);
  jungle.stats.damageDealtToObjectives = null;
  assert.equal(rateRole(match, 'JUNGLE').normalizedScore, 72.3);
  const uncertain = bill(match);
  assert.equal(uncertain.request, null);
  assert.equal(uncertain.lockedCard?.totalPoolYuan, 0);
  assert.match(uncertain.lockedCard?.evidenceNotice ?? '', /缺项上下界/);
});

test('P0-1 同一完整胜负样本逐玩家擦去单个面板字段，放行时付款和仲裁必须一致', () => {
  const winner = completeMatch();
  setStats(winner, 'TOP', { kills: 0, deaths: 10, assists: 1, damageToChampions: 1500,
    damageTaken: 15000, damageSelfMitigated: 2000, turretDamage: 0, goldEarned: 7000, crowdControlSeconds: 2 });
  setStats(winner, 'BOTTOM', { kills: 15, assists: 11, deaths: 1, damageToChampions: 62000,
    goldEarned: 16000, turretDamage: 18000 });
  rebuildFightTimeline(winner);
  const loser = completeMatch(false);
  setStats(loser, 'MIDDLE', { kills: 0, deaths: 12, assists: 0, goldEarned: 7100, damageToChampions: 2500 });
  setStats(loser, 'UTILITY', { assists: 15 });
  rebuildFightTimeline(loser);
  const fields = ['kills', 'deaths', 'assists', 'damageToChampions', 'damageTaken', 'turretDamage',
    'goldEarned', 'visionScore', 'crowdControlSeconds', 'allyHealing', 'allyShielding',
    'epicMonsterParticipation', 'damageSelfMitigated', 'damageDealtToObjectives', 'wardsKilled',
    'controlWardsBought'] as const;
  const signature = (draft: ReturnType<typeof bill>) => ({
    request: draft.request,
    payments: resolveArbitration(draft, {
      kind: draft.request?.kind === 'unanimousVote' ? 'unanimousApproval' : 'useDefault',
    }).payments,
  });
  for (const complete of [winner, loser]) {
    const full = bill(complete);
    assert.equal(full.scored.billingEligibility?.eligible, true);
    if (complete === winner) {
      assert.equal(full.request, null);
      assert.equal(full.lockedCard?.kind, 'carry');
    } else assert.equal(full.request?.kind, 'unanimousVote');
    for (const [i, player] of complete.players.entries()) for (const field of fields) {
      const erased = structuredClone(complete);
      const stats = erased.players[i]!.stats;
      if (field === 'kills' || field === 'deaths' || field === 'assists') {
        stats[field] = 0;
        stats.missingKda = [field];
      } else stats[field] = null;
      const draft = bill(erased);
      if (draft.scored.billingEligibility?.eligible) {
        assert.deepEqual(signature(draft), signature(full), `${player.role} ${player.teamId} ${field}`);
      } else {
        assert.equal(draft.lockedCard?.totalPoolYuan, 0);
        assert.equal(draft.request, null);
      }
    }
  }
});

test('P0-1 旧面板省略史诗来源与 challenges 的每分钟口径相同，擦来源不改变同路分或账单', () => {
  const match = completeMatch();
  setStats(match, 'JUNGLE', { epicMonsterParticipation: 3, epicMonsterSource: 'challenges' });
  const opponent = setStats(match, 'JUNGLE', { epicMonsterParticipation: 6, epicMonsterSource: 'challenges' }, 200);
  const before = scoreMatch(match);
  assert.notEqual(before.scores.find((p) => p.role === 'JUNGLE')?.dimensions?.find((d) => d.key === 'epic')?.laneAdvantage, null);
  delete opponent.stats.epicMonsterSource;
  assert.deepEqual(scoreMatch(match), before);
});

test('R2 P0-1/P1-1 30 分钟索拉卡 12k 治疗仅缺护盾字段时保留已证实高保护下界，不误降成整队免单', () => {
  const match = completeMatch();
  setStats(match, 'TOP', { kills: 0, deaths: 10, assists: 1, damageToChampions: 6000, turretDamage: 0, goldEarned: 8200 });
  const sup = setStats(match, 'UTILITY', { kills: 1, deaths: 2, assists: 18, visionScore: 72, allyHealing: 12000, allyShielding: 0 });
  sup.champion = 'Soraka';
  rebuildFightTimeline(match);
  const full = bill(match);
  assert.equal(full.scored.billingEligibility?.eligible, true);
  assert.equal(full.kind, 'carry');
  const fullSupScore = full.scored.scores.find((p) => p.role === 'UTILITY')!.normalizedScore;

  sup.stats.allyShielding = null;
  const missingShield = bill(match);
  const missingSupScore = missingShield.scored.scores.find((p) => p.role === 'UTILITY')!.normalizedScore;
  assert.ok(Math.abs(missingSupScore - fullSupScore) <= 0.2, `Expected ~${fullSupScore}, got ${missingSupScore}`);
  assert.equal(missingShield.scored.billingEligibility?.eligible, true);
  assert.equal(missingShield.kind, 'carry');
});

test('R2 P0-4 逆风抢大龙已证实但缺 killerId 时，42 分中单被门禁保护不误送公审', () => {
  const match = completeMatch(false);
  setStats(match, 'MIDDLE', { kills: 0, deaths: 12, assists: 1, damageToChampions: 6500, goldEarned: 8500 });
  rebuildFightTimeline(match);
  match.timeline!.frames.push(
    {
      timestampMs: 1_500_000,
      participants: match.players.map((p) => ({
        participantId: p.participantId, position: { x: 5000, y: 10000 },
        totalGold: p.teamId === 100 ? 9000 : 12000, experience: 11000, alive: true,
      })),
    },
    {
      timestampMs: 1_560_000,
      participants: match.players.map((p) => ({
        participantId: p.participantId, position: { x: 5000, y: 10000 },
        totalGold: p.teamId === 100 ? 9400 : 12500, experience: 11500, alive: true,
      })),
    },
  );
  match.timeline!.events.push({
    type: 'epicMonsterKill', timestampMs: 1_530_000, monster: 'baron', teamId: 100,
    killerId: null, assistingParticipantIds: [2], stolen: true,
  });
  const res = bill(match);
  assert.equal(res.scored.billingEligibility?.eligible, false);
  assert.equal(res.request, null);
  assert.equal(res.lockedCard?.totalPoolYuan, 0);
});

test('全空分路识别野辅，赛后手动指定两队剩余分路才解除歧义', () => {
  const match = completeMatch(false);
  for (const [i, player] of match.players.entries()) {
    player.role = null;
    player.roleSource = 'unknown';
    const sideIndex = i % 5;
    player.stats.minionsKilled = [120, 9, 121, 116, 14][sideIndex]!;
    player.stats.neutralMinionsKilled = sideIndex === 1 ? 99 : 0;
    player.stats.visionScore = sideIndex === 4 ? 30 : 8;
  }
  const defaultScore = scoreMatch(match);
  assert.deepEqual(defaultScore.scores.filter((p) => p.roleKnown).map((p) => p.role), ['JUNGLE', 'UTILITY']);
  assert.equal(defaultScore.billingEligibility?.roleConflict, true);
  const overrides = Object.fromEntries(match.players.flatMap((p, i) =>
    i % 5 === 1 || i % 5 === 4 ? [] : [[p.playerId, ROLES[i % 5]!]]));
  const corrected = scoreMatch(match, { roleOverrides: overrides });
  assert.deepEqual(corrected.scores.map((p) => p.role), ROLES);
  assert.equal(corrected.billingEligibility?.roleConflict, false);
  assert.equal(corrected.scores.reduce((sum, p) => sum + Math.round(p.normalizedScore * 10), 0), 5000);
});

test('三个旧打野标签时保留两个单人路，权威标签和仅两个旧打野的阵容依旧可解析', () => {
  const match = completeMatch(false);
  for (const [i, p] of match.players.slice(0, 5).entries()) {
    p.role = (['JUNGLE', 'JUNGLE', 'TOP', 'BOTTOM', 'JUNGLE'] as const)[i]!;
    p.roleSource = 'legacyLane';
    p.stats.minionsKilled = [207, 26, 230, 215, 30][i]!;
    p.stats.visionScore = [21, 30, 17, 18, 63][i]!;
    p.stats.neutralMinionsKilled = i === 1 ? 110 : 0;
  }
  const uncertain = scoreMatch(match);
  assert.deepEqual(uncertain.scores.filter((p) => p.roleKnown).map((p) => p.role), ['JUNGLE', 'BOTTOM', 'UTILITY']);
  assert.equal(bill(match).request, null);
  const solo = match.players[2]!;
  solo.roleSource = 'eog';
  assert.equal(scoreMatch(match).billingEligibility?.roleConflict, false);
  solo.roleSource = 'legacyLane';
  solo.role = 'MIDDLE';
  match.players[4]!.role = 'UTILITY';
  assert.equal(scoreMatch(match).billingEligibility?.roleConflict, false);
  assert.match(scoreMatch(match).roleNotice!, /推断结果/);
});

function laneSample() {
  const match = completeMatch(false);
  const points = [[2100, 12400], [8900, 4200], [7700, 7400], [12600, 2200], [12300, 1900]];
  for (const p of match.players) {
    p.roleSource = 'legacyLane';
    if (p.role === 'TOP') { p.champion = 'Renekton'; p.stats.turretDamage = 9600; }
    if (p.role === 'MIDDLE') p.champion = 'Sylas';
  }
  for (let minute = 2; minute <= 10; minute++) {
    match.timeline!.frames.push({ timestampMs: minute * 60_000,
      participants: match.players.map((p, i) => {
        const [x, y] = points[i % 5]!;
        return { participantId: p.participantId, position: { x: x! + minute, y: y! },
          totalGold: null, experience: null, alive: null };
      }),
    });
  }
  return match;
}

test('前期走位纠正双打野标签造成的上中颠倒，分推专长、对位和五人分数与人工核对一致', () => {
  const match = laneSample();
  const expected = scoreMatch(match);
  match.players[0]!.role = 'JUNGLE';
  match.players[2]!.role = 'TOP';
  match.players[5]!.role = 'JUNGLE';
  const original = structuredClone(match);
  const scored = scoreMatch(match);
  assert.equal(scored.scores[0]!.champion, 'Renekton');
  assert.equal(scored.scores[0]!.archetype, '分推战士');
  assert.ok(scored.scores[0]!.dimensions?.some(d => d.key === 'tower-specialty' && d.contribution > 0));
  assert.deepEqual(scored.scores, expected.scores);
  assert.equal(scored.billingEligibility?.roleConflict, false);
  assert.match(scored.roleNotice!, /前期走位/);
  assert.deepEqual(match, original);
  const manual = scoreMatch(match, { roleOverrides: { [match.players[0]!.playerId]: 'MIDDLE',
    [match.players[2]!.playerId]: 'TOP' } });
  assert.equal(manual.scores[0]!.champion, 'Sylas');
  assert.equal(manual.scores[2]!.champion, 'Renekton');
});

test('双方分路全空时按走位、野怪数与下路补刀分工，保护复核与评分使用同一套位置', () => {
  const match = laneSample();
  match.players[9]!.champion = 'Lulu';
  const expected = scoreMatch(match);
  for (const p of match.players) {
    p.role = null;
    p.roleSource = 'unknown';
    p.stats.visionScore = 10;
  }
  // One roam and an intervening death cannot turn both solo lanes into mid.
  match.timeline!.frames[2]!.participants[0]!.position = { x: 7500, y: 7200 };
  match.timeline!.frames[3]!.participants[0]!.alive = false;
  const roles = resolveMatchRoles(match);
  assert.deepEqual(match.players.map(p => roles.roles[p.playerId]), [...ROLES, ...ROLES]);
  assert.equal(roles.usedPositions, true);
  assert.deepEqual(protectionRoles(match), new Set([match.players[9]!.playerId]));
  const scored = scoreMatch(match);
  assert.equal(scored.billingEligibility?.roleConflict, false);
  assert.deepEqual(scored.scores.map(p => p.role), expected.scores.map(p => p.role));
  match.players.reverse();
  match.timeline!.frames.reverse();
  assert.deepEqual(scoreMatch(match), scored);
});

test('重复分钟、阵亡位置、无效身份或一波集结均不能解除分路冲突', () => {
  for (const mode of ['duplicate', 'partial', 'dead', 'unknown', 'teamfight', 'late']) {
    const match = laneSample();
    for (const p of match.players) { p.role = null; p.roleSource = 'unknown'; }
    for (const [i, frame] of match.timeline!.frames.entries()) {
      if (mode === 'duplicate') frame.timestampMs = 120_000 + i;
      if (mode === 'partial' && i >= 5) frame.participants = [];
      if (mode === 'late') frame.timestampMs += 900_000;
      if (mode === 'dead') frame.participants.forEach(p => { p.alive = false; });
      if (mode === 'teamfight') frame.participants.forEach(p => { p.position = { x: 7600, y: 7700 }; });
    }
    if (mode === 'unknown') match.players[0]!.participantIdKnown = false;
    assert.equal(resolveMatchRoles(match).usedPositions, false, mode);
    assert.equal(scoreMatch(match).billingEligibility?.roleConflict, true, mode);
    assert.equal(bill(match).request, null);
  }
});

test('客户端明确标注的位置优先于走位，人工确认仍可换路', () => {
  const match = laneSample();
  const [a, , b] = match.players;
  a!.role = 'MIDDLE'; a!.roleSource = 'teamPosition';
  b!.role = 'TOP'; b!.roleSource = 'individualPosition';
  assert.equal(scoreMatch(match).scores[0]!.champion, 'Sylas');
  assert.match(scoreMatch(match).roleNotice!, /走位不一致/);
  assert.equal(scoreMatch(match, { roleOverrides: { [a!.playerId]: 'TOP', [b!.playerId]: 'MIDDLE' } })
    .scores[0]!.champion, 'Renekton');
});

test('完整面板的结构性缺项保持点分，半时间轴、单边缺项和部分治疗继续保留敏感性', () => {
  const match = completeMatch(false);
  match.timeline = null;
  for (const p of match.players) {
    p.stats.allyHealing = p.stats.allyShielding = p.stats.epicMonsterParticipation = null;
    p.stats.challenges = null;
  }
  const strict = scoreMatch(match);
  const tolerant = scoreMatch(match, { allowStructuralPanelFallback: true });
  assert.deepEqual(tolerant.scores.map((p) => p.normalizedScore), strict.scores.map((p) => p.normalizedScore));
  assert.equal(tolerant.structuralOmissions?.length, 2);
  assert.equal(tolerant.billingEligibility?.eligible, true);
  const hasEvidence = (score: ReturnType<typeof scoreMatch>, key: string, evidence: string) =>
    score.scores.some((p) => p.dimensions?.some((d) => d.key === key && d.evidence === evidence));
  assert.equal(hasEvidence(tolerant, 'laneGold', 'structural'), true);
  setStats(match, 'UTILITY', { allyHealing: 3000 }).champion = 'Lulu';
  setStats(match, 'JUNGLE', { damageDealtToObjectives: null }, 200);
  match.timeline = { frames: [], events: [] };
  const partial = scoreMatch(match, { allowStructuralPanelFallback: true });
  assert.equal(partial.structuralOmissions, undefined);
  assert.equal(hasEvidence(partial, 'allyProtection-specialty', 'missing'), true);
  assert.equal(hasEvidence(partial, 'objectiveDamage', 'opponentMissing'), true);
  assert.equal(partial.billingEligibility?.eligible, false);
});
