import { useState } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input, Label, Select } from '@/components/ui/primitives'
import { useCreateSimulation } from '@/hooks/queries'
import { STRATEGIES, type Strategy } from '@/services/api'
import { formatBytes } from '@/utils/format'

const PRESETS = [1024, 4096, 16384, 65536, 1048576]

export function CreateSimulationDialog({ open, onOpenChange, onCreated }: {
  open: boolean; onOpenChange: (o: boolean) => void; onCreated: (id: string) => void
}) {
  const [name, setName] = useState('')
  const [cap, setCap] = useState(4096)
  const [strategy, setStrategy] = useState<Strategy>('first_fit')
  const create = useCreateSimulation()
  const capValid = Number.isInteger(cap) && cap >= 64 && cap % 16 === 0
  const nameValid = name.trim().length > 0 && name.length <= 120

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!capValid || !nameValid) return
    create.mutate({ name: name.trim(), capacity_bytes: cap, strategy }, {
      onSuccess: (sim) => { toast.success(`Created “${sim.name}”`); onCreated(sim.id); onOpenChange(false); setName('') },
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="New simulation" description="Initialise a bounded heap. All allocator behaviour is real, produced by the C engine.">
      <form onSubmit={submit} className="space-y-4">
        <div>
          <Label htmlFor="sim-name">Name</Label>
          <Input id="sim-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Fragmentation demo" maxLength={120} autoFocus />
        </div>
        <div>
          <Label htmlFor="sim-cap">Heap capacity (bytes, multiple of 16)</Label>
          <Input id="sim-cap" type="number" value={cap} min={64} step={16} onChange={(e) => setCap(Number(e.target.value))} aria-invalid={!capValid} />
          <div className="mt-2 flex flex-wrap gap-1.5">
            {PRESETS.map((p) => (
              <Button key={p} size="sm" variant={cap === p ? 'primary' : 'secondary'} onClick={() => setCap(p)}>{formatBytes(p)}</Button>
            ))}
          </div>
          {!capValid && <p className="mt-1 text-xs text-bad">Capacity must be an integer ≥ 64 and a multiple of 16.</p>}
        </div>
        <div>
          <Label htmlFor="sim-strategy">Allocation algorithm</Label>
          <Select id="sim-strategy" className="w-full" value={strategy} onChange={(e) => setStrategy(e.target.value as Strategy)}>
            {STRATEGIES.map((s) => <option key={s.value} value={s.value}>{s.label} — {s.hint}</option>)}
          </Select>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!capValid || !nameValid || create.isPending}>
            {create.isPending ? 'Creating…' : 'Create simulation'}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
