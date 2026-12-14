export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KiB', 'MiB', 'GiB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`
}

export const pct = (ratio: number, digits = 1): string => `${(ratio * 100).toFixed(digits)}%`
export const int = (n: number): string => n.toLocaleString('en-US')
export const hex = (n: number): string => `0x${n.toString(16).toUpperCase().padStart(4, '0')}`
