import { useCallback, useEffect, useState } from 'react'

import { useSimulations } from '@/hooks/queries'

const KEY = 'memora.activeSim'

/** The simulation the whole app is looking at; persisted, and auto-repaired if that simulation was deleted. */
export function useActiveSim() {
  const sims = useSimulations()
  const [stored, setStored] = useState<string | null>(() => localStorage.getItem(KEY))
  const list = sims.data
  const active = list?.find((s) => s.id === stored) ?? list?.[0]

  // Repair the persisted id when the stored simulation is gone. `active` is derived, so no extra state update is needed.
  useEffect(() => {
    if (active && active.id !== localStorage.getItem(KEY)) localStorage.setItem(KEY, active.id)
  }, [active])

  const select = useCallback((id: string) => { localStorage.setItem(KEY, id); setStored(id) }, [])
  return { sims, active, select }
}
