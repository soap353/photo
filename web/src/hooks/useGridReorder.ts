import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Asset } from '../api'

export interface ActiveDrag {
  asset: Asset
  fromIndex: number
  width: number
  height: number
  ar: number
  thumbSrc: string | null
  offsetX: number
  offsetY: number
  startX: number
  startY: number
}

export interface DropLine {
  x: number
  y: number
  height: number
}

interface Options {
  enabled: boolean
  assets: Asset[]
  gridRef: React.RefObject<HTMLDivElement | null>
  onCommitReorder: (fromIndex: number, toIndex: number) => void
}

/**
 * Press-and-hold grid drag-and-drop reordering with:
 * - Slight press-in animation before pickup (~110ms -> 310ms hold)
 * - Lifted floating tile with intact thumbnail & procedural spring-pendulum swing
 * - High-contrast pulsing vertical insertion line between grid tiles
 * - >1000ms hover space-parting that reflows cleanly inside the CSS flex grid (zero off-screen overflow)
 */
export function useGridReorder({ enabled, assets, gridRef, onCommitReorder }: Options) {
  const [pressingId, setPressingId] = useState<string | null>(null)
  const pressingIdRef = useRef<string | null>(null)
  const [activeDrag, setActiveDrag] = useState<ActiveDrag | null>(null)
  const [insertIdx, setInsertIdx] = useState<number | null>(null)
  const [partedSlot, setPartedSlot] = useState<number | null>(null)
  const [dropLine, setDropLine] = useState<DropLine | null>(null)

  const ghostRef = useRef<HTMLDivElement | null>(null)
  const assetsRef = useRef(assets)
  assetsRef.current = assets
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const onCommitRef = useRef(onCommitReorder)
  onCommitRef.current = onCommitReorder

  const pressTimer = useRef<number | null>(null)
  const liftTimer = useRef<number | null>(null)
  const partTimer = useRef<number | null>(null)
  const didReorderDragRef = useRef(false)

  const pendingRef = useRef<{
    asset: Asset
    index: number
    pointerId: number
    pointerType: string
    startX: number
    startY: number
    el: HTMLElement
  } | null>(null)

  const dragRef = useRef<ActiveDrag | null>(null)
  const insertIdxRef = useRef<number | null>(null)
  const partedSlotRef = useRef<number | null>(null)
  const ptrRef = useRef({ x: 0, y: 0, lastX: 0, vx: 0 })
  const swingRef = useRef({ angle: 0, vel: 0, scale: 0.88, scaleVel: 0, raf: 0 as number | null })
  const prevRectsRef = useRef<Map<string, { left: number; top: number }> | null>(null)
  const flipCleanupTimer = useRef<number | null>(null)

  // Snapshot visible tile positions right before a grid reflow (FLIP "First")
  function snapshotTileRects() {
    const grid = gridRef.current
    if (!grid) return
    const map = new Map<string, { left: number; top: number }>()
    const vh = window.innerHeight
    const tiles = grid.querySelectorAll<HTMLElement>('[data-asset-id]')
    for (const el of tiles) {
      const id = el.dataset.assetId
      if (!id) continue
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0 || r.bottom < -200 || r.top > vh + 200) continue
      map.set(id, { left: r.left, top: r.top })
    }
    prevRectsRef.current = map
  }

  // FLIP "Last -> Invert -> Play": smoothly glide tiles into their new positions on reflow
  useLayoutEffect(() => {
    const prev = prevRectsRef.current
    const grid = gridRef.current
    if (!prev || !grid) return
    prevRectsRef.current = null

    const vh = window.innerHeight
    const moved: HTMLElement[] = []
    const tiles = grid.querySelectorAll<HTMLElement>('[data-asset-id]')
    for (const el of tiles) {
      const id = el.dataset.assetId
      if (!id) continue
      const old = prev.get(id)
      if (!old) continue
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0 || r.bottom < -200 || r.top > vh + 200) continue
      const dx = old.left - r.left
      const dy = old.top - r.top
      if (Math.hypot(dx, dy) > 1) {
        el.style.transition = 'none'
        el.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`
        moved.push(el)
      }
    }
    if (moved.length === 0) return

    // Force layout flush so the inverted start position is committed before transitioning to 0
    void grid.offsetHeight
    for (const el of moved) {
      el.style.transition = 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)'
      el.style.transform = 'translate3d(0, 0, 0)'
    }
    if (flipCleanupTimer.current !== null) window.clearTimeout(flipCleanupTimer.current)
    flipCleanupTimer.current = window.setTimeout(() => {
      flipCleanupTimer.current = null
      for (const el of moved) {
        el.style.transition = ''
        el.style.transform = ''
      }
    }, 280)
  }, [partedSlot, assets])

  function clearHoldTimers() {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current)
      pressTimer.current = null
    }
    if (liftTimer.current !== null) {
      window.clearTimeout(liftTimer.current)
      liftTimer.current = null
    }
  }

  function clearPartTimer() {
    if (partTimer.current !== null) {
      window.clearTimeout(partTimer.current)
      partTimer.current = null
    }
  }

  function stopSwingLoop() {
    if (swingRef.current.raf) {
      cancelAnimationFrame(swingRef.current.raf)
      swingRef.current.raf = null
    }
  }

  function computeSlot(clientX: number, clientY: number) {
    const grid = gridRef.current
    const drag = dragRef.current
    if (!grid || !drag) return
    const tiles = Array.from(grid.querySelectorAll<HTMLElement>('[data-reorder-idx]'))
    if (tiles.length === 0) return

    let bestDist = Infinity
    let bestTileIdx = drag.fromIndex
    let bestSide: 'left' | 'right' = 'left'
    let bestRect: DOMRect | null = null

    for (const el of tiles) {
      const idx = Number(el.dataset.reorderIdx)
      if (Number.isNaN(idx)) continue
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) continue
      const cx = r.left + r.width / 2
      const cy = r.top + r.height / 2
      // Weight vertical distance slightly higher so pointer stays on the intended row
      const dist = Math.hypot(clientX - cx, (clientY - cy) * 1.45)
      if (dist < bestDist) {
        bestDist = dist
        bestTileIdx = idx
        bestSide = clientX < cx ? 'left' : 'right'
        bestRect = r
      }
    }

    if (!bestRect) return
    const nextIdx = bestSide === 'left' ? bestTileIdx : bestTileIdx + 1
    const lineX = bestSide === 'left' ? Math.max(4, bestRect.left - 3) : Math.min(window.innerWidth - 6, bestRect.right + 1)
    setDropLine({ x: lineX, y: bestRect.top + 3, height: Math.max(24, bestRect.height - 6) })

    if (insertIdxRef.current !== nextIdx) {
      insertIdxRef.current = nextIdx
      setInsertIdx(nextIdx)
      // Reset 1-second hover space-parting timer whenever target slot changes
      clearPartTimer()
      if (partedSlotRef.current !== null) {
        snapshotTileRects()
        partedSlotRef.current = null
        setPartedSlot(null)
      }
      partTimer.current = window.setTimeout(() => {
        partTimer.current = null
        if (dragRef.current && insertIdxRef.current === nextIdx) {
          snapshotTileRects()
          partedSlotRef.current = nextIdx
          setPartedSlot(nextIdx)
        }
      }, 450)
    }
  }

  function startSwingLoop() {
    stopSwingLoop()
    let lastT = performance.now()
    const tick = (now: number) => {
      const drag = dragRef.current
      if (!drag) {
        swingRef.current.raf = null
        return
      }
      const dt = Math.min(0.032, Math.max(0.004, (now - lastT) / 1000))
      lastT = now

      // Subtle procedural pendulum tilt driven by horizontal drag velocity
      const ptr = ptrRef.current
      const targetAngle = Math.max(-13, Math.min(13, ptr.vx * 0.55))
      ptr.vx *= Math.pow(0.84, dt * 60)

      const s = swingRef.current
      const acc = (targetAngle - s.angle) * 165 - s.vel * 14
      s.vel += acc * dt
      s.angle += s.vel * dt

      // Smoothly pop up from pressed scale (0.88) to lifted scale (1.06)
      const scaleAcc = (1.06 - s.scale) * 260 - s.scaleVel * 22
      s.scaleVel += scaleAcc * dt
      s.scale += s.scaleVel * dt

      const ghost = ghostRef.current
      if (ghost) {
        const gx = ptr.x - drag.offsetX
        const gy = ptr.y - drag.offsetY
        ghost.style.transform = `translate3d(${gx.toFixed(1)}px, ${gy.toFixed(1)}px, 0) scale(${s.scale.toFixed(3)}) rotate(${s.angle.toFixed(2)}deg)`
      }

      // Gentle auto-scroll near top or bottom viewport edges while dragging
      const edge = 72
      if (ptr.y < edge) {
        window.scrollBy(0, -Math.max(4, Math.round((edge - ptr.y) * 0.28)))
      } else if (ptr.y > window.innerHeight - edge) {
        window.scrollBy(0, Math.max(4, Math.round((ptr.y - (window.innerHeight - edge)) * 0.28)))
      }

      swingRef.current.raf = requestAnimationFrame(tick)
    }
    swingRef.current.raf = requestAnimationFrame(tick)
  }

  function liftPending(curX: number, curY: number) {
    const p = pendingRef.current
    if (!p || dragRef.current) return
    clearHoldTimers()
    const { asset, index, el, startX, startY } = p
    const rect = el.getBoundingClientRect()
    const isPressed = pressingIdRef.current === asset.id
    const scaleFix = isPressed ? 0.88 : 1
    const img = el.querySelector('img')
    const thumbSrc = img?.currentSrc || img?.src || null
    const ar = asset.width > 0 && asset.height > 0 ? Math.max(0.55, Math.min(2.6, asset.width / asset.height)) : 1.333
    const drag: ActiveDrag = {
      asset,
      fromIndex: index,
      width: rect.width / scaleFix,
      height: rect.height / scaleFix,
      ar,
      thumbSrc,
      offsetX: (startX - rect.left) / scaleFix,
      offsetY: (startY - rect.top) / scaleFix,
      startX: curX,
      startY: curY,
    }
    didReorderDragRef.current = true
    dragRef.current = drag
    ptrRef.current = { x: curX, y: curY, lastX: curX, vx: 0 }
    swingRef.current = { angle: 0, vel: 0, scale: scaleFix, scaleVel: 0, raf: null }
    pressingIdRef.current = null
    setPressingId(null)
    setActiveDrag(drag)
    if (p.pointerType !== 'mouse' && typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate(14)
      } catch {
        // ignore
      }
    }
    computeSlot(curX, curY)
    startSwingLoop()
  }

  function finishDrag(commit: boolean) {
    clearHoldTimers()
    clearPartTimer()
    stopSwingLoop()
    pendingRef.current = null
    pressingIdRef.current = null
    setPressingId(null)

    const drag = dragRef.current
    const target = insertIdxRef.current
    if (partedSlotRef.current !== null || (commit && drag && target !== null)) {
      snapshotTileRects()
    }
    dragRef.current = null
    insertIdxRef.current = null
    partedSlotRef.current = null
    setActiveDrag(null)
    setInsertIdx(null)
    setPartedSlot(null)
    setDropLine(null)

    if (commit && drag && target !== null) {
      // Compute final index after removing fromIndex
      let toIndex = target > drag.fromIndex ? target - 1 : target
      toIndex = Math.max(0, Math.min(assetsRef.current.length - 1, toIndex))
      if (toIndex !== drag.fromIndex) {
        onCommitRef.current(drag.fromIndex, toIndex)
      }
    }
  }

  useEffect(() => {
    if (!enabled) {
      finishDrag(false)
      return
    }
    const onPointerMove = (e: PointerEvent) => {
      if (pendingRef.current && !dragRef.current) {
        const dist = Math.hypot(e.clientX - pendingRef.current.startX, e.clientY - pendingRef.current.startY)
        if (pendingRef.current.pointerType === 'mouse' && dist > 6) {
          liftPending(e.clientX, e.clientY)
          return
        }
        if (dist > 9) {
          clearHoldTimers()
          pendingRef.current = null
          pressingIdRef.current = null
          setPressingId(null)
        }
        return
      }
      if (!dragRef.current) return
      const dx = e.clientX - ptrRef.current.lastX
      ptrRef.current.lastX = e.clientX
      ptrRef.current.x = e.clientX
      ptrRef.current.y = e.clientY
      ptrRef.current.vx = ptrRef.current.vx * 0.55 + dx * 0.45
      computeSlot(e.clientX, e.clientY)
    }

    const onPointerUp = () => {
      if (dragRef.current) {
        finishDrag(true)
        // Suppress the trailing click event after a drag drop
        window.setTimeout(() => {
          didReorderDragRef.current = false
        }, 60)
      } else if (pendingRef.current) {
        clearHoldTimers()
        pendingRef.current = null
        setPressingId(null)
      }
    }

    const onPointerCancel = () => {
      // On mobile browsers, pointercancel can fire during scroll handoff; if already lifted, keep dragging via touchmove/touchend
      if (dragRef.current) return
      if (pendingRef.current) {
        clearHoldTimers()
        pendingRef.current = null
        setPressingId(null)
      }
    }

    const onTouchMove = (e: TouchEvent) => {
      if (!dragRef.current || e.touches.length === 0) return
      e.preventDefault()
      const t = e.touches[0]
      const dx = t.clientX - ptrRef.current.lastX
      ptrRef.current.lastX = t.clientX
      ptrRef.current.x = t.clientX
      ptrRef.current.y = t.clientY
      ptrRef.current.vx = ptrRef.current.vx * 0.55 + dx * 0.45
      computeSlot(t.clientX, t.clientY)
    }

    const onTouchEnd = () => {
      if (dragRef.current) {
        finishDrag(true)
        window.setTimeout(() => {
          didReorderDragRef.current = false
        }, 60)
      } else if (pendingRef.current) {
        clearHoldTimers()
        pendingRef.current = null
        setPressingId(null)
      }
    }

    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('touchmove', onTouchMove, { passive: false })
    window.addEventListener('touchend', onTouchEnd)
    window.addEventListener('touchcancel', onTouchEnd)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('touchmove', onTouchMove)
      window.removeEventListener('touchend', onTouchEnd)
      window.removeEventListener('touchcancel', onTouchEnd)
    }
  }, [enabled])

  useEffect(() => {
    return () => {
      clearHoldTimers()
      clearPartTimer()
      stopSwingLoop()
      if (flipCleanupTimer.current !== null) window.clearTimeout(flipCleanupTimer.current)
    }
  }, [])

  function handleTilePointerDown(e: React.PointerEvent<HTMLElement>, asset: Asset, index: number) {
    if (!enabledRef.current || e.button !== 0 || !e.isPrimary) return
    const el = e.currentTarget
    const startX = e.clientX
    const startY = e.clientY
    clearHoldTimers()
    pendingRef.current = { asset, index, pointerId: e.pointerId, pointerType: e.pointerType || 'mouse', startX, startY, el }

    // Phase 1: immediate tactile press-in animation (pushed into the screen)
    pressTimer.current = window.setTimeout(() => {
      pressTimer.current = null
      if (pendingRef.current?.asset.id === asset.id) {
        pressingIdRef.current = asset.id
        setPressingId(asset.id)
      }
    }, 20)

    // Phase 2: lift up over all other items (snappy 180ms total hold, or instant on mouse drag)
    liftTimer.current = window.setTimeout(() => {
      liftTimer.current = null
      if (pendingRef.current?.asset.id === asset.id) {
        liftPending(startX, startY)
      }
    }, 180)
  }

  return {
    pressingId,
    activeDrag,
    insertIdx,
    partedSlot,
    dropLine,
    ghostRef,
    didReorderDragRef,
    handleTilePointerDown,
  }
}
