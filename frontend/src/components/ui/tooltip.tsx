import * as RT from '@radix-ui/react-tooltip'
import type { ReactNode } from 'react'

export const TooltipProvider = RT.Provider

export function Tip({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <RT.Root delayDuration={200}>
      <RT.Trigger asChild>{children}</RT.Trigger>
      <RT.Portal>
        <RT.Content side="top" sideOffset={6} className="z-50 max-w-xs rounded-md border border-border bg-card2 px-2.5 py-1.5 text-xs text-fg shadow-lg">
          {label}
        </RT.Content>
      </RT.Portal>
    </RT.Root>
  )
}
