import { championLabel, ROLES, type MatchSnapshot, type Role } from '../../shared';
import { championName } from '../../scoring/archetypes';
import { resolveMatchRoles, type RoleAssignments } from '../../scoring/roles';
import { chooseRole, completeLineup } from '../runtime/role-review';
import { ROLE_LABELS } from '../mock/adapter';

interface RoleFieldsProps {
  snapshot: MatchSnapshot;
  roles: RoleAssignments;
  disabled?: boolean;
  onChange: (roles: RoleAssignments) => void;
}

export function RoleFields({ snapshot, roles, disabled, onChange }: RoleFieldsProps) {
  return <div className="role-editor">
    {[snapshot.ourTeamId, 300 - snapshot.ourTeamId].map(team => {
      const players = snapshot.players.filter(p => p.teamId === team);
      const side = team === snapshot.ourTeamId ? '我方' : '对方';
      const assigned = new Set(players.map(p => roles[p.playerId]));
      const missing = ROLES.filter(role => !assigned.has(role));
      return <fieldset key={team} disabled={disabled}>
        <legend>{side}分路 <small>{5 - missing.length}/5</small></legend>
        {players.map(p => {
          const hero = championLabel(championName(p.champion));
          const role = roles[p.playerId];
          const { kills, deaths, assists, missingKda } = p.stats;
          return <label key={p.playerId}>
            <span className="role-player">
              <strong title={hero}>{hero}{!missingKda?.length && <small>　{kills}/{deaths}/{assists}</small>}</strong>
              <small title={p.displayName}>{p.displayName}</small>
            </span>
            <select aria-label={side + ' ' + hero + ' ' + p.displayName + ' 分路'} value={role ?? ''}
              className={role ? '' : 'role-empty'}
              onChange={event => onChange(chooseRole(snapshot, roles, p, event.target.value as Role))}>
              {!role && <option value="" disabled>待选择</option>}
              {ROLES.map(value => <option key={value} value={value}>{ROLE_LABELS[value]}</option>)}
            </select>
          </label>;
        })}
        {missing.length > 0 && <p className="role-missing">还缺{missing.map(role => ROLE_LABELS[role]).join('、')}</p>}
      </fieldset>;
    })}
  </div>;
}

interface LiveProps extends RoleFieldsProps {
  notice?: string;
  clearReviews: boolean;
  onApply: () => void;
  onCancel?: () => void;
}

export function RolePicker({ notice, clearReviews, onApply, onCancel, ...fields }: LiveProps) {
  const complete = completeLineup(fields.snapshot, fields.roles);
  return <section className="card role-picker" aria-label="确认双方分路">
    <div className="spread">
      <h2>确认双方分路</h2>
      <button className="btn small secondary" disabled={fields.disabled}
        onClick={() => fields.onChange(resolveMatchRoles(fields.snapshot).roles)}>恢复自动识别</button>
    </div>
    <p className="fine-print">{notice && notice + '。'}选择已占用的位置，两位队友会自动互换。</p>
    <RoleFields {...fields} />
    {clearReviews && <p className="banner amber">更换分路后，已采纳的 AI 调整会清除，分线任务时间需要重新核对。治疗和护盾补录保留。</p>}
    <div className="actions">
      <button type="button" className="btn primary" disabled={fields.disabled || !complete} onClick={onApply}>
        确认分路并重算
      </button>
      {onCancel && <button type="button" className="btn quiet" disabled={fields.disabled} onClick={onCancel}>取消调整</button>}
    </div>
  </section>;
}
