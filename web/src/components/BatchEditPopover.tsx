import { useState } from 'react'
import { CalendarClock, Pencil, Tag } from 'lucide-react'
import { api, Asset } from '../api'

interface Props {
  selectedAssets: Asset[]
  onDone: (msg: string) => void
  onError: (msg: string) => void
  onClose: () => void
}

type Mode = 'time' | 'rename' | 'tag'

export function BatchEditModal({ selectedAssets, onDone, onError, onClose }: Props) {
  const [mode, setMode] = useState<Mode>('time')
  const [shiftHours, setShiftHours] = useState('0')
  const [shiftMins, setShiftMins] = useState('0')
  const [setDate, setSetDate] = useState('')
  const [renamePattern, setRenamePattern] = useState('Photo_{0n}')
  const [tagInput, setTagInput] = useState('')
  const [saving, setSaving] = useState(false)

  const ids = selectedAssets.map((a) => a.id)

  async function applyTimeShift(offsetMinutes?: number, exactDate?: string) {
    setSaving(true)
    try {
      await api.batchAssets({
        action: 'shift_time',
        assetIds: ids,
        offsetMinutes,
        setDate: exactDate,
      })
      onDone(exactDate ? `Updated date for ${ids.length} item(s)` : `Shifted timestamps for ${ids.length} item(s)`)
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to update timestamps')
    } finally {
      setSaving(false)
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (mode === 'time') {
      if (setDate.trim()) {
        await applyTimeShift(undefined, setDate.trim())
        return
      }
      const totalMins = Math.round((Number(shiftHours) || 0) * 60 + (Number(shiftMins) || 0))
      if (totalMins === 0) {
        onError('Enter a time offset or pick a date')
        return
      }
      await applyTimeShift(totalMins)
      return
    }
    if (mode === 'rename') {
      const pat = renamePattern.trim()
      if (!pat) return
      setSaving(true)
      try {
        await api.batchAssets({ action: 'rename', assetIds: ids, pattern: pat })
        onDone(`Renamed ${ids.length} item(s)`)
      } catch (err) {
        onError(err instanceof Error ? err.message : 'Rename failed')
      } finally {
        setSaving(false)
      }
      return
    }
    if (mode === 'tag') {
      const clean = tagInput.trim()
      if (!clean) return
      setSaving(true)
      try {
        await api.batchAssets({ action: 'tag', assetIds: ids, tag: clean })
        onDone(`Tagged ${ids.length} item(s)`)
      } catch (err) {
        onError(err instanceof Error ? err.message : 'Tagging failed')
      } finally {
        setSaving(false)
      }
    }
  }

  const previewSample = selectedAssets[0]
  const sampleExt = previewSample?.origName.includes('.') ? '.' + previewSample.origName.split('.').pop() : '.jpg'
  const sampleBase = previewSample?.origName.replace(/\.[^.]+$/, '') || 'IMG_0001'
  const previewName = renamePattern
    .trim()
    .replaceAll('{name}', sampleBase)
    .replaceAll('{date}', previewSample ? new Date(previewSample.takenAt).toISOString().slice(0, 10) : '2026-12-08')
    .replaceAll('{0n}', '001')
    .replaceAll('{n}', '1')

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--backdrop)', backdropFilter: 'blur(16px)' }}
    >
      <form onSubmit={handleSubmit} className="glass-strong rounded-3xl p-5 w-full max-w-sm space-y-4 text-xs">
        <div className="flex items-center justify-between">
          <div className="font-semibold text-sm">Batch Edit ({ids.length} selected)</div>
          <button type="button" onClick={onClose} className="btn-plain text-xs">
            Close
          </button>
        </div>

        <div className="flex gap-2 border-b pb-2" style={{ borderColor: 'var(--line-color)' }}>
          {(
            [
              ['time', 'Fix Time', CalendarClock],
              ['rename', 'Rename', Pencil],
              ['tag', 'Bulk Tag', Tag],
            ] as const
          ).map(([k, label, Icon]) => (
            <button
              key={k}
              type="button"
              onClick={() => setMode(k)}
              className={`btn-plain px-2 py-1 inline-flex items-center gap-1.5 ${mode === k ? 'btn-tab-active' : ''}`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        {mode === 'time' && (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                Quick timezone / date shift:
              </div>
              <div className="flex flex-wrap gap-2">
                {[
                  ['-1d', -1440],
                  ['-3h', -180],
                  ['-1h', -60],
                  ['+1h', 60],
                  ['+3h', 180],
                  ['+1d', 1440],
                ].map(([lbl, mins]) => (
                  <button
                    key={lbl}
                    type="button"
                    disabled={saving}
                    onClick={() => void applyTimeShift(Number(mins))}
                    className="btn-plain px-2 py-1 font-mono rounded-md"
                    style={{ background: 'var(--pill-active)' }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 pt-1">
              <label className="space-y-1">
                <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  Shift Hours (±)
                </span>
                <input
                  type="number"
                  value={shiftHours}
                  onChange={(e) => setShiftHours(e.target.value)}
                  className="glass-input w-full px-2.5 py-1.5 text-base sm:text-xs outline-none"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  Shift Minutes (±)
                </span>
                <input
                  type="number"
                  value={shiftMins}
                  onChange={(e) => setShiftMins(e.target.value)}
                  className="glass-input w-full px-2.5 py-1.5 text-base sm:text-xs outline-none"
                />
              </label>
            </div>

            <label className="block space-y-1 pt-1">
              <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                Or set exact date & time (optional):
              </span>
              <input
                type="datetime-local"
                value={setDate}
                onChange={(e) => setSetDate(e.target.value)}
                className="glass-input w-full px-2.5 py-1.5 text-base sm:text-xs outline-none"
              />
            </label>
          </div>
        )}

        {mode === 'rename' && (
          <div className="space-y-2.5">
            <label className="block space-y-1">
              <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                Filename pattern
              </span>
              <input
                autoFocus
                value={renamePattern}
                onChange={(e) => setRenamePattern(e.target.value)}
                placeholder="Vacation_{0n}"
                className="glass-input w-full px-2.5 py-1.5 text-base sm:text-xs outline-none"
              />
            </label>
            <div className="text-[11px] space-y-1" style={{ color: 'var(--text-secondary)' }}>
              <div>
                Tokens: <code className="font-mono">{'{0n}'}</code> (001), <code className="font-mono">{'{n}'}</code> (1),{' '}
                <code className="font-mono">{'{name}'}</code>, <code className="font-mono">{'{date}'}</code>
              </div>
              {previewName && (
                <div>
                  Preview:{' '}
                  <span className="font-mono" style={{ color: 'var(--text-primary)' }}>
                    {previewName}
                    {previewName.includes('.') ? '' : sampleExt}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}

        {mode === 'tag' && (
          <div className="space-y-2">
            <label className="block space-y-1">
              <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                Tags (comma-separated for multiple at once)
              </span>
              <input
                autoFocus
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
                placeholder="vacation, tokyo, raw"
                className="glass-input w-full px-2.5 py-1.5 text-base sm:text-xs outline-none"
              />
            </label>
          </div>
        )}

        <div className="flex justify-end gap-3 pt-2 border-t" style={{ borderColor: 'var(--line-color)' }}>
          <button type="button" onClick={onClose} className="btn-plain py-1">
            Cancel
          </button>
          <button type="submit" disabled={saving} className="btn-plain btn-accent py-1">
            {saving ? 'Applying...' : 'Apply'}
          </button>
        </div>
      </form>
    </div>
  )
}
