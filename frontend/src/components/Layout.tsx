import { Activity, BarChart3, BookOpen, Cpu, History, LayoutDashboard, Settings, Stethoscope, Moon, PanelLeftClose, PanelLeftOpen, Plus, Sun } from 'lucide-react'
import { useEffect, useState } from 'react'
import { NavLink, Outlet } from 'react-router-dom'

import { CreateSimulationDialog } from '@/components/CreateSimulationDialog'
import { Logo } from '@/components/Logo'
import { Button } from '@/components/ui/button'
import { Badge, Select } from '@/components/ui/primitives'
import { applyTheme, useTheme } from '@/hooks/useTheme'
import { useHealth } from '@/hooks/queries'
import { useActiveSim } from '@/hooks/useActiveSim'
import { BROWSER_MODE, STRATEGIES } from '@/services/api'
import { cn } from '@/utils/cn'

const NAV = [
  { to: '/', label: 'Overview', icon: LayoutDashboard },
  { to: '/playground', label: 'Memory Playground', icon: Cpu },
  { to: '/benchmarks', label: 'Benchmark Lab', icon: BarChart3 },
  { to: '/analyst', label: 'AI Analyst', icon: Stethoscope },
  { to: '/history', label: 'Simulation History', icon: History },
  { to: '/learn', label: 'Learning Center', icon: BookOpen },
  { to: '/settings', label: 'Settings', icon: Settings },
]

export function Layout() {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('memora.sidebar') === '1')
  const [creating, setCreating] = useState(false)
  const { theme, toggle } = useTheme()
  useEffect(() => { applyTheme(theme) }, [theme])
  const { active, sims, select } = useActiveSim()
  const health = useHealth()

  useEffect(() => { localStorage.setItem('memora.sidebar', collapsed ? '1' : '0') }, [collapsed])

  return (
    <div className="flex h-full">
      <aside className={cn('flex shrink-0 flex-col border-r border-border bg-sidebar transition-[width]', collapsed ? 'w-14' : 'w-14 md:w-56')} aria-label="Primary">
        <div className="flex h-14 items-center gap-2 border-b border-border px-3">
          <Logo />
          {!collapsed && <span className="hidden font-semibold tracking-tight md:inline">Memora <span className="text-cyan">AI</span></span>}
        </div>
        <nav className="flex-1 space-y-1 p-2">
          {NAV.map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to} end={to === '/'} title={label} aria-label={label}
              className={({ isActive }) => cn('flex items-center gap-3 rounded-md px-2.5 py-2 text-sm', isActive ? 'bg-primary/15 text-fg' : 'text-muted hover:bg-card2 hover:text-fg')}>
              <Icon size={18} aria-hidden />
              {!collapsed && <span className="hidden md:inline">{label}</span>}
            </NavLink>
          ))}
        </nav>
        <div className="border-t border-border p-2">
          <Button variant="ghost" size="sm" className="hidden w-full justify-start md:inline-flex" onClick={() => setCollapsed((c) => !c)} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
            {collapsed ? <PanelLeftOpen size={16} /> : <><PanelLeftClose size={16} /> Collapse</>}
          </Button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border bg-sidebar/60 px-4">
          <label htmlFor="sim-select" className="sr-only">Active simulation</label>
          <Select id="sim-select" className="min-w-0 max-w-[16rem] flex-1 sm:flex-none" value={active?.id ?? ''} onChange={(e) => select(e.target.value)} disabled={!sims.data?.length}>
            {!sims.data?.length && <option value="">No simulations</option>}
            {sims.data?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
          {active && <Badge tone="info" className="hidden sm:inline-flex">{STRATEGIES.find((s) => s.value === active.strategy)?.label}</Badge>}
          <Button variant="secondary" size="sm" onClick={() => setCreating(true)}><Plus size={14} /> <span className="hidden sm:inline">New simulation</span><span className="sr-only sm:hidden">New simulation</span></Button>
          <div className="ml-auto flex items-center gap-3">
            <span className="hidden items-center gap-1.5 text-xs text-muted md:flex" role="status" aria-live="polite">
              <Activity size={14} className={health.isError ? 'text-bad' : 'text-success'} aria-hidden />
              {health.isError ? (BROWSER_MODE ? 'Engine failed to load' : 'API offline') : health.data ? `Engine ${health.data.engine_version}${BROWSER_MODE ? ' · in your browser' : ''}` : 'Connecting…'}
            </span>
            <Button variant="ghost" size="icon" onClick={toggle} aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}>
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </Button>
          </div>
        </header>
        <main className="min-h-0 flex-1 overflow-auto p-4 md:p-6"><Outlet context={{ active, loading: sims.isPending, error: sims.error, refetch: sims.refetch, openCreate: () => setCreating(true) }} /></main>
      </div>
      <CreateSimulationDialog open={creating} onOpenChange={setCreating} onCreated={select} />
    </div>
  )
}
