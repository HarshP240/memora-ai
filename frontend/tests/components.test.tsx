import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { snapshot } from './fixtures'
import { AllocationControls } from '@/components/AllocationControls'
import { BlockInspector } from '@/components/BlockInspector'
import { BlockTable, HeapGrid, HorizontalHeap, OpTimeline } from '@/components/HeapViews'
import { StatsPanel } from '@/components/StatsPanel'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { OperationItem, Simulation } from '@/services/api'

const snap = snapshot()
const op = (o: Partial<OperationItem>): OperationItem => ({ seq: 1, kind: 'malloc', result_status: 'ok', created_at: '', ...o })

describe('HorizontalHeap', () => {
  it('renders one proportional block per heap block with accessible labels', () => {
    render(<HorizontalHeap snapshot={snap} onSelect={() => {}} />)
    expect(screen.getByRole('group', { name: /Heap of 1024 bytes, 4 blocks/ }).querySelectorAll('button')).toHaveLength(4)
    expect(screen.getByTestId('block-a1')).toHaveAccessibleName(/Allocation 1: requested 100 bytes, capacity 112, offset 48 to 160/)
    expect(screen.getByTestId('block-f160')).toHaveAccessibleName(/Free block: 112 bytes at offset 208/)
    // widths are shares of the 1024-byte arena: 160/1024 = 15.625%
    expect(screen.getByTestId('block-a1').style.width).toBe('15.625%')
    expect(screen.getByTestId('block-f480').style.left).toBe(`${(480 / 1024) * 100}%`)
  })

  it('selecting reports the block and marks it pressed', async () => {
    const onSelect = vi.fn()
    const { rerender } = render(<HorizontalHeap snapshot={snap} onSelect={onSelect} />)
    await userEvent.click(screen.getByTestId('block-a3'))
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ alloc_id: 3 }))
    rerender(<HorizontalHeap snapshot={snap} onSelect={onSelect} selectedKey="a3" />)
    expect(screen.getByTestId('block-a3')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('block-a1')).toHaveAttribute('aria-pressed', 'false')
  })

  it('zoom widens the scrollable canvas so tiny blocks become inspectable', () => {
    render(<HorizontalHeap snapshot={snap} zoom={8} onSelect={() => {}} />)
    expect(screen.getByRole('group').style.width).toBe('800%')
  })

  it('is read-only (disabled blocks) without onSelect, e.g. the dashboard preview', () => {
    render(<HorizontalHeap snapshot={snap} />)
    expect(screen.getByTestId('block-a1')).toBeDisabled()
  })
})

