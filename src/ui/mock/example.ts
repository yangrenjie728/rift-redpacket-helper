import sample from '../../shared/mock-match.json';
import type { MatchSnapshot } from '../../shared';

// A synthetic post-game panel for the first-run walkthrough. The regular V2
// engine computes the five scores, eligibility and payments, just as on import.
export function scoringExample(): MatchSnapshot {
  const snapshot = structuredClone(sample) as MatchSnapshot;
  snapshot.demonstration = true;
  snapshot.matchId = 'mock-scoring-panel';
  snapshot.origin = 'json-import';
  snapshot.premadeVerified = false;
  snapshot.premadePlayerIds = null;
  snapshot.timeline = null;
  snapshot.winningTeamId = snapshot.ourTeamId;
  snapshot.durationMs = 30 * 60_000;
  const names = ['山风', '橘子汽水', '小满', '阿北', '野生蘑菇'];
  const kills = [3, 3, 9, 8, 2], deaths = [5, 5, 1, 3, 1], assists = [6, 8, 12, 8, 22];
  snapshot.players.forEach((player, i) => {
    const s = player.stats;
    // Simulate a server that omitted both protection columns.
    if (i === 4) player.champion = 'Lulu';
    s.allyHealing = null;
    s.allyShielding = null;
    if (i < 5) {
      player.displayName = names[i]!;
      s.kills = kills[i]!;
      s.deaths = deaths[i]!;
      s.assists = assists[i]!;
      s.damageToChampions = [17870, 16554, 39000, 30000, 12000][i]!;
      s.visionScore = [25, 32, 27, 24, 94][i]!;
      s.turretDamage = [2965, 2794, 4600, 4400, 900][i]!;
      s.crowdControlSeconds = [35, 31, 39, 23, 86][i]!;
      s.goldEarned = [11548, 11738, 16000, 14500, 9800][i]!;
      s.killParticipation = (s.kills + s.assists) / 25;
    } else {
      s.kills = [3, 3, 4, 4, 1][i - 5]!;
      s.deaths = [4, 5, 5, 6, 5][i - 5]!;
      s.assists = [5, 7, 6, 8, 11][i - 5]!;
      s.killParticipation = (s.kills + s.assists) / 15;
    }
    s.challenges = null;
    s.damageDealtToObjectives = i === 1 ? 16110 : i === 6 ? 22000 : 7800;
    s.wardsKilled = i % 5 === 4 ? 10 : 5;
    s.controlWardsBought = 4;
    s.damageSelfMitigated = (s.damageTaken ?? 0) * .9;
  });
  return snapshot;
}
