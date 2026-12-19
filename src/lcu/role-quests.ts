import { validQuestTime, type MatchPlayer, type Role, type RoleQuest } from '../shared';
import type { RawLcuParticipant, RawTimelineEvent } from './normalize';

// Data Dragon 16.24.1. Only the *unfinished* role items are candidates.
// An end-of-game inventory, a completion flag or a spent reward cannot date a quest.
const QUEST_ITEMS = new Map<number, Role>([
  [1200, 'TOP'], [1222, 'TOP'], [1201, 'MIDDLE'], [1202, 'BOTTOM'], [1203, 'UTILITY'], [1204, 'JUNGLE'],
]);

export function readRoleQuests(
  players: MatchPlayer[], rows: RawLcuParticipant[], timeline: RawTimelineEvent[], durationMs: number,
) {
  const sources = new Map<number, RawTimelineEvent[]>();
  for (const event of timeline) {
    if (!event?.participantId || !validQuestTime(event.timestamp, durationMs)) continue;
    const events = sources.get(event.participantId) ?? [];
    events.push(event);
    sources.set(event.participantId, events);
  }
  players.forEach((player, index) => {
    const raw = rows[index];
    if (!raw || player.participantIdKnown === false || player.participantId <= 0) return;
    const { role } = player;
    const candidates: RoleQuest[] = [];
    // Explicit units only. These optional fields/events are vendor-dependent.
    if (role) {
      for (const row of [raw, raw.stats, raw.challenges]) {
        if (!row) continue;
        const seconds = row.roleQuestCompletionTimeSeconds;
        const ms = row.roleQuestCompletionTimeMs;
        if (validQuestTime(ms, durationMs)) candidates.push({ role, timestampMs: ms, source: 'panel' });
        if (typeof seconds === 'number' && validQuestTime(Math.round(seconds * 1000), durationMs)) {
          candidates.push({ role, timestampMs: Math.round(seconds * 1000), source: 'panel' });
        }
      }
    }
    const events = sources.get(player.participantId) ?? [];
    for (const event of events) {
      const timestampMs = event.timestamp!;
      if (role && (event.type === 'ROLE_QUEST_COMPLETED' || event.type === 'ROLE_QUEST_COMPLETE')) {
        candidates.push({ role, timestampMs, source: 'timeline' });
      }
      // Exclude cleanup on game end. Support's first upgrade (3865 -> 3866)
      // is deliberately not its final quest. Require the second upgrade pair.
      if (event.type !== 'ITEM_DESTROYED' || timestampMs > durationMs - 5000) continue;
      const finalSupportUpgrade = event.itemId === 3866 && events.some(e =>
        e.type === 'ITEM_PURCHASED' && e.itemId === 3867 && Math.abs(e.timestamp! - timestampMs) <= 1000);
      const itemRole = finalSupportUpgrade ? 'UTILITY' : QUEST_ITEMS.get(event.itemId ?? -1);
      if (itemRole) candidates.push({ role: itemRole, timestampMs, source: 'item' });
    }
    // Duplicated frame + top-level events are normal. Conflicting clocks or
    // role assignments cannot be resolved by choosing the most favorable one.
    const direct = candidates.filter(q => q.source !== 'item');
    const pool = direct.length ? direct : candidates;
    const best = pool.find(q => q.source === 'timeline') ?? pool[0];
    if (best && pool.every(q => q.role === best.role && Math.abs(q.timestampMs - best.timestampMs) <= 1000)) {
      player.roleQuest = best;
    }
  });
}
