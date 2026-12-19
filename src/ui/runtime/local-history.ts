import { anonymizeMatchSnapshot, isDemonstrationSnapshot } from '../../lcu';
import { CHAMPION_IDS, championName } from '../../scoring/archetypes';
import type { MatchSnapshot } from '../../shared';
import { parseReplayFile, type ReplayEntry } from './match-files';

const KEY = 'rift:local-replays:v1';
const DISABLED = KEY + ':disabled';
const LIMIT = 10;
const MAX_CHARS = 1_800_000;
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const champions = new Map(Object.values(CHAMPION_IDS).map(name => [name.toLowerCase().replace(/[^a-z0-9]/g, ''), name]));

export function historyKey(s: MatchSnapshot) {
  return 'local-' + Date.parse(s.endedAt) + '-' + s.durationMs;
}

// No live provenance, original game ID, user labels, free-form notes, image or
// account bindings survive this boundary. A restored match is always a trial.
function localCopy(s: MatchSnapshot): MatchSnapshot {
  if (s.gameMode !== 'CLASSIC' || s.mapId !== 11 || s.players.length !== 10 ||
      s.durationMs < 300_000 || s.endedAtKnown === false || s.ourTeamKnown === false ||
      s.players.some(p => p.teamId === s.ourTeamId && p.afk) || isDemonstrationSnapshot(s)) {
    throw Error('not replayable');
  }
  const clean = anonymizeMatchSnapshot(s);
  clean.matchId = historyKey(s);
  clean.endedAt = new Date(s.endedAt).toISOString();
  for (const player of clean.players) {
    const name = championName(player.champion);
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    player.champion = champions.get(key) ?? (key === 'monkeyking' ? 'Wukong' :
      key === 'nunu' ? 'Nunu & Willump' : key === 'renata' ? 'Renata Glasc' : 'Unknown');
  }
  return parseReplayFile(clean);
}

export function historyEnabled(store?: Store) {
  try { return (store ?? window.localStorage).getItem(DISABLED) !== '1'; }
  catch { return false; }
}

export function setHistoryEnabled(enabled: boolean, store?: Store): boolean {
  try {
    const storage = store ?? window.localStorage;
    if (enabled) storage.removeItem(DISABLED);
    else storage.setItem(DISABLED, '1');
    return true;
  } catch { return false; }
}

export function clearLocalHistory(store?: Store): boolean {
  try { (store ?? window.localStorage).removeItem(KEY); return true; }
  catch { return false; }
}

export function readLocalHistory(store?: Store): ReplayEntry[] {
  try {
    const raw = (store ?? window.localStorage).getItem(KEY);
    if (!raw || raw.length > MAX_CHARS) return [];
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    const entries = new Map<string, ReplayEntry>();
    for (const item of list.slice(-LIMIT)) {
      try {
        const snapshot = localCopy(parseReplayFile(item));
        entries.set(snapshot.matchId, { snapshot, label: '本机脱敏复盘', local: true });
      } catch { /* A single corrupt entry does not hide the other rounds. */ }
    }
    return [...entries.values()].sort((a,b) => Date.parse(a.snapshot.endedAt) - Date.parse(b.snapshot.endedAt));
  } catch { return []; }
}

export function rememberLocalMatch(snapshot: MatchSnapshot, store?: Store): boolean {
  if (!historyEnabled(store) || !['live-lobby', 'lcu-history'].includes(snapshot.origin ?? '') ||
      snapshot.anonymized || isDemonstrationSnapshot(snapshot)) return false;
  try {
    const storage = store ?? window.localStorage;
    const copy = localCopy(snapshot);
    const matches = readLocalHistory(storage).map(e => e.snapshot).filter(s => s.matchId !== copy.matchId);
    matches.push(copy);
    matches.sort((a,b) => Date.parse(a.endedAt) - Date.parse(b.endedAt));
    while (matches.length > LIMIT) matches.shift();
    while (matches.length && matches.includes(copy)) {
      const serialized = JSON.stringify(matches);
      if (serialized.length <= MAX_CHARS) {
        try { storage.setItem(KEY, serialized); return true; }
        catch { /* Quota is shared with settings. Evict only old replay data. */ }
      }
      matches.shift();
    }
    return false;
  } catch { return false; }
}