describe('other views', () => {
  it('table lists every block with exact numbers and supports keyboard selection', async () => {
    const onSelect = vi.fn()
    render(<BlockTable snapshot={snap} onSelect={onSelect} />)
    const row = screen.getByTestId('row-a1')
    expect(within(row).getByText('112')).toBeInTheDocument()
    row.focus()
    await userEvent.keyboard('{Enter}')
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ alloc_id: 1 }))
    expect(screen.getAllByRole('row')).toHaveLength(5) // header + 4
  })

  it('grid renders cells and explains its scale', () => {
    render(<HeapGrid snapshot={snap} />)
    expect(screen.getByText(/Each cell =/)).toBeInTheDocument()
    expect(screen.getByTestId('heap-grid').children).toHaveLength(64)
  })

  it('timeline marks failures with text, not just colour, and is chronological', () => {
    const ops = [op({ seq: 3, kind: 'malloc', result_status: 'oom_fragmented' }), op({ seq: 2, result_id: 1 }), op({ seq: 1, kind: 'init', size: 1024 })]
    render(<OpTimeline ops={ops} />)
    const items = screen.getAllByRole('listitem')
    expect(items.map((li) => li.textContent?.match(/#(\d)/)?.[1])).toEqual(['1', '2', '3'])
    expect(items[2]).toHaveTextContent('oom_fragmented')
  })
})

describe('BlockInspector', () => {
  const noop = () => {}
  it('shows the required fields for an allocated block', () => {
    render(<BlockInspector block={snap.blocks[0]!} headerBytes={48} ops={[op({ seq: 2, result_id: 1 }), op({ seq: 5, kind: 'realloc', target_id: 1, size: 200 })]} onFree={noop} onRealloc={noop} />)
    const get = (k: string) => screen.getByText(k).closest('div')!
    expect(get('Allocation ID')).toHaveTextContent('1')
    expect(get('Requested size')).toHaveTextContent('100 B')
    expect(get('Actual capacity')).toHaveTextContent('112 B')
    expect(get('Starting offset')).toHaveTextContent('48 (0x0030)')
    expect(get('Ending offset')).toHaveTextContent('160 (0x00A0)')
    expect(get('Internal fragmentation')).toHaveTextContent('12 B (10.7%)')
    expect(get('Created by operation')).toHaveTextContent('#1')
    expect(screen.getByText(/#5 realloc\(#1, 200\)/)).toBeInTheDocument() // history of this allocation
  })

  it('free blocks offer no free/realloc actions', () => {
    render(<BlockInspector block={snap.blocks[1]!} headerBytes={48} ops={[]} onFree={noop} onRealloc={noop} />)
    expect(screen.queryByRole('button', { name: /free allocation/i })).toBeNull()
    expect(screen.getByText('free', { selector: 'span' })).toBeInTheDocument()
  })

  it('free and realloc callbacks carry the right ids; invalid sizes are blocked', async () => {
    const onFree = vi.fn(), onRealloc = vi.fn()
    render(<BlockInspector block={snap.blocks[0]!} headerBytes={48} ops={[]} onFree={onFree} onRealloc={onRealloc} />)
    const btn = screen.getByRole('button', { name: 'Realloc' })
    expect(btn).toBeDisabled()
    await userEvent.type(screen.getByLabelText('New size in bytes'), '-5')
    expect(btn).toBeDisabled()
    await userEvent.clear(screen.getByLabelText('New size in bytes'))
    await userEvent.type(screen.getByLabelText('New size in bytes'), '300')
    await userEvent.click(btn)
    expect(onRealloc).toHaveBeenCalledWith(1, 300)
    await userEvent.click(screen.getByRole('button', { name: /free allocation 1/i }))
    expect(onFree).toHaveBeenCalledWith(1)
  })

  it('has an empty state', () => {
    render(<BlockInspector block={null} headerBytes={48} ops={[]} onFree={noop} onRealloc={noop} />)
    expect(screen.getByText('No block selected')).toBeInTheDocument()
  })
})

describe('AllocationControls', () => {
  const sim: Simulation = { id: 'x', name: 'n', capacity_bytes: 1024, strategy: 'best_fit', op_count: 1, created_at: '', updated_at: '' }

  it('submits exactly what was entered', async () => {
    const onAllocate = vi.fn()
    render(<AllocationControls sim={sim} busy={false} onAllocate={onAllocate} onStrategy={() => {}} onReset={() => {}} />)
    await userEvent.clear(screen.getByLabelText('Bytes to allocate'))
    await userEvent.type(screen.getByLabelText('Bytes to allocate'), '250')
    await userEvent.clear(screen.getByLabelText('Blocks'))
    await userEvent.type(screen.getByLabelText('Blocks'), '4')
    await userEvent.click(screen.getByLabelText(/Zero-fill/))
    await userEvent.click(screen.getByRole('button', { name: 'Allocate' }))
    expect(onAllocate).toHaveBeenCalledWith({ size: 250, zero_fill: true, repeat: 4 })
  })

  it.each([['0'], ['-3'], ['abc'], ['1.5'], ['']])('rejects invalid size %j', async (bad) => {
    render(<AllocationControls sim={sim} busy={false} onAllocate={() => {}} onStrategy={() => {}} onReset={() => {}} />)
    const input = screen.getByLabelText('Bytes to allocate')
    await userEvent.clear(input)
    if (bad) await userEvent.type(input, bad)
    expect(screen.getByRole('button', { name: 'Allocate' })).toBeDisabled()
  })

  it('limits batch size to 100, reports strategy changes, and disables while busy', async () => {
    const onStrategy = vi.fn()
    const { rerender } = render(<AllocationControls sim={sim} busy={false} onAllocate={() => {}} onStrategy={onStrategy} onReset={() => {}} />)
    await userEvent.clear(screen.getByLabelText('Blocks'))
    await userEvent.type(screen.getByLabelText('Blocks'), '101')
    expect(screen.getByRole('button', { name: 'Allocate' })).toBeDisabled()
    await userEvent.selectOptions(screen.getByLabelText('Algorithm'), 'worst_fit')
    expect(onStrategy).toHaveBeenCalledWith('worst_fit')
    rerender(<AllocationControls sim={sim} busy onAllocate={() => {}} onStrategy={() => {}} onReset={() => {}} />)
    expect(screen.getByRole('button', { name: 'Reset heap' })).toBeDisabled()
  })
})

describe('StatsPanel', () => {
  it('shows engine numbers formatted per docs/metrics.md, and — when there is no attempt yet', () => {
    const withTips = (ui: React.ReactNode) => render(<TooltipProvider>{ui}</TooltipProvider>)
    withTips(<StatsPanel stats={snap.stats} />)
    expect(screen.getByTestId('stat-Utilization')).toHaveTextContent('19.5%')
    expect(screen.getByTestId('stat-External fragmentation')).toHaveTextContent('18.4%') // 1 - 496/608
    expect(screen.getByTestId('stat-Active allocations')).toHaveTextContent('2')
    expect(screen.getByTestId('stat-Free memory')).toHaveTextContent('608 B')
    const { stats } = snapshot()
    withTips(<StatsPanel stats={{ ...stats, alloc_attempts: 0 }} />)
    expect(screen.getAllByTestId('stat-Allocation success').at(-1)).toHaveTextContent('—')
  })
})
