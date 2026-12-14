import { useOutletContext } from 'react-router-dom'

import type { Simulation } from '@/services/api'

export interface ShellContext {
  active: Simulation | undefined
  loading: boolean
  error: Error | null
  refetch: () => void
  openCreate: () => void
}
export const useShell = () => useOutletContext<ShellContext>()
