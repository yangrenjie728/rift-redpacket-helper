import type { MatchPlayer, MatchSnapshot, PlayerStats, Role } from '../shared';
import { findArchetype } from './archetypes';
import { resolveTeamRoles } from './roles';

export const MAX_PROTECTION = 10_000_000;
export type ProtectionEdit = { healing?: number; shielding?: number };
export type ProtectionEdits = ReadonlyMap<string, ProtectionEdit>;

const known = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const validEntry = (value: unknown): value is number =>
  known(value) && Number.isInteger(value) && value <= MAX_PROTECTION;

/** A combined reading is already a total. Never add it to either component. */
export function protectionTotal(stats: PlayerStats): number | null {
  const { allyHealing: healing, allyShielding: shielding } = stats;
  if (known(healing) && known(shielding)) return healing + shielding;
  const combined = stats.challenges?.effectiveHealAndShielding;
  return known(combined) && combined >= Math.max(healing ?? 0, shielding ?? 0) ? combined : null;
}

export function protectionRoles(snapshot: MatchSnapshot, overrides?: Partial<Record<string, Role>>) {
  const supports = new Set<string>();
  for (const team of [100, 200]) {
    const players = snapshot.players.filter(p => p.teamId === team);
    for (const [player, role] of resolveTeamRoles(players, overrides)) {
      if (findArchetype(role, player.champion) === 'enchanter') supports.add(player.playerId);
    }
  }
  return supports;
}

export function withProtection(player: MatchPlayer, edit?: ProtectionEdit): MatchPlayer {
  const s = player.stats;
  if (!edit || protectionTotal(s) !== null || player.participantIdKnown === false) return player;
  const healing = s.allyHealing ?? (validEntry(edit.healing) ? edit.healing : null);
  const shielding = s.allyShielding ?? (validEntry(edit.shielding) ? edit.shielding : null);
  if (healing === s.allyHealing && shielding === s.allyShielding) return player;
  return { ...player, stats: { ...s, allyHealing: healing, allyShielding: shielding } };
}

export function prepareProtection(snapshot: MatchSnapshot, edits?: ProtectionEdits,
  overrides?: Partial<Record<string, Role>>) {
  const original = snapshot.players;
  const empty = original.every(({ stats: s }) => s.allyHealing == null && s.allyShielding == null && protectionTotal(s) === null);
  const reviewed = new Set<string>();
  if (!edits?.size || new Set(original.map(p => p.playerId)).size !== original.length) {
    return { players: original, integrity: original, reviewed, notice: undefined };
  }
  const filled = original.map(p => {
    const next = withProtection(p, edits.get(p.playerId));
    if (next !== p) reviewed.add(p.playerId);
    return next;
  });
  if (!reviewed.size) return { players: original, integrity: original, reviewed, notice: undefined };
  const supports = protectionRoles(snapshot, overrides);
  const complete = supports.size > 0 &&
    filled.every(p => !supports.has(p.playerId) || protectionTotal(p.stats) !== null);
  // When both panels lack the entire group, require every comparable enchanter.
  // Unrelated positions never need invented zeroes. Uneven raw panels retain the normal integrity gate.
  const use = !empty || complete;
  const notice = !supports.size ? '本局无保护软辅，补录仅供复盘'
    : !complete ? '保护软辅数据未补齐，缺项不按零分处理'
    : '队友保护数据含房主确认的补录';
  return { players: use ? filled : original, integrity: empty ? original : filled, reviewed, notice };
}
