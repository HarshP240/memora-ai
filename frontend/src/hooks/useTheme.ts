import { useSyncExternalStore } from 'react'

export type Theme = 'dark' | 'light'
const KEY = 'memora.theme'
const listeners = new Set<() => void>()

const read = (): Theme => (localStorage.getItem(KEY) === 'light' ? 'light' : 'dark')
export function applyTheme(t: Theme) {
  document.documentElement.classList.remove('dark', 'light')
  document.documentElement.classList.add(t)
}
export function setTheme(t: Theme) {
  localStorage.setItem(KEY, t)
  applyTheme(t)
  listeners.forEach((l) => l())
}
/** One shared theme store, so the header toggle and the Settings page can never disagree. */
export function useTheme() {
  const theme = useSyncExternalStore((cb) => { listeners.add(cb); return () => listeners.delete(cb) }, read, () => 'dark' as Theme)
  return { theme, setTheme, toggle: () => setTheme(theme === 'dark' ? 'light' : 'dark') }
}
