import { forwardRef, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react'

import { cn } from '@/utils/cn'

export const Card = ({ className, ...p }: HTMLAttributes<HTMLDivElement>) => (
  <div className={cn('rounded-lg border border-border bg-card', className)} {...p} />
)

export const CardHeader = ({ title, action, className }: { title: ReactNode; action?: ReactNode; className?: string }) => (
  <div className={cn('flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5', className)}>
    <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">{title}</h2>
    {action}
  </div>
)

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(({ className, ...p }, ref) => (
  <input ref={ref} className={cn('num h-9 w-full rounded-md border border-border bg-bg px-3 text-sm text-fg placeholder:text-muted/70 focus:border-primary', className)} {...p} />
))
Input.displayName = 'Input'

/** Native <select>: fully keyboard/screen-reader accessible with zero JS. */
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(({ className, ...p }, ref) => (
  <select ref={ref} className={cn('h-9 rounded-md border border-border bg-bg px-2 text-sm text-fg focus:border-primary', className)} {...p} />
))
Select.displayName = 'Select'

export const Label = ({ className, ...p }: HTMLAttributes<HTMLLabelElement> & { htmlFor?: string }) => (
  <label className={cn('mb-1 block text-xs font-medium text-muted', className)} {...p} />
)

export const Skeleton = ({ className }: { className?: string }) => (
  <div aria-hidden className={cn('animate-pulse rounded-md bg-card2', className)} />
)

type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'info'
const tones: Record<Tone, string> = {
  neutral: 'bg-card2 text-muted border-border', ok: 'bg-success/15 text-success border-success/30',
  warn: 'bg-warning/15 text-warning border-warning/30', bad: 'bg-danger/15 text-bad border-danger/30',
  info: 'bg-primary/15 text-link border-primary/30',
}
export const Badge = ({ tone = 'neutral', className, ...p }: HTMLAttributes<HTMLSpanElement> & { tone?: Tone }) => (
  <span className={cn('inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-medium', tones[tone], className)} {...p} />
)

export const EmptyState = ({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) => (
  <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
    {icon && <div className="text-muted">{icon}</div>}
    <p className="font-medium">{title}</p>
    {children && <div className="max-w-md text-sm text-muted">{children}</div>}
  </div>
)

export const ErrorState = ({ message, onRetry }: { message: string; onRetry?: () => void }) => (
  <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-sm">
    <span className="text-bad">{message}</span>
    {onRetry && <button onClick={onRetry} className="rounded border border-danger/40 px-2 py-1 text-xs hover:bg-danger/10">Retry</button>}
  </div>
)
