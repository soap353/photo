import { useEffect, useRef } from 'react'

// Non-passive two-finger pinch-to-zoom on gallery containers so the browser doesn't hijack pinch as page zoom.
export function usePinchGalleryZoom(
  containerRef: React.RefObject<HTMLElement | null>,
  rowHeight: number,
  minRowH: number,
  maxRowH: number,
  onChange?: (next: number) => void,
  enabled = true
) {
  const rowHRef = useRef(rowHeight)
  rowHRef.current = rowHeight
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => {
    const el = containerRef.current
    if (!enabled || !el || !onChangeRef.current) return

    let startDist: number | null = null
    let startH = rowHRef.current
    let pendingH: number | null = null

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        startDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        )
        startH = rowHRef.current
        pendingH = null
      }
    }

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && startDist) {
        e.preventDefault()
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        )
        const ratio = dist / Math.max(1, startDist)
        const next = Math.min(maxRowH, Math.max(minRowH, Math.round(startH * ratio)))
        pendingH = next
        el.style.setProperty('--row-h', `${next}px`)
      }
    }

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        startDist = null
        if (pendingH !== null) {
          const commit = pendingH
          pendingH = null
          onChangeRef.current?.(commit)
        }
      }
    }

    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('touchmove', onTouchMove, { passive: false })
    el.addEventListener('touchend', onTouchEnd)
    el.addEventListener('touchcancel', onTouchEnd)
    return () => {
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('touchend', onTouchEnd)
      el.removeEventListener('touchcancel', onTouchEnd)
    }
  }, [containerRef, minRowH, maxRowH, enabled])
}
