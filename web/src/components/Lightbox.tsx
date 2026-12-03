import { useEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  FolderPlus,
  Heart,
  Info,
  Tag,
  Trash2,
  X,
} from 'lucide-react'
import { Album, api, Asset, formatBytes, formatDuration, onFirstVideoFrame } from '../api'

export interface OriginRect {
  left: number
  top: number
  width: number
  height: number
}

interface Props {
  assets: Asset[]
  index: number
  albums: Album[]
  originRect?: OriginRect | null
  onClose: () => void
  onIndexChange: (i: number) => void
  onAssetUpdated: (a: Asset) => void
  onAssetDeleted: (id: string) => void
  onToast: (msg: string) => void
}

export function Lightbox({
  assets,
  index,
  albums,
  originRect,
  onClose,
  onIndexChange,
  onAssetUpdated,
  onAssetDeleted,
  onToast,
}: Props) {
  const asset = assets[index]
  const [showInfo, setShowInfo] = useState(false)
  const [uiHidden, setUiHidden] = useState(false)
  const [showAllMeta, setShowAllMeta] = useState(false)
  const [playLive, setPlayLive] = useState(false)
  const [videoFallback, setVideoFallback] = useState(false)
  const [videoReady, setVideoReady] = useState(false)
  const [imgFallback, setImgFallback] = useState(false)
  const [tagInput, setTagInput] = useState('')
  const [showAlbums, setShowAlbums] = useState(false)
  const [touchStartX, setTouchStartX] = useState<number | null>(null)

  // Image scroll-to-zoom & drag-pan / physical carousel swipe state
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [swipeDx, setSwipeDx] = useState(0)
  const [animTarget, setAnimTarget] = useState<{ dx: number; nextIndex: number | null } | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const dragOrigin = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  const swipeOrigin = useRef<{ x: number; t: number; active: boolean } | null>(null)
  const touchStartTime = useRef(0)
  const pinchOrigin = useRef<{
    dist: number
    zoom: number
    midX: number
    midY: number
    panX: number
    panY: number
    cx: number
    cy: number
  } | null>(null)
  const touchPanOrigin = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  const lastTapRef = useRef(0)
  const didDrag = useRef(false)
  const [flyStyle, setFlyStyle] = useState<{ transform: string; opacity: number } | null>(() => {
    if (!originRect) return null
    const dx = originRect.left + originRect.width / 2 - window.innerWidth / 2
    const dy = originRect.top + originRect.height / 2 - window.innerHeight / 2
    const scale = Math.max(0.15, Math.min(0.85, originRect.width / Math.max(1, window.innerWidth * 0.85)))
    return { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`, opacity: 0.45 }
  })
  const [flyingIn, setFlyingIn] = useState(Boolean(originRect))

  useEffect(() => {
    if (!originRect) return
    let r2 = 0
    const r1 = requestAnimationFrame(() => {
      r2 = requestAnimationFrame(() => {
        setFlyStyle({ transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 })
      })
    })
    const t = window.setTimeout(() => {
      setFlyStyle(null)
      setFlyingIn(false)
    }, 230)
    return () => {
      cancelAnimationFrame(r1)
      cancelAnimationFrame(r2)
      window.clearTimeout(t)
    }
  }, [])

  // Preload next/previous 2 images asynchronously so swiping is instant
  useEffect(() => {
    const offsets = [1, 2, -1, -2]
    const imgs: HTMLImageElement[] = []
    for (const off of offsets) {
      const a = assets[index + off]
      if (a && a.kind === 'image') {
        const im = new Image()
        im.decoding = 'async'
        im.src = `/api/assets/${a.id}/file`
        imgs.push(im)
      }
    }
    return () => {
      imgs.length = 0
    }
  }, [index, assets])
  const animTimer = useRef<number | null>(null)
  const wheelSwipeLock = useRef(0)

  const SLIDE_GAP = 24

  function getSlideStep() {
    return (stageRef.current?.clientWidth || window.innerWidth) + SLIDE_GAP
  }

  function flushPendingAnimation(): number {
    if (animTimer.current !== null) {
      window.clearTimeout(animTimer.current)
      animTimer.current = null
    }
    if (animTarget) {
      const committed = animTarget.nextIndex
      setAnimTarget(null)
      setSwipeDx(0)
      if (committed !== null) {
        onIndexChange(committed)
        return committed
      }
    }
    return index
  }

  function animateTo(nextIndex: number | null, baseIndex = index) {
    if (animTimer.current !== null) {
      window.clearTimeout(animTimer.current)
      animTimer.current = null
    }
    const step = getSlideStep()
    const targetDx = nextIndex === null ? 0 : nextIndex > baseIndex ? -step : step
    setAnimTarget({ dx: targetDx, nextIndex })
    setSwipeDx(targetDx)
    animTimer.current = window.setTimeout(() => {
      animTimer.current = null
      setAnimTarget(null)
      setSwipeDx(0)
      if (nextIndex !== null) {
        onIndexChange(nextIndex)
      }
    }, 190)
  }

  const activeVideoRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    setPlayLive(false)
    setVideoFallback(false)
    setVideoReady(false)
    setImgFallback(false)
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setShowAllMeta(false)
  }, [index])

  useEffect(() => {
    const v = activeVideoRef.current
    if (!v) return
    setVideoReady(false)
    return onFirstVideoFrame(v, () => setVideoReady(true))
  }, [index, videoFallback, playLive])

  useEffect(() => {
    return () => {
      if (animTimer.current !== null) window.clearTimeout(animTimer.current)
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      if (e.key === 'ArrowRight') {
        const cur = flushPendingAnimation()
        if (cur < assets.length - 1) animateTo(cur + 1, cur)
      }
      if (e.key === 'ArrowLeft') {
        const cur = flushPendingAnimation()
        if (cur > 0) animateTo(cur - 1, cur)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [index, assets.length, animTarget, onClose, onIndexChange])

  if (!asset) return null

  function handleImageWheel(e: React.WheelEvent) {
    // Trackpad horizontal two-finger swipe to move between photos in sequence
    if (zoom <= 1 && Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 28) {
      const now = Date.now()
      if (now - wheelSwipeLock.current > 120) {
        wheelSwipeLock.current = now
        const cur = flushPendingAnimation()
        if (e.deltaX > 0 && cur < assets.length - 1) animateTo(cur + 1, cur)
        if (e.deltaX < 0 && cur > 0) animateTo(cur - 1, cur)
      }
      return
    }
    if (asset.kind !== 'image' || playLive) return
    e.preventDefault()
    const delta = e.deltaY < 0 ? 0.25 : -0.25
    setZoom((prev) => {
      const next = Math.min(8, Math.max(1, Number((prev + delta).toFixed(2))))
      if (next === 1) setPan({ x: 0, y: 0 })
      return next
    })
  }

  function applyDragResistance(rawDx: number): number {
    if ((rawDx > 0 && index === 0) || (rawDx < 0 && index === assets.length - 1)) {
      return rawDx * 0.25
    }
    return rawDx
  }

  function handleMouseDown(e: React.MouseEvent) {
    if (animTarget) flushPendingAnimation()
    didDrag.current = false
    if (zoom > 1) {
      e.preventDefault()
      dragOrigin.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y }
      return
    }
    if ((e.target as HTMLElement).tagName === 'VIDEO') return
    swipeOrigin.current = { x: e.clientX, t: Date.now(), active: true }
  }

  function handleMouseMove(e: React.MouseEvent) {
    if (dragOrigin.current) {
      didDrag.current = true
      setPan({
        x: dragOrigin.current.panX + (e.clientX - dragOrigin.current.x),
        y: dragOrigin.current.panY + (e.clientY - dragOrigin.current.y),
      })
      return
    }
    if (swipeOrigin.current?.active) {
      const rawDx = e.clientX - swipeOrigin.current.x
      if (Math.abs(rawDx) > 5) didDrag.current = true
      setSwipeDx(applyDragResistance(rawDx))
    }
  }

  function finishSwipe(rawDx: number, elapsedMs: number) {
    const step = getSlideStep()
    const velocity = Math.abs(rawDx) / Math.max(1, elapsedMs)
    const threshold = Math.min(120, step * 0.22)
    const shouldAdvance = Math.abs(rawDx) > threshold || (velocity > 0.35 && Math.abs(rawDx) > 20)
    if (shouldAdvance && rawDx < 0 && index < assets.length - 1) {
      animateTo(index + 1)
    } else if (shouldAdvance && rawDx > 0 && index > 0) {
      animateTo(index - 1)
    } else if (swipeDx !== 0) {
      animateTo(null)
    }
  }

  function handleMouseUp(e: React.MouseEvent) {
    dragOrigin.current = null
    if (swipeOrigin.current?.active) {
      const rawDx = e.clientX - swipeOrigin.current.x
      const elapsed = Date.now() - swipeOrigin.current.t
      swipeOrigin.current = null
      finishSwipe(rawDx, elapsed)
    }
  }

  async function toggleFavorite() {
    try {
      const updated = await api.patchAsset(asset.id, { isFavorite: !asset.isFavorite })
      onAssetUpdated(updated)
    } catch (e) {
      onToast(e instanceof Error ? e.message : 'Failed to update favorite')
    }
  }

  async function addTag(e: React.FormEvent) {
    e.preventDefault()
    const clean = tagInput.trim()
    if (!clean) return
    const next = Array.from(new Set([...(asset.tags || []), clean]))
    try {
      const updated = await api.patchAsset(asset.id, { tags: next })
      onAssetUpdated(updated)
      setTagInput('')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to add tag')
    }
  }

  async function removeTag(t: string) {
    const next = (asset.tags || []).filter((x) => x !== t)
    try {
      const updated = await api.patchAsset(asset.id, { tags: next })
      onAssetUpdated(updated)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to remove tag')
    }
  }

  async function addToAlbum(albumId: string, albumName: string) {
    try {
      await api.addAlbumAssets(albumId, [asset.id])
      setShowAlbums(false)
      onToast(`Added to "${albumName}"`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to add to album')
    }
  }

  async function deleteAsset() {
    if (!confirm(`Move "${asset.origName}" to Trash?`)) return
    try {
      await api.deleteAsset(asset.id)
      onAssetDeleted(asset.id)
      onToast('Moved to Trash')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Delete failed')
    }
  }

  const metaEntries = Object.entries(asset.exif || {}).sort(([a], [b]) => a.localeCompare(b))

  // Returns true if a click on an object-contain <img>/<video> landed in the empty letterbox area outside the rendered media
  function isClickOutsideRenderedMedia(
    e: React.MouseEvent<HTMLElement>,
    mediaW: number,
    mediaH: number,
    ignoreBottomPx = 0
  ): boolean {
    if (!mediaW || !mediaH) return true
    const rect = e.currentTarget.getBoundingClientRect()
    const y = e.clientY - rect.top
    if (ignoreBottomPx > 0 && y >= rect.height - ignoreBottomPx) return false
    const natAR = mediaW / mediaH
    const boxAR = rect.width / rect.height
    let drawW = rect.width
    let drawH = rect.height
    if (natAR > boxAR) {
      drawH = rect.width / natAR
    } else {
      drawW = rect.height * natAR
    }
    const padX = (rect.width - drawW) / 2
    const padY = (rect.height - drawH) / 2
    const x = e.clientX - rect.left
    return x < padX || x > rect.width - padX || y < padY || y > rect.height - padY
  }

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col"
      style={{ background: 'var(--backdrop)', backdropFilter: 'blur(24px)' }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onTouchStart={(e) => {
        if (animTarget) flushPendingAnimation()
        if (e.touches.length === 2 && asset.kind === 'image' && !playLive) {
          const t0 = e.touches[0]
          const t1 = e.touches[1]
          const dist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY)
          const rect = stageRef.current?.getBoundingClientRect()
          const cx = rect ? rect.left + rect.width / 2 : window.innerWidth / 2
          const cy = rect ? rect.top + rect.height / 2 : window.innerHeight / 2
          pinchOrigin.current = {
            dist: Math.max(1, dist),
            zoom,
            midX: (t0.clientX + t1.clientX) / 2,
            midY: (t0.clientY + t1.clientY) / 2,
            panX: pan.x,
            panY: pan.y,
            cx,
            cy,
          }
          touchPanOrigin.current = null
          setTouchStartX(null)
          setSwipeDx(0)
          return
        }
        if (e.touches.length === 1) {
          didDrag.current = false
          if (zoom > 1) {
            touchPanOrigin.current = {
              x: e.touches[0].clientX,
              y: e.touches[0].clientY,
              panX: pan.x,
              panY: pan.y,
            }
          } else {
            setTouchStartX(e.touches[0].clientX)
            touchStartTime.current = Date.now()
          }
        }
      }}
      onTouchMove={(e) => {
        if (e.touches.length === 2 && pinchOrigin.current && asset.kind === 'image' && !playLive) {
          const t0 = e.touches[0]
          const t1 = e.touches[1]
          const dist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY)
          const midX = (t0.clientX + t1.clientX) / 2
          const midY = (t0.clientY + t1.clientY) / 2
          const orig = pinchOrigin.current
          const nextZoom = Math.min(8, Math.max(1, orig.zoom * (dist / orig.dist)))
          if (nextZoom <= 1.01) {
            setZoom(1)
            setPan({ x: 0, y: 0 })
          } else {
            const scaleFactor = nextZoom / orig.zoom
            const relX = orig.midX - orig.cx
            const relY = orig.midY - orig.cy
            const nextPanX = orig.panX * scaleFactor + relX * (1 - scaleFactor) + (midX - orig.midX)
            const nextPanY = orig.panY * scaleFactor + relY * (1 - scaleFactor) + (midY - orig.midY)
            setZoom(nextZoom)
            setPan({ x: nextPanX, y: nextPanY })
          }
          return
        }
        if (e.touches.length === 1 && zoom > 1 && touchPanOrigin.current) {
          const dx = e.touches[0].clientX - touchPanOrigin.current.x
          const dy = e.touches[0].clientY - touchPanOrigin.current.y
          if (Math.abs(dx) > 4 || Math.abs(dy) > 4) didDrag.current = true
          setPan({
            x: touchPanOrigin.current.panX + dx,
            y: touchPanOrigin.current.panY + dy,
          })
          return
        }
        if (touchStartX !== null && e.touches.length === 1 && zoom <= 1) {
          const rawDx = e.touches[0].clientX - touchStartX
          if (Math.abs(rawDx) > 5) didDrag.current = true
          setSwipeDx(applyDragResistance(rawDx))
        }
      }}
      onTouchEnd={(e) => {
        if (pinchOrigin.current) {
          if (e.touches.length < 2) pinchOrigin.current = null
          return
        }
        touchPanOrigin.current = null
        if (!didDrag.current && e.changedTouches.length === 1 && asset.kind === 'image' && !playLive) {
          const now = Date.now()
          if (now - lastTapRef.current < 280) {
            lastTapRef.current = 0
            if (zoom > 1) {
              setZoom(1)
              setPan({ x: 0, y: 0 })
            } else {
              setZoom(2.5)
            }
            setTouchStartX(null)
            return
          }
          lastTapRef.current = now
        }
        if (touchStartX === null || zoom > 1) {
          setTouchStartX(null)
          if (swipeDx !== 0) animateTo(null)
          return
        }
        const rawDx = e.changedTouches[0].clientX - touchStartX
        const elapsed = Date.now() - touchStartTime.current
        setTouchStartX(null)
        finishSwipe(rawDx, elapsed)
      }}
    >
      {/* Top Controls (Floating over edge-to-edge stage; fades out when item is clicked) */}
      <div
        className="absolute top-0 inset-x-0 flex items-center justify-between gap-2 px-3 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:p-4 z-20 transition-opacity duration-200 pointer-events-none"
        style={{ opacity: uiHidden ? 0 : 1 }}
      >
        <div
          className="glass-strong px-3 py-2 flex items-center gap-2.5 min-w-0"
          style={{ pointerEvents: uiHidden ? 'none' : 'auto' }}
        >
          <span className="text-xs font-medium truncate max-w-[170px] sm:max-w-xs">{asset.origName}</span>
          <span className="text-[11px] hidden sm:inline" style={{ color: 'var(--text-secondary)' }}>
            {asset.dateGroup}
          </span>
          {zoom > 1 && (
            <button
              onClick={() => {
                setZoom(1)
                setPan({ x: 0, y: 0 })
              }}
              className="btn-plain btn-accent text-[11px] font-mono shrink-0"
            >
              {Math.round(zoom * 100)}%
            </button>
          )}
        </div>

        {/* Desktop full toolbar */}
        <div
          className="hidden sm:flex glass-strong px-3 py-2 items-center gap-3.5"
          style={{ pointerEvents: uiHidden ? 'none' : 'auto' }}
        >
          <button onClick={toggleFavorite} title="Favorite" className="btn-plain p-1">
            <Heart
              className="w-4 h-4"
              fill={asset.isFavorite ? '#fb7185' : 'none'}
              color={asset.isFavorite ? '#fb7185' : 'currentColor'}
            />
          </button>
          <button onClick={() => setShowAlbums((v) => !v)} title="Add to Album" className="btn-plain p-1">
            <FolderPlus className="w-4 h-4" />
          </button>
          <a href={`/api/assets/${asset.id}/file?download=1`} title="Download Original" className="btn-plain p-1 inline-flex">
            <Download className="w-4 h-4" />
          </a>
          <button
            onClick={() => setShowInfo((v) => !v)}
            title="Details & Metadata"
            className={`btn-plain p-1 ${showInfo ? 'btn-accent' : ''}`}
          >
            <Info className="w-4 h-4" />
          </button>
          <button onClick={deleteAsset} title="Move to Trash" className="btn-plain btn-danger p-1">
            <Trash2 className="w-4 h-4" />
          </button>
          <button onClick={onClose} title="Close (Esc)" className="btn-plain p-1">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mobile minimal top controls */}
        <div
          className="flex sm:hidden glass-strong px-3 py-2 items-center gap-4 shrink-0"
          style={{ pointerEvents: uiHidden ? 'none' : 'auto' }}
        >
          <button
            onClick={() => setShowInfo((v) => !v)}
            title="Details & Metadata"
            className={`btn-plain p-1 ${showInfo ? 'btn-accent' : ''}`}
          >
            <Info className="w-4 h-4" />
          </button>
          <button onClick={onClose} title="Close" className="btn-plain p-1">
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Add-to-Album Popover */}
      {showAlbums && (
        <div className="absolute right-4 top-20 z-30 glass-strong p-3 w-64 space-y-1.5">
          <div className="text-xs font-semibold px-2 py-1">Add to Album</div>
          {albums.length === 0 ? (
            <div className="text-xs px-2 py-2" style={{ color: 'var(--text-secondary)' }}>
              No albums yet. Create one in the Albums tab.
            </div>
          ) : (
            albums.map((al) => (
              <button
                key={al.id}
                onClick={() => addToAlbum(al.id, al.name)}
                className="btn-plain w-full text-left px-2 py-1.5 text-xs flex items-center justify-between"
              >
                <span className="truncate">{al.name}</span>
                {al.isLocked && <span className="text-[10px] opacity-70">🔒</span>}
              </button>
            ))
          )}
        </div>
      )}

      {/* Main Media Stage (edge-to-edge, zero side padding) + Details Drawer */}
      <div
        className="flex-1 flex min-h-0 relative p-0"
        onClick={(e) => {
          if (e.target === e.currentTarget && zoom <= 1) onClose()
        }}
      >
        <div
          ref={stageRef}
          className="flex-1 relative flex items-center justify-center min-w-0 min-h-0 overflow-hidden touch-none"
          onClick={(e) => {
            if (e.target === e.currentTarget && zoom <= 1 && !didDrag.current) onClose()
          }}
          onWheel={handleImageWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
          onDoubleClick={() => {
            if (asset.kind !== 'image') return
            if (zoom > 1) {
              setZoom(1)
              setPan({ x: 0, y: 0 })
            } else {
              setZoom(2.5)
            }
          }}
        >
          {index > 0 && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                const cur = flushPendingAnimation()
                if (cur > 0) animateTo(cur - 1, cur)
              }}
              className="btn-plain hidden sm:flex absolute left-2 z-10 p-2 transition-opacity duration-200"
              style={{ opacity: uiHidden ? 0 : 1, pointerEvents: uiHidden ? 'none' : 'auto' }}
            >
              <ChevronLeft className="w-6 h-6" />
            </button>
          )}

          <div
            className="relative w-full h-full"
            style={{
              transform: flyStyle ? flyStyle.transform : zoom > 1 ? 'none' : `translate3d(${swipeDx}px, 0, 0)`,
              opacity: flyStyle ? flyStyle.opacity : 1,
              transition: flyingIn
                ? 'transform 200ms cubic-bezier(0.2, 0.9, 0.2, 1), opacity 180ms ease-out'
                : animTarget
                  ? 'transform 190ms cubic-bezier(0.22, 1, 0.36, 1)'
                  : 'none',
              willChange: flyingIn || animTarget || swipeDx !== 0 ? 'transform' : undefined,
            }}
          >
            {([-1, 0, 1] as const).map((offset) => {
              const slideAsset = assets[index + offset]
              if (!slideAsset) return null
              const isCurrent = offset === 0
              return (
                <div
                  key={slideAsset.id}
                  className="absolute inset-0 flex items-center justify-center"
                  style={{
                    transform:
                      offset === 0
                        ? 'translate3d(0, 0, 0)'
                        : `translate3d(calc(${offset * 100}% + ${offset * SLIDE_GAP}px), 0, 0)`,
                  }}
                  onClick={(e) => {
                    if (isCurrent && e.target === e.currentTarget && zoom <= 1 && !didDrag.current) onClose()
                  }}
                >
                  {slideAsset.kind === 'video' ? (
                    isCurrent ? (
                      <div
                        className="relative w-full h-full flex items-center justify-center"
                        onClick={(e) => {
                          if (e.target === e.currentTarget && zoom <= 1 && !didDrag.current) onClose()
                        }}
                      >
                        {slideAsset.hasThumb && (
                          <img
                            src={`/api/assets/${slideAsset.id}/thumb?size=md`}
                            alt={slideAsset.origName}
                            className="w-full h-full object-contain select-none pointer-events-none"
                          />
                        )}
                        <video
                          ref={activeVideoRef}
                          key={`${slideAsset.id}-${videoFallback ? 'stream' : 'raw'}`}
                          src={videoFallback ? `/api/assets/${slideAsset.id}/stream` : `/api/assets/${slideAsset.id}/file`}
                          controls
                          autoPlay
                          playsInline
                          onClick={(e) => {
                            if (didDrag.current) return
                            const rect = e.currentTarget.getBoundingClientRect()
                            const y = e.clientY - rect.top
                            if (y >= rect.height - 56) return
                            if (
                              zoom <= 1 &&
                              isClickOutsideRenderedMedia(e, e.currentTarget.videoWidth || slideAsset.width, e.currentTarget.videoHeight || slideAsset.height, 56)
                            ) {
                              e.preventDefault()
                              onClose()
                            } else {
                              setUiHidden((v) => !v)
                            }
                          }}
                          onError={() => {
                            if (!videoFallback) setVideoFallback(true)
                          }}
                          className="absolute inset-0 w-full h-full object-contain outline-none"
                          style={{
                            opacity: videoReady || !slideAsset.hasThumb ? 1 : 0,
                            transition: 'opacity 140ms ease-out',
                          }}
                        />
                      </div>
                    ) : slideAsset.hasThumb ? (
                      <img
                        src={`/api/assets/${slideAsset.id}/thumb?size=md`}
                        alt={slideAsset.origName}
                        className="w-full h-full object-contain select-none pointer-events-none"
                      />
                    ) : (
                      <video
                        src={`/api/assets/${slideAsset.id}/file`}
                        preload="metadata"
                        muted
                        playsInline
                        className="w-full h-full object-contain outline-none pointer-events-none"
                      />
                    )
                  ) : isCurrent && playLive && slideAsset.liveVideoId ? (
                    <div
                      className="relative w-full h-full flex items-center justify-center"
                      onClick={(e) => {
                        if (e.target === e.currentTarget && zoom <= 1 && !didDrag.current) onClose()
                      }}
                    >
                      <img
                        src={`/api/assets/${slideAsset.id}/file`}
                        alt={slideAsset.origName}
                        className="w-full h-full object-contain select-none pointer-events-none"
                      />
                      <video
                        ref={activeVideoRef}
                        key={slideAsset.liveVideoId}
                        src={`/api/assets/${slideAsset.liveVideoId}/file`}
                        autoPlay
                        loop
                        playsInline
                        onClick={(e) => {
                          if (
                            zoom <= 1 &&
                            !didDrag.current &&
                            isClickOutsideRenderedMedia(e, e.currentTarget.videoWidth || slideAsset.width, e.currentTarget.videoHeight || slideAsset.height)
                          ) {
                            onClose()
                          } else {
                            setPlayLive(false)
                          }
                        }}
                        className="absolute inset-0 w-full h-full object-contain outline-none cursor-pointer"
                        style={{
                          opacity: videoReady ? 1 : 0,
                          transition: 'opacity 140ms ease-out',
                        }}
                      />
                    </div>
                  ) : (
                    <div
                      className="relative w-full h-full flex items-center justify-center"
                      onClick={(e) => {
                        if (isCurrent && e.target === e.currentTarget && zoom <= 1 && !didDrag.current) onClose()
                      }}
                    >
                      <img
                        key={isCurrent ? `${slideAsset.id}-${imgFallback ? 'fb' : 'raw'}` : slideAsset.id}
                        src={isCurrent && imgFallback ? `/api/assets/${slideAsset.id}/thumb?size=md` : `/api/assets/${slideAsset.id}/file`}
                        alt={slideAsset.origName}
                        draggable={false}
                        onClick={(e) => {
                          if (didDrag.current) return
                          if (
                            isCurrent &&
                            zoom <= 1 &&
                            isClickOutsideRenderedMedia(e, e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)
                          ) {
                            onClose()
                          } else if (isCurrent) {
                            setUiHidden((v) => !v)
                          }
                        }}
                        onError={() => {
                          if (isCurrent && !imgFallback) setImgFallback(true)
                        }}
                        className="w-full h-full object-contain select-none"
                        style={
                          isCurrent
                            ? {
                                transform: zoom > 1 ? `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` : 'none',
                                cursor: zoom > 1 ? 'grab' : 'pointer',
                                transition:
                                  dragOrigin.current || pinchOrigin.current || touchPanOrigin.current
                                    ? 'none'
                                    : 'transform 140ms ease-out',
                              }
                            : { cursor: 'pointer' }
                        }
                      />
                      {isCurrent && slideAsset.liveVideoId && (
                        <button
                          onClick={() => setPlayLive(true)}
                          className="btn-plain btn-accent absolute top-3 left-3 text-xs tracking-wider"
                        >
                          ▶ LIVE
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {index < assets.length - 1 && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                const cur = flushPendingAnimation()
                if (cur < assets.length - 1) animateTo(cur + 1, cur)
              }}
              className="btn-plain hidden sm:flex absolute right-2 z-10 p-2 transition-opacity duration-200"
              style={{ opacity: uiHidden ? 0 : 1, pointerEvents: uiHidden ? 'none' : 'auto' }}
            >
              <ChevronRight className="w-6 h-6" />
            </button>
          )}
        </div>

        {/* Full Metadata & Tags Drawer (full-screen sheet on mobile, side panel on desktop) */}
        {showInfo && (
          <aside
            onTouchStart={(e) => e.stopPropagation()}
            onTouchMove={(e) => e.stopPropagation()}
            onTouchEnd={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className="glass-strong px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1rem,env(safe-area-inset-top))] sm:p-5 w-full sm:w-88 shrink-0 overflow-y-auto space-y-5 fixed inset-0 sm:static z-[60] sm:z-20"
            style={{ background: 'var(--canvas-bg)' }}
          >
            <div
              className="sticky top-0 z-10 flex items-center justify-between py-2 border-b sm:border-b-0 sm:py-0"
              style={{ borderColor: 'var(--glass-border)', background: 'var(--canvas-bg)' }}
            >
              <h3 className="text-sm font-semibold">Details</h3>
              <button
                type="button"
                onClick={() => setShowInfo(false)}
                className="btn-plain sm:hidden px-2 py-1.5 inline-flex items-center gap-1 text-xs min-h-[40px]"
                aria-label="Close details"
              >
                <span>Done</span>
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Clean Summary */}
            <div className="space-y-2 text-xs">
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Date Created</span>
                <span>{new Date(asset.takenAt).toLocaleString()}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Date Added</span>
                <span>{new Date(asset.createdAt).toLocaleString()}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Size</span>
                <span>{formatBytes(asset.sizeBytes)}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>MIME Type</span>
                <span className="font-mono text-[11px]">{asset.mime}</span>
              </div>
              {asset.width > 0 && (
                <div className="flex justify-between gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Resolution</span>
                  <span>
                    {asset.width} × {asset.height}
                  </span>
                </div>
              )}
              {asset.durationSec > 0 && (
                <div className="flex justify-between gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Duration</span>
                  <span>{formatDuration(asset.durationSec)}</span>
                </div>
              )}
              {asset.cameraModel && (
                <div className="flex justify-between gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Camera</span>
                  <span className="text-right truncate">{asset.cameraModel}</span>
                </div>
              )}
              {Boolean(asset.exif?.videoCodec) && (
                <div className="flex justify-between gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Codec</span>
                  <span className="font-mono text-[11px]">
                    {String(asset.exif.videoCodec)}
                    {asset.exif.audioCodec ? ` / ${String(asset.exif.audioCodec)}` : ''}
                  </span>
                </div>
              )}
              {Boolean(asset.exif?.aperture || asset.exif?.iso || asset.exif?.shutter) && (
                <div className="glass px-3 py-2 flex flex-wrap gap-2 text-[11px]">
                  {Boolean(asset.exif.focalLength) && <span>{String(asset.exif.focalLength)}</span>}
                  {Boolean(asset.exif.aperture) && <span>{String(asset.exif.aperture)}</span>}
                  {Boolean(asset.exif.shutter) && <span>{String(asset.exif.shutter)}</span>}
                  {Boolean(asset.exif.iso) && <span>ISO {String(asset.exif.iso)}</span>}
                </div>
              )}
              {asset.sha256 && (
                <div className="space-y-0.5 pt-1">
                  <div style={{ color: 'var(--text-secondary)' }}>SHA-256</div>
                  <div className="font-mono text-[10px] break-all opacity-80">{asset.sha256}</div>
                </div>
              )}
              {asset.storagePath && (
                <div className="space-y-0.5 pt-1">
                  <div style={{ color: 'var(--text-secondary)' }}>Storage Path</div>
                  <div className="font-mono text-[10px] break-all opacity-80">{asset.storagePath}</div>
                </div>
              )}
            </div>

            {/* Expandable All Metadata Table */}
            {metaEntries.length > 0 && (
              <div className="pt-2 border-t space-y-2" style={{ borderColor: 'var(--glass-border)' }}>
                <button
                  onClick={() => setShowAllMeta((v) => !v)}
                  className="btn-plain w-full flex items-center justify-between text-xs py-1"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <span className="font-medium">All Metadata ({metaEntries.length})</span>
                  {showAllMeta ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>
                {showAllMeta && (
                  <div className="divide-y text-[11px] max-h-56 overflow-y-auto" style={{ borderColor: 'var(--glass-border)' }}>
                    {metaEntries.map(([k, v]) => (
                      <div key={k} className="py-1.5 flex justify-between gap-3">
                        <span className="font-mono shrink-0" style={{ color: 'var(--text-secondary)' }}>
                          {k}
                        </span>
                        <span className="text-right break-all">{String(v)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Tags Editor */}
            <div className="space-y-2.5 pt-2 border-t" style={{ borderColor: 'var(--glass-border)' }}>
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Tag className="w-3.5 h-3.5" />
                <span>Tags</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {(asset.tags || []).map((t) => (
                  <span key={t} className="inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    #{t}
                    <button onClick={() => removeTag(t)} className="btn-plain text-xs">
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <form onSubmit={addTag} className="flex items-center gap-2.5">
                <input
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  placeholder="Add tag..."
                  className="glass-input flex-1 px-3 py-1.5 text-xs outline-none"
                />
                <button type="submit" className="btn-plain btn-accent py-1 text-xs">
                  Add
                </button>
              </form>
            </div>
          </aside>
        )}
      </div>

      {/* Mobile Bottom Action Bar (fades out/in with UI toggle) */}
      <div
        className="flex sm:hidden glass-strong absolute bottom-0 inset-x-0 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] items-center justify-around z-20 transition-opacity duration-200"
        style={{ opacity: uiHidden ? 0 : 1, pointerEvents: uiHidden ? 'none' : 'auto' }}
      >
        <button onClick={toggleFavorite} title="Favorite" className="btn-plain p-1">
          <Heart className="w-5 h-5" fill={asset.isFavorite ? '#fb7185' : 'none'} color={asset.isFavorite ? '#fb7185' : 'currentColor'} />
        </button>
        <button onClick={() => setShowAlbums((v) => !v)} title="Add to Album" className="btn-plain p-1">
          <FolderPlus className="w-5 h-5" />
        </button>
        <a href={`/api/assets/${asset.id}/file?download=1`} title="Download" className="btn-plain p-1 inline-flex">
          <Download className="w-5 h-5" />
        </a>
        <button onClick={deleteAsset} title="Trash" className="btn-plain btn-danger p-1">
          <Trash2 className="w-5 h-5" />
        </button>
      </div>
    </div>
  )
}
