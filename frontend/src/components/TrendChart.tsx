import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'

export interface TrendPoint { op: number; Utilization: number; 'External fragmentation': number }

/** Lazy-loaded (Recharts is the largest dependency); data comes from real per-operation engine stats. */
export default function TrendChart({ data }: { data: TrendPoint[] }) {
  return (
              <ResponsiveContainer width="100%" height="100%">
      <LineChart data={data}>
        <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
        <XAxis dataKey="op" stroke="var(--muted)" fontSize={11} />
        <YAxis stroke="var(--muted)" fontSize={11} unit="%" domain={[0, 100]} />
        <Tooltip contentStyle={{ background: 'var(--card)', border: '1px solid var(--border)', fontSize: 12 }} />
        <Legend wrapperStyle={{ fontSize: 12 }} />
        <Line type="monotone" dataKey="Utilization" stroke="var(--primary)" dot={false} strokeWidth={2} isAnimationActive={false} />
        <Line type="monotone" dataKey="External fragmentation" stroke="var(--warning)" strokeDasharray="5 3" dot={false} strokeWidth={2} isAnimationActive={false} />
      </LineChart>
    </ResponsiveContainer>
  )
}
