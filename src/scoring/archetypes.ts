import type { Role } from '../shared';

export const ARCHETYPE_LABELS = {
  engage_tank: '开团硬辅', enchanter: '保护软辅', mage_carry: '输出辅助',
  tank_frontline: '坦克前排', split_fighter: '分推战士', ranged_specialist: '远程功能',
  carry_jungle: '野核', utility_tank_jungle: '节奏工具野',
  control_mage: '控制法师', assassin_roam: '游走刺客', utility_mid: '功能中单',
  marksman_carry: '持续输出', utility_marksman: '功能射手',
} as const;
export type Archetype = keyof typeof ARCHETYPE_LABELS;

// Position is part of the key. Each hero in a position has exactly one profile.
export const HERO_ARCHETYPES: Record<Role, Partial<Record<Archetype, readonly string[]>>> = {
  UTILITY: {
    engage_tank: ['Leona', 'Nautilus', 'Thresh', 'Blitzcrank', 'Alistar', 'Rell', 'Braum', 'Rakan',
      'Pyke', 'Tahm Kench', 'Maokai', 'Poppy', 'Taric'],
    enchanter: ['Lulu', 'Janna', 'Nami', 'Soraka', 'Sona', 'Karma', 'Milio', 'Yuumi',
      'Renata Glasc', 'Seraphine', 'Bard', 'Ivern'],
    mage_carry: ['Lux', 'Morgana', 'Brand', 'Zyra', 'Xerath', "Vel'Koz", 'Senna', 'Ashe',
      'Swain', 'Hwei', 'Zoe', 'Neeko'],
  },
  TOP: {
    tank_frontline: ['Ornn', 'Malphite', 'Shen', "Cho'Gath", 'Sion', "K'Sante", 'Gragas',
      'Sejuani', 'Poppy', 'Dr. Mundo', 'Maokai', 'Tahm Kench', 'Zac', 'Volibear'],
    split_fighter: ['Garen', 'Darius', 'Fiora', 'Camille', 'Jax', 'Tryndamere', 'Yorick',
      'Renekton', 'Aatrox', 'Gwen', 'Trundle', 'Illaoi', 'Irelia', 'Sett', 'Riven', 'Kled', 'Nasus', 'Urgot'],
    ranged_specialist: ['Teemo', 'Quinn', 'Vayne', 'Jayce', 'Kennen', 'Gnar', 'Kayle', 'Akshan', 'Heimerdinger'],
  },
  JUNGLE: {
    carry_jungle: ['Graves', 'Kindred', 'Karthus', 'Nidalee', 'Ekko', "Kha'Zix", 'Kayn',
      "Bel'Veth", 'Master Yi', 'Lillia', 'Viego', 'Diana', 'Shyvana', 'Evelynn',
      "Rek'Sai", 'Rengar', 'Briar', 'Fiddlesticks', 'Elise'],
    utility_tank_jungle: ['Vi', 'Sejuani', 'Amumu', 'Zac', 'Rammus', 'Jarvan IV', 'Lee Sin',
      'Nunu & Willump', 'Ivern', 'Poppy', 'Maokai', 'Skarner', 'Warwick',
      'Xin Zhao', 'Nocturne', 'Wukong', 'Volibear', 'Rell'],
  },
  MIDDLE: {
    control_mage: ['Orianna', 'Syndra', 'Viktor', 'Azir', 'Anivia', 'Veigar', 'Lux',
      'Hwei', 'Ahri', 'Taliyah', 'Xerath', "Vel'Koz", 'Ryze', 'Vex', 'Ziggs', 'Cassiopeia', 'Zoe'],
    assassin_roam: ['Zed', 'Talon', 'Katarina', 'Akali', 'Fizz', 'Qiyana', 'LeBlanc',
      'Ekko', 'Naafiri', 'Sylas', 'Yasuo', 'Yone'],
    utility_mid: ['Galio', 'Twisted Fate', 'Lissandra', 'Karma', 'Seraphine', 'Malzahar', 'Annie'],
  },
  BOTTOM: {
    utility_marksman: ['Ashe', 'Jhin', 'Senna'],
    marksman_carry: ['Jinx', 'Caitlyn', "Kai'Sa", 'Aphelios', 'Ezreal', 'Lucian',
      'Sivir', 'Varus', 'Xayah', 'Tristana', 'Vayne', 'KogMaw', 'Twitch', 'Samira', 'Zeri',
      'Draven', 'Nilah', 'Smolder', 'Miss Fortune', 'Kalista', 'Corki', 'Yunara'],
  },
};

