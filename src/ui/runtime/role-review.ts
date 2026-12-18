import { ROLES, type MatchPlayer, type MatchSnapshot, type Role } from '../../shared';
import { resolveMatchRoles, type RoleAssignments } from '../../scoring/roles';

/** Created only by the host in a pending review. It never travels in match JSON. */
export interface RoleConfirmation {
  snapshot: MatchSnapshot;
  roles: RoleAssignments;
}

export function completeLineup(snapshot: MatchSnapshot, roles: RoleAssignments): boolean {
  if (snapshot.players.length !== 10 || Object.keys(roles).length !== 10 ||
      new Set(snapshot.players.map(p => p.participantId)).size !== 10 ||
      new Set(snapshot.players.map(p => p.playerId)).size !== 10) return false;
  return [100, 200].every(teamId => {
    const team = snapshot.players.filter(p => p.teamId === teamId);
    const selected = team.map(p => Object.hasOwn(roles, p.playerId) ? roles[p.playerId] : undefined);
    return team.length === 5 && ROLES.every(role => selected.includes(role));
  });
}

/** Never move an opponent when two teammates exchange positions. */
export function chooseRole(snapshot: MatchSnapshot, current: RoleAssignments, player: MatchPlayer, role?: Role) {
  const next: RoleAssignments = Object.assign(Object.create(null), current);
  const previous = next[player.playerId];
  if (!role) {
    delete next[player.playerId];
    return next;
  }
  const other = snapshot.players.find(p => p.teamId === player.teamId &&
    p.playerId !== player.playerId && next[p.playerId] === role);
  if (other) {
    if (previous) next[other.playerId] = previous;
    else delete next[other.playerId];
  }
  next[player.playerId] = role;
  return next;
}

export function rolesChanged(snapshot: MatchSnapshot, confirmed: RoleConfirmation | undefined, next: RoleAssignments) {
  const current = confirmed?.roles ?? resolveMatchRoles(snapshot).roles;
  return snapshot.players.some(p => current[p.playerId] !== next[p.playerId]);
}
