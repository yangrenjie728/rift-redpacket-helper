import { z } from 'zod';
import { CHAMPION_IDS, championName } from '../../scoring/archetypes';
import { MAX_PROTECTION, protectionTotal, type ProtectionEdit, type ProtectionEdits } from '../../scoring/protection';
import { championLabel, type MatchPlayer } from '../../shared';

const amount = z.number().int().min(0).max(MAX_PROTECTION).nullable();
const reply = z.strictObject({ rows: z.array(z.strictObject({
  hero: z.string().max(64), healing: amount, shielding: amount,
})).max(10) });

export type Draft = { healing: string; shielding: string }[];
export type Suggestion = {
  index: number; hero: string; healing: number | null; shielding: number | null;
};
const fields = ['healing', 'shielding'] as const;
const key = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[ .&'’-]/g, '');
const heroes = new Map(Object.values(CHAMPION_IDS).flatMap(name =>
  [[key(name), name], [key(championLabel(name)), name]] as const));

export function readSuggestions(result: unknown, players: MatchPlayer[]): Suggestion[] {
  return reply.parse(result).rows.map(row => {
    const name = heroes.get(key(row.hero));
    const possible = name ? players.flatMap((p, i) =>
      key(championName(p.champion)) === key(name) ? [i] : []) : [];
    return { ...row, index: possible.length === 1 ? possible[0]! : -1,
      hero: name ? championLabel(name) : '' };
  });
}

export function canEnter(p: MatchPlayer, field: 'healing' | 'shielding') {
  return p.participantIdKnown !== false && protectionTotal(p.stats) === null &&
    (field === 'healing' ? p.stats.allyHealing : p.stats.allyShielding) == null;
}

export const draftFor = (players: MatchPlayer[], edits: ProtectionEdits): Draft => players.map(p => ({
  healing: String(edits.get(p.playerId)?.healing ?? ''), shielding: String(edits.get(p.playerId)?.shielding ?? ''),
}));

export function enterSuggestions(draft: Draft, rows: Suggestion[], players: MatchPlayer[]) {
  const seen = new Set<number>();
  const copy = draft.map(row => ({ ...row }));
  let filled = 0;
  for (const row of rows) {
    if (row.index === -1) continue;
    const player = players[row.index];
    if (!player || seen.has(row.index)) throw Error('同一英雄只能对应一行，请核对或选择跳过。');
    seen.add(row.index);
    for (const field of fields) {
      const value = row[field];
      if (value === null || !canEnter(player, field) || copy[row.index]![field] !== '') continue;
      copy[row.index]![field] = String(value);
      filled++;
    }
  }
  if (!filled) throw Error('没有可以填入的空项。请核对英雄和列名，已有数字可在草稿中手动修正。');
  return copy;
}

export function confirmDraft(players: MatchPlayer[], draft: Draft): ProtectionEdits {
  if (draft.length !== players.length || new Set(players.map(p => p.playerId)).size !== players.length) {
    throw Error('战绩身份有重复或缺漏，无法补录。');
  }
  const edits = new Map<string, ProtectionEdit>();
  for (const [i, player] of players.entries()) {
    const edit: ProtectionEdit = {};
    for (const field of fields) {
      const input = draft[i]![field].trim();
      if (!input || !canEnter(player, field)) continue;
      if (!/^\d{1,8}$/.test(input) || Number(input) > MAX_PROTECTION) {
        throw Error('请填 0 到 10000000 的整数。看不清的数字请留空。');
      }
      edit[field] = Number(input);
    }
    if (Object.keys(edit).length) edits.set(player.playerId, edit);
  }
  return edits;
}
