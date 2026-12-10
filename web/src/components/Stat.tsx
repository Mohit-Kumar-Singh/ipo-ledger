export function Stat({
  label,
  value,
  note,
  signed,
  inline = false,
}: {
  label: string
  value: number
  note?: string
  // 'Gross profit'/'Your share' can now genuinely go negative (a real
  // loss) — colors green/red by sign instead of the flat neutral ink
  // every other Stat (e.g. 'Total sold', which is never itself a
  // profit/loss figure) still uses.
  signed?: boolean
  // Label and value on one line ("Total sold ₹12,000") instead of stacked.
  inline?: boolean
}) {
  const valueStyle = { color: signed ? (value >= 0 ? 'var(--good)' : 'var(--critical)') : 'var(--ink-primary)' }
  const amount = `₹${Math.round(value).toLocaleString('en-IN')}${note ? ` (${note})` : ''}`
  if (inline) {
    return (
      <p className="whitespace-nowrap">
        <span style={{ color: 'var(--ink-muted)' }}>{label}</span>{' '}
        <span className="font-mono-ipo font-medium" style={valueStyle}>
          {amount}
        </span>
      </p>
    )
  }
  return (
    <div>
      <p style={{ color: 'var(--ink-muted)' }}>{label}</p>
      <p className="font-medium" style={valueStyle}>
        {amount}
      </p>
    </div>
  )
}
