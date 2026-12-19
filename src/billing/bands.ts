// 分档按最终分判定。免死、熔断、证据与投票另由结算规则处理。
export const BREAKTHROUGH_BELOW = 80;
export const PAYER_BELOW = 85;
export const RECEIVER_ABOVE = 115;

const bands = {
  heavy: { label: '突破口', tone: 'heavy', payment: 'heavyYuan' },
  light: { label: '微躺', tone: 'light', payment: 'lightYuan' },
  safe: { label: '安全区', tone: 'safe', payment: null },
  up: { label: '大腿', tone: 'up', payment: null },
} as const;

export function scoreBand(score: number) {
  if (score < BREAKTHROUGH_BELOW) return bands.heavy;
  if (score < PAYER_BELOW) return bands.light;
  if (score > RECEIVER_ABOVE) return bands.up;
  return bands.safe;
}

export const BAND_SUMMARY = `低于 ${BREAKTHROUGH_BELOW} 分为突破口，${BREAKTHROUGH_BELOW} 至不足 ${PAYER_BELOW} 分为微躺。胜局超过 ${RECEIVER_ABOVE} 分可抢，收付双方缺一免单。`;