// Riot Data Dragon 16.24.1 champion key/name pairs for numeric LCU v4 snapshots.
// https://ddragon.leagueoflegends.com/cdn/16.24.1/data/en_US/champion.json
export const CHAMPION_IDS: Record<number, string> = {
  1: "Annie", 2: "Olaf", 3: "Galio", 4: "Twisted Fate",
  5: "Xin Zhao", 6: "Urgot", 7: "LeBlanc", 8: "Vladimir",
  9: "Fiddlesticks", 10: "Kayle", 11: "Master Yi", 12: "Alistar",
  13: "Ryze", 14: "Sion", 15: "Sivir", 16: "Soraka",
  17: "Teemo", 18: "Tristana", 19: "Warwick", 20: "Nunu & Willump",
  21: "Miss Fortune", 22: "Ashe", 23: "Tryndamere", 24: "Jax",
  25: "Morgana", 26: "Zilean", 27: "Singed", 28: "Evelynn",
  29: "Twitch", 30: "Karthus", 31: "Cho'Gath", 32: "Amumu",
  33: "Rammus", 34: "Anivia", 35: "Shaco", 36: "Dr. Mundo",
  37: "Sona", 38: "Kassadin", 39: "Irelia", 40: "Janna",
  41: "Gangplank", 42: "Corki", 43: "Karma", 44: "Taric",
  45: "Veigar", 48: "Trundle", 50: "Swain", 51: "Caitlyn",
  53: "Blitzcrank", 54: "Malphite", 55: "Katarina", 56: "Nocturne",
  57: "Maokai", 58: "Renekton", 59: "Jarvan IV", 60: "Elise",
  61: "Orianna", 62: "Wukong", 63: "Brand", 64: "Lee Sin",
  67: "Vayne", 68: "Rumble", 69: "Cassiopeia", 72: "Skarner",
  74: "Heimerdinger", 75: "Nasus", 76: "Nidalee", 77: "Udyr",
  78: "Poppy", 79: "Gragas", 80: "Pantheon", 81: "Ezreal",
  82: "Mordekaiser", 83: "Yorick", 84: "Akali", 85: "Kennen",
  86: "Garen", 89: "Leona", 90: "Malzahar", 91: "Talon",
  92: "Riven", 96: "Kog'Maw", 98: "Shen", 99: "Lux",
  101: "Xerath", 102: "Shyvana", 103: "Ahri", 104: "Graves",
  105: "Fizz", 106: "Volibear", 107: "Rengar", 110: "Varus",
  111: "Nautilus", 112: "Viktor", 113: "Sejuani", 114: "Fiora",
  115: "Ziggs", 117: "Lulu", 119: "Draven", 120: "Hecarim",
  121: "Kha'Zix", 122: "Darius", 126: "Jayce", 127: "Lissandra",
  131: "Diana", 133: "Quinn", 134: "Syndra", 136: "Aurelion Sol",
  141: "Kayn", 142: "Zoe", 143: "Zyra", 145: "Kai'Sa",
  147: "Seraphine", 150: "Gnar", 154: "Zac", 157: "Yasuo",
  161: "Vel'Koz", 163: "Taliyah", 164: "Camille", 166: "Akshan",
  200: "Bel'Veth", 201: "Braum", 202: "Jhin", 203: "Kindred",
  221: "Zeri", 222: "Jinx", 223: "Tahm Kench", 233: "Briar",
  234: "Viego", 235: "Senna", 236: "Lucian", 238: "Zed",
  240: "Kled", 245: "Ekko", 246: "Qiyana", 254: "Vi",
  266: "Aatrox", 267: "Nami", 268: "Azir", 350: "Yuumi",
  360: "Samira", 412: "Thresh", 420: "Illaoi", 421: "Rek'Sai",
  427: "Ivern", 429: "Kalista", 432: "Bard", 497: "Rakan",
  498: "Xayah", 516: "Ornn", 517: "Sylas", 518: "Neeko",
  523: "Aphelios", 526: "Rell", 555: "Pyke", 711: "Vex",
  777: "Yone", 799: "Ambessa", 800: "Mel", 804: "Yunara",
  805: "Locke", 875: "Sett", 876: "Lillia", 887: "Gwen",
  888: "Renata Glasc", 893: "Aurora", 895: "Nilah", 897: "K'Sante",
  901: "Smolder", 902: "Milio", 904: "Zaahen", 910: "Hwei",
  950: "Naafiri",
};

export function championName(champion: string): string {
  const id = /^Champion#(\d+)$/.exec(champion)?.[1];
  return id ? CHAMPION_IDS[Number(id)] ?? champion : champion;
}

const aliases: Record<string, string> = { monkeyking: 'wukong', nunu: 'nunuwillump', renata: 'renataglasc' };
const championKey = (name: string) => {
  const key = championName(name).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return aliases[key] ?? key;
};

export function findArchetype(role: Role, champion: string): Archetype | undefined {
  const key = championKey(champion);
  const match = Object.entries(HERO_ARCHETYPES[role]).find(([, names]) =>
    names.some((name) => championKey(name) === key));
  return match?.[0] as Archetype | undefined;
}
