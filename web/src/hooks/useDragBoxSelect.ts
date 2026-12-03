import { useEffect, useRef } from 'react'

interface Options {
  enabled: boolean
  containerRef: React.RefObject<HTMLElement | null>
  selectedIds: Set<string>
  onSelectionChange: (next: Set<string>) => void
}

// Mobile touch-hold + drag 2-corner invisible box multiselect with exponential edge auto-scroll.
export function useDragBoxSelect({ enabled, containerRef, selectedIds, onSelectionChange }: Options) {
  const selectedRef = useRef(selectedIds)
  selectedRef.current = selectedIds
  const onChangeRef = useRef(onSelectionChange)
  onChangeRef.current = onSelectionChange

  useEffect(() => {
    const el = containerRef.current
    if (!enabled || !el) return

    let holdTimer: number | null = null
    let active = false
    let startX = 0
    let startDocY = 0
    let curX = 0
    let curClientY = 0
    let baseSet = new Set<string>()
    let rafId = 0

    const updateSelection = () => {
      const curDocY = curClientY + window.scrollY
      const minX = Math.min(startX, curX)
      const maxX = Math.max(startX, curX)
      const minY = Math.min(startDocY, curDocY)
      const maxY = Math.max(startDocY, curDocY)

      const next = new Set(baseSet)
      const tiles = el.querySelectorAll<HTMLElement>('[data-asset-id]')
      const sy = window.scrollY
      for (const tile of tiles) {
        const id = tile.dataset.assetId
        if (!id) continue
        const r = tile.getBoundingClientRect()
        const tLeft = r.left
        const tRight = r.right
        const tTop = r.top + sy
        const tBottom = r.bottom + sy
        if (tRight >= minX && tLeft <= maxX && tBottom >= minY && tTop <= maxY) {
          next.add(id)
        }
      }
      onChangeRef.current(next)
    }

    const scrollTick = () => {
      if (!active) return
      const vh = window.innerHeight
      const bottomZone = 140
      const topZone = 100
      let delta = 0
      const distBottom = vh - curClientY
      if (distBottom < bottomZone) {
        const depth = Math.max(0, Math.min(1, (bottomZone - distBottom) / bottomZone))
        delta = Math.pow(depth, 2.4) * 28
      } else if (curClientY < topZone) {
        const depth = Math.max(0, Math.min(1, (topZone - curClientY) / topZone))
        delta = -Math.pow(depth, 2.4) * 24
      }
      if (Math.abs(delta) >= 0.5) {
        window.scrollBy(0, delta)
        updateSelection()
      }
      rafId = requestAnimationFrame(scrollTick)
    }

    const cancelHold = () => {
      if (holdTimer !== null) {
        window.clearTimeout(holdTimer)
        holdTimer = null
      }
    }

    const stopDrag = () => {
      cancelHold()
      active = false
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
    }

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        stopDrag()
        return
      }
      const t = e.touches[0]
      startX = t.clientX
      startDocY = t.clientY + window.scrollY
      curX = t.clientX
      curClientY = t.clientY
      cancelHold()
      holdTimer = window.setTimeout(() => {
        holdTimer = null
        active = true
        baseSet = new Set(selectedRef.current)
        updateSelection()
        rafId = requestAnimationFrame(scrollTick)
      }, 180)
    }

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        stopDrag()
        return
      }
      const t = e.touches[0]
      if (!active) {
        if (Math.hypot(t.clientX - startX, t.clientY + window.scrollY - startDocY) > 12) {
          cancelHold()
        }
        return
      }
      e.preventDefault()
      curX = t.clientX
      curClientY = t.clientY
      updateSelection()
    }

    const onTouchEnd = () => {
      stopDrag()
    }

    el.addEventListener('touchstart', onTouchStart, { passive: true })
    window.addEventListener('touchmove', onTouchMove, { passive: false })
    window.addEventListener('touchend', onTouchEnd)
    window.addEventListener('touchcancel', onTouchEnd)
    return () => {
      stopDrag()
      el.removeEventListener('touchstart', onTouchStart)
      window.removeEventListener('touchmove', onTouchMove)
      window.removeEventListener('touchend', onTouchEnd)
      window.removeEventListener('touchcancel', onTouchEnd)
    }
  }, [enabled, containerRef])
}
