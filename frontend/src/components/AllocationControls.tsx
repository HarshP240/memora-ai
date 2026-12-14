import { Layers, RotateCcw } from 'lucide-react'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Card, CardHeader, Input, Label, Select } from '@/components/ui/primitives'
import { STRATEGIES, type Simulation, type Strategy } from '@/services/api'

const PRESETS = [16, 64, 256, 1024]

export function AllocationControls({ sim, busy, onAllocate, onStrategy, onReset }: {
  sim: Simulation; busy: boolean
  onAllocate: (v: { size: number; zero_fill: boolean; repeat: number }) => void
  onStrategy: (s: Strategy) => void; onReset: () => void
}) {
  const [size, setSize] = useState('100')
  const [repeat, setRepeat] = useState('1')
  const [zero, setZero] = useState(false)
  const n = Number(size), r = Number(repeat)
  const sizeOk = Number.isInteger(n) && n >= 1
  const repOk = Number.isInteger(r) && r >= 1 && r <= 100

  return (
    <Card>
      <CardHeader title="Allocation controls" />
      <form className="space-y-3 p-4" onSubmit={(e) => { e.preventDefault(); if (sizeOk && repOk) onAllocate({ size: n, zero_fill: zero, repeat: r }) }}>
        <div>
          <Label htmlFor="alloc-size">Bytes to allocate</Label>
          <Input id="alloc-size" inputMode="numeric" value={size} onChange={(e) => setSize(e.target.value)} aria-invalid={!sizeOk} />
          <div className="mt-1.5 flex gap-1.5">{PRESETS.map((p) => <Button key={p} size="sm" onClick={() => setSize(String(p))}>{p}</Button>)}</div>
          {!sizeOk && <p className="mt-1 text-xs text-bad">Enter a whole number ≥ 1.</p>}
        </div>
        <div className="flex items-end gap-3">
          <div className="w-24">
            <Label htmlFor="alloc-repeat">Blocks</Label>
            <Input id="alloc-repeat" inputMode="numeric" value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-invalid={!repOk} />
          </div>
          <label className="flex items-center gap-2 pb-2 text-sm"><input type="checkbox" checked={zero} onChange={(e) => setZero(e.target.checked)} /> Zero-fill (calloc)</label>
        </div>
        {!repOk && <p className="text-xs text-bad">Blocks must be between 1 and 100.</p>}
        <Button type="submit" variant="primary" className="w-full" disabled={busy || !sizeOk || !repOk}><Layers size={14} /> Allocate</Button>
      </form>
      <div className="flex items-end gap-2 border-t border-border p-4">
        <div className="flex-1">
          <Label htmlFor="strategy">Algorithm</Label>
          <Select id="strategy" className="w-full" value={sim.strategy} disabled={busy} onChange={(e) => onStrategy(e.target.value as Strategy)}>
            {STRATEGIES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </Select>
        </div>
        <Button onClick={onReset} disabled={busy} aria-label="Reset heap"><RotateCcw size={14} /> Reset</Button>
      </div>
    </Card>
  )
}
