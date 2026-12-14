/**
 * 周复盘周期锚点（北京时区）。
 * 触达窗口：周日 20:00 ~ 周二 24:00；复盘对象 = 「刚结束的一周」（周一 ~ 周日）。
 * 目标周周一 = 「今天 - 2 天」所在周的周一 —— 窗口内三天（日/一/二）恒指向同一个刚结束的周：
 *   周日 → 本周一（本周日即其最后一天）；周一 → 上周一；周二 → 上周一。
 */
export function reviewTargetMonday(now = Date.now()): string {
  const bj = new Date(now + 8 * 3600 * 1000 - 2 * 24 * 3600 * 1000)
  const d = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()))
  const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay()
  d.setUTCDate(d.getUTCDate() - (dow - 1))
  return d.toISOString().slice(0, 10)
}

/** 复盘会话覆盖的日记范围：目标周 [周一, 下周一)。entryDate 为 YYYY-MM-DD，按字符串字典序比较 */
export function reviewEntryRange(weekStart: string): { gte: string; lt: string } {
  const start = new Date(`${weekStart}T00:00:00Z`)
  const lt = new Date(start.getTime() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10)
  return { gte: weekStart, lt }
}
