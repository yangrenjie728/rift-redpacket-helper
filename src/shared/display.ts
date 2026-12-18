import type { MatchPlayerRef, PlayerScore } from './settlement';

const ROLES = { TOP: '上单', JUNGLE: '打野', MIDDLE: '中单', BOTTOM: 'AD', UTILITY: '辅助' };

/** Voting, payment and ledger references need a name even away from the score row. */
export function distinguishPlayer(player: MatchPlayerRef, team: MatchPlayerRef[]) {
  const name = playerDisplayName(player.displayName);
  const same = team.filter(p => playerDisplayName(p.displayName) === name);
  if (same.length < 2) return name;
  const prefix = (p: Partial<PlayerScore>) => p.roleKnown !== false && p.role ? ROLES[p.role] : '';
  const label = prefix(player);
  return label && same.filter(p => prefix(p) === label).length === 1 ? label + ' ' + name
    : '#' + (same.findIndex(p => p.playerId === player.playerId) + 1) + ' ' + name;
}

/** Limit the displayed label without changing the identity used for settlement. */
export function playerDisplayName(name: string): string {
  const flat = name.replace(/[\r\n\t]+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > 32 ? `${chars.slice(0, 31).join('')}…` : flat;
}

const CHAMPION_LABELS: Record<string, string> = {
  Ornn: '奥恩', Vi: '蔚', Ahri: '阿狸', Jinx: '金克丝', Leona: '蕾欧娜',
  Sett: '腕豪', Jayce: '杰斯', Anivia: '冰鸟', Jhin: '烬', Xerath: '泽拉斯',
  Darius: '诺手', 'Lee Sin': '盲僧', Akali: '阿卡丽', Samira: '莎弥拉', Pantheon: '潘森',
  Briar: '贝蕾亚', Seraphine: '萨勒芬妮', Kennen: '凯南', 'Jarvan IV': '皇子',
  Yone: '永恩', Aphelios: '厄斐琉斯', 'Tahm Kench': '塔姆', Irelia: '刀妹',
  "Kha'Zix": '螳螂', Sivir: '轮子妈', Camille: '青钢影', Malphite: '石头人',
  Sylas: '塞拉斯', Zeri: '泽丽', Lulu: '璐璐', Janna: '迦娜', Nami: '娜美', Soraka: '索拉卡',
  Sona: '娑娜', Karma: '卡尔玛', Milio: '米利欧', Yuumi: '悠米', 'Renata Glasc': '烈娜塔',
  Bard: '巴德', Ivern: '艾翁', Thresh: '锤石', Garen: '盖伦', Braum: '布隆', Viktor: '维克托',
  Ezreal: '伊泽瑞尔', XinZhao: '赵信', 'Xin Zhao': '赵信', Alistar: '阿利斯塔',
  Renekton: '鳄鱼', Ekko: '艾克', Xayah: '霞', Varus: '韦鲁斯', Zyra: '婕拉',
  Kayn: '凯隐', Zoe: '佐伊', Nautilus: '泰坦', Rengar: '狮子狗', Corki: '飞机',
  Blitzcrank: '机器人', Orianna: '发条', Aatrox: '剑魔', Smolder: '斯莫德',
  Lux: '拉克丝', Yasuo: '亚索', Gangplank: '船长', "Cho'Gath": '大虫子',
};

export function championLabel(name: string): string {
  return Object.hasOwn(CHAMPION_LABELS, name) ? CHAMPION_LABELS[name]! : name;
}
