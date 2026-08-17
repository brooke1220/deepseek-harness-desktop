/** Compact relative time matching the Harness session tree buckets. */
export function formatConversationTime(updatedAt: number, now = Date.now()): string {
  const minute = 60_000
  const hour = 3_600_000
  const day = 86_400_000
  const diff = Math.max(0, now - updatedAt)
  if (!Number.isFinite(diff) || diff < minute) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / minute)}分钟`
  if (diff < day) return `${Math.floor(diff / hour)}小时`
  if (diff < 30 * day) return `${Math.floor(diff / day)}天`
  if (diff < 365 * day) return `${Math.floor(diff / (30 * day))}个月`
  return `${Math.floor(diff / (365 * day))}年`
}
