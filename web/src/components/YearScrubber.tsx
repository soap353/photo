import { useMemo } from 'react'
import { Asset } from '../api'

interface Props {
  assets: Asset[]
  onJumpToIndex: (idx: number) => void
}

export function YearScrubber({ assets, onJumpToIndex }: Props) {
  const years = useMemo(() => {
    const seen = new Map<string, number>()
    assets.forEach((a, idx) => {
      const y = a.dateGroup?.slice(-4) || new Date(a.takenAt).getFullYear().toString()
      if (y && !seen.has(y)) {
        seen.set(y, idx)
      }
    })
    return Array.from(seen.entries())
  }, [assets])

  if (years.length === 0) return null

  return (
    <div
      className="hidden md:flex flex-col items-end justify-start gap-1.5 py-2 pl-2 pr-1 select-none shrink-0 sticky top-20 h-fit max-h-[75vh] overflow-y-auto"
      aria-label="Timeline year scrubber"
    >
      {years.map(([year, idx]) => (
        <button
          key={year}
          onClick={() => onJumpToIndex(idx)}
          title={`Jump to ${year}`}
          className="btn-plain group flex items-center gap-1.5 py-0.5 text-[10px] font-mono tabular-nums"
        >
          <span className="opacity-65 group-hover:opacity-100">{year}</span>
          <span className="w-1.5 h-1.5 rounded-full opacity-40 group-hover:opacity-100" style={{ background: 'var(--text-primary)' }} />
        </button>
      ))}
    </div>
  )
}
