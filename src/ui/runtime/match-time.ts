import { validQuestTime } from '../../shared';

/** Unambiguous game clock. Never interpret a bare "1234" as a duration. */
export function clockMs(input: string): number | undefined {
  const parts = /^(\d{1,3}):([0-5]\d)$/.exec(input.normalize('NFKC').trim());
  if (parts) return (Number(parts[1]) * 60 + Number(parts[2])) * 1000;
}

export function questTimes(own: string, rival: string, durationMs: number) {
  const ownMs = clockMs(own);
  const enemyMs = clockMs(rival);
  if (validQuestTime(ownMs, durationMs) && validQuestTime(enemyMs, durationMs)) return { ownMs, enemyMs };
}
