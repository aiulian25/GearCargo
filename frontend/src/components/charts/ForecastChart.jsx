// F11 — forward 12-month projected-cost bar chart with a monthly-budget line.
// One sequential hue for cost; over-budget months switch to a status colour
// (the "flag"), and the budget is a dashed reference line.
export default function ForecastChart({ buckets, budget, formatCurrency, monthShort, t, ariaLabel }) {
  const W = 340, H = 168, PL = 8, PR = 8, PT = 22, PB = 26
  const n = buckets.length
  if (!n) return null
  const amounts = buckets.map(b => b.projected ?? 0)
  const minVal = Math.min(...amounts, 0)
  const maxVal = Math.max(budget || 0, ...amounts, 1)
  const cellW = (W - PL - PR) / n
  const xAt = (i) => PL + (i + 0.5) * cellW
  const bw = cellW * 0.62
  const yAt = v => PT + (maxVal - v) / (maxVal - minVal) * (H - PT - PB)
  const baseline = yAt(0)
  const budgetY = budget != null ? yAt(budget) : null

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img"
      aria-label={ariaLabel || t('forecast.title')}>
      {minVal < 0 && <line x1={PL} x2={W - PR} y1={baseline} y2={baseline} stroke="var(--color-text-secondary)" />}
      {buckets.map((b, i) => {
        if (b.projected == null) return (
          <text key={b.month} x={xAt(i)} y={H - PB - 4} textAnchor="middle" className="fill-(--color-text-secondary)">
            <title>{monthShort(b.month)} — {t('financial.unavailable')}</title>
            —
          </text>
        )
        const y = Math.min(baseline, yAt(b.projected))
        const h = Math.abs(baseline - yAt(b.projected))
        return (
          <rect key={`b${i}`} x={xAt(i) - bw / 2} y={y} width={bw} height={h} rx="2"
            fill={b.over_budget ? '#ef4444' : 'var(--color-accent)'}
            opacity={b.over_budget ? 0.92 : 0.85}>
            <title>{`${monthShort(b.month)}: ${formatCurrency(b.projected)}${b.over_budget ? ' — ' + t('forecast.overBudget') : ''}`}</title>
          </rect>
        )
      })}
      {budgetY != null && (
        <g>
          <line x1={PL} x2={W - PR} y1={budgetY} y2={budgetY}
            stroke="var(--color-text-secondary)" strokeWidth="1.5" strokeDasharray="4 3" />
          <text x={W - PR} y={PT - 8} textAnchor="end"
            className="fill-(--color-text-secondary)" style={{ fontSize: '12px', fontWeight: 600 }}>
            {t('forecast.budgetLine')} {formatCurrency(budget)}
          </text>
        </g>
      )}
      {buckets.map((b, i) => (i % 2 === 0) && (
        <text key={`t${i}`} x={xAt(i)} y={H - 8} textAnchor="middle"
          className="fill-(--color-text-secondary)" style={{ fontSize: '12px' }}>
          {monthShort(b.month)}
        </text>
      ))}
    </svg>
  )
}
