import { memo, useEffect, useRef, useState } from 'react'
import { Check, Heart } from 'lucide-react'
import { Asset, formatDuration, onFirstVideoFrame } from '../api'
import { getCachedSync, useVaultRamUrl, warmThumbCache } from '../utils/mediaCache'

// Dual viewport observers: render within ~3 rows (650px), prioritize on-screen tiles (100px)
type VisCallback = (visible: boolean) => void
const nearCallbacks = new WeakMap<Element, VisCallback>()
const visCallbacks = new WeakMap<Element, VisCallback>()
let nearObserver: IntersectionObserver | null = null
let visObserver: IntersectionObserver | null = null

function observeTile(el: Element, onNear: VisCallback, onVis: VisCallback): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onNear(true)
    onVis(true)
    return () => {}
  }
  if (!nearObserver) {
    nearObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const fn = nearCallbacks.get(e.target)
          if (fn) fn(e.isIntersecting)
        }
      },
      { rootMargin: '650px 0px' },
    )
  }
  if (!visObserver) {
    visObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const fn = visCallbacks.get(e.target)
          if (fn) fn(e.isIntersecting)
        }
      },
      { rootMargin: '100px 0px' },
    )
  }
  nearCallbacks.set(el, onNear)
  visCallbacks.set(el, onVis)
  nearObserver.observe(el)
  visObserver.observe(el)
  return () => {
    nearCallbacks.delete(el)
    visCallbacks.delete(el)
    nearObserver?.unobserve(el)
    visObserver?.unobserve(el)
  }
}

interface Props {
  asset: Asset
  useSmallThumb: boolean
  compactOverlay: boolean
  selectMode: boolean
  selected: boolean
  isVault?: boolean
  reorderIdx?: number
  isPressing?: boolean
  isDragging?: boolean
  isHiddenForPart?: boolean
  onPointerDown?: (e: React.PointerEvent<HTMLDivElement>) => void
  onClick: (e: React.MouseEvent) => void
  onLongPress: () => void
}

function isAnimatedImage(asset: Asset): boolean {
  if (asset.kind !== 'image') return false
  const m = (asset.mime || '').toLowerCase()
  const n = (asset.origName || '').toLowerCase()
  return (
    m === 'image/gif' ||
    m === 'image/webp' ||
    m === 'image/apng' ||
    m === 'image/avif' ||
    n.endsWith('.gif') ||
    n.endsWith('.webp') ||
    n.endsWith('.apng')
  )
}

export const MediaTile = memo(function MediaTile({
  asset,
  useSmallThumb,
  compactOverlay,
  selectMode,
  selected,
  isVault = false,
  reorderIdx,
  isPressing = false,
  isDragging = false,
  isHiddenForPart = false,
  onPointerDown,
  onClick,
  onLongPress,
}: Props) {
  const [prebuffer, setPrebuffer] = useState(false)
  const [hoverPlay, setHoverPlay] = useState(false)
  const [hoverReady, setHoverReady] = useState(false)
  const [videoFallback, setVideoFallback] = useState(false)
  const [thumbErr, setThumbErr] = useState(false)
  const [thumbRetry, setThumbRetry] = useState(0)
  const [inNearView, setInNearView] = useState(false)
  const [isVisible, setIsVisible] = useState(false)
  const tileRef = useRef<HTMLDivElement | null>(null)
  const prebufferTimer = useRef<number | undefined>(undefined)
  const hoverTimer = useRef<number | undefined>(undefined)
  const retryTimer = useRef<number | undefined>(undefined)
  const videoRef = useRef<HTMLVideoElement | null>(null)

  const needsThumb = !(asset.kind === 'video' && (!asset.hasThumb || thumbErr))
  const rawThumbUrl = needsThumb
    ? `/api/assets/${asset.id}/thumb?size=${useSmallThumb ? 'sm' : 'md'}&v=${asset.hasThumb ? 1 : 0}${thumbRetry > 0 ? `&r=${thumbRetry}` : ''}`
    : null
  const vaultThumbUrl = useVaultRamUrl(isVault ? rawThumbUrl : null, inNearView)
  const thumbSrc = isVault ? vaultThumbUrl || null : rawThumbUrl ? getCachedSync(rawThumbUrl) || rawThumbUrl : null

  useEffect(() => {
    setThumbErr(false)
    setThumbRetry(0)
  }, [asset.id, asset.hasThumb, useSmallThumb])

  useEffect(() => {
    const el = tileRef.current
    if (!el) return
    return observeTile(el, setInNearView, setIsVisible)
  }, [])

  useEffect(() => {
    return () => {
      window.clearTimeout(prebufferTimer.current)
      window.clearTimeout(hoverTimer.current)
      window.clearTimeout(retryTimer.current)
    }
  }, [])

  useEffect(() => {
    if (!hoverPlay) return
    const v = videoRef.current
    if (!v) return
    const cleanup = onFirstVideoFrame(v, () => setHoverReady(true))
    v.play().catch(() => {})
    return cleanup
  }, [hoverPlay, videoFallback, asset.id])

  const canHoverPlay = asset.kind === 'video' || Boolean(asset.liveVideoId) || isAnimatedImage(asset)

  const aspectRatio =
    asset.width > 0 && asset.height > 0
      ? Math.min(2.6, Math.max(0.45, asset.width / asset.height))
      : 1.333

  return (
    <div
      ref={tileRef}
      data-asset-id={asset.id}
      onClick={(e) => {
        onClick(e)
      }}
      onMouseEnter={() => {
        if (selectMode || !canHoverPlay) return
        window.clearTimeout(prebufferTimer.current)
        window.clearTimeout(hoverTimer.current)
        prebufferTimer.current = window.setTimeout(() => {
          setPrebuffer(true)
        }, 350)
        hoverTimer.current = window.setTimeout(() => {
          setPrebuffer(true)
          setHoverPlay(true)
        }, 1500)
      }}
      onMouseLeave={() => {
        window.clearTimeout(prebufferTimer.current)
        window.clearTimeout(hoverTimer.current)
        setPrebuffer(false)
        setHoverPlay(false)
        setHoverReady(false)
        setVideoFallback(false)
      }}
      data-reorder-idx={reorderIdx !== undefined && !isHiddenForPart ? reorderIdx : undefined}
      onPointerDown={onPointerDown}
      onContextMenu={reorderIdx !== undefined ? (e) => e.preventDefault() : undefined}
      className={`justified-tile ${isPressing ? 'luma-tile-pressing' : ''}`}
      style={{
        ['--ar' as string]: aspectRatio,
        ...(isHiddenForPart ? { display: 'none' } : {}),
        ...(isDragging && !isHiddenForPart ? { opacity: 0.2 } : {}),
        ...(reorderIdx !== undefined ? { WebkitTouchCallout: 'none', WebkitUserSelect: 'none' } : {}),
        ...(selected ? { outline: '2.5px solid #ffffff', outlineOffset: '-2.5px', boxShadow: 'inset 0 0 0 4px rgba(0,0,0,0.65)' } : {}),
      }}
    >
      {asset.kind === 'video' && (!asset.hasThumb || thumbErr) ? (
        <div className="w-full h-full flex items-center justify-center bg-black/40 text-white/70 text-lg">
          ▶
        </div>
      ) : inNearView && thumbSrc ? (
        <img
          src={thumbSrc}
          alt={asset.origName}
          draggable={false}
          decoding="async"
          fetchPriority={isVisible ? 'high' : 'low'}
          style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }}
          onLoad={() => {
            if (rawThumbUrl && !isVault) warmThumbCache(rawThumbUrl)
          }}
          onError={() => {
            if (thumbRetry < 2) {
              window.clearTimeout(retryTimer.current)
              retryTimer.current = window.setTimeout(() => {
                setThumbRetry((c) => c + 1)
              }, 1200)
            } else {
              setThumbErr(true)
            }
          }}
        />
      ) : null}

      {prebuffer && asset.liveVideoId && (
        <video
          ref={videoRef}
          src={`/api/assets/${asset.liveVideoId}/file`}
          preload="auto"
          loop
          muted
          playsInline
          className="absolute inset-0 w-full h-full object-cover pointer-events-none"
          style={{ opacity: hoverReady ? 1 : 0, transition: 'opacity 140ms ease-out' }}
        />
      )}
      {prebuffer && !asset.liveVideoId && asset.kind === 'video' && (
        <video
          ref={videoRef}
          key={`${asset.id}-${videoFallback ? 'stream' : 'raw'}`}
          src={videoFallback ? `/api/assets/${asset.id}/stream` : `/api/assets/${asset.id}/file`}
          preload="auto"
          loop
          muted
          playsInline
          onError={() => {
            if (!videoFallback) setVideoFallback(true)
          }}
          className="absolute inset-0 w-full h-full object-cover pointer-events-none"
          style={{ opacity: hoverReady ? 1 : 0, transition: 'opacity 140ms ease-out' }}
        />
      )}
      {hoverPlay && isAnimatedImage(asset) && (
        <img
          src={`/api/assets/${asset.id}/file`}
          alt={asset.origName}
          onLoad={() => setHoverReady(true)}
          className="absolute inset-0 w-full h-full object-cover pointer-events-none"
          style={{ opacity: hoverReady ? 1 : 0, transition: 'opacity 140ms ease-out' }}
        />
      )}

      {selectMode && (
        <div
          className="absolute top-1.5 left-1.5 w-5 h-5 flex items-center justify-center pointer-events-none rounded-md"
          style={{
            background: selected ? '#ffffff' : 'rgba(9, 9, 11, 0.6)',
            color: selected ? '#09090b' : '#ffffff',
            border: selected ? '1.5px solid #09090b' : '1.5px solid rgba(255, 255, 255, 0.9)',
            boxShadow: '0 1px 4px rgba(0, 0, 0, 0.65)',
          }}
        >
          {selected && <Check className="w-3.5 h-3.5" strokeWidth={3} />}
        </div>
      )}

      {asset.is360 && !compactOverlay && !selectMode && (
        <div className="absolute top-1.5 left-1.5 bg-black/60 text-white px-1.5 py-0.5 text-[9px] tracking-wider font-semibold pointer-events-none rounded-sm">
          360°
        </div>
      )}

      {asset.liveVideoId && !asset.is360 && !compactOverlay && !selectMode && (
        <div className="absolute top-1.5 left-1.5 bg-black/55 text-white px-1 py-0.5 text-[9px] tracking-wider font-semibold pointer-events-none rounded-sm">
          LIVE
        </div>
      )}

      {asset.mime === 'image/x-raw' && !asset.liveVideoId && !asset.is360 && !compactOverlay && !selectMode && (
        <div className="absolute top-1.5 left-1.5 bg-black/60 text-white px-1.5 py-0.5 text-[9px] tracking-wider font-semibold pointer-events-none rounded-sm">
          RAW
        </div>
      )}

      {asset.isFavorite && !compactOverlay && (
        <div className="absolute top-1.5 right-1.5 pointer-events-none">
          <Heart className="w-3.5 h-3.5 drop-shadow" fill="#fb7185" color="#fb7185" />
        </div>
      )}

      {asset.kind === 'video' && (
        <div className="absolute bottom-1 right-1 bg-black/55 text-white px-1.5 py-0.5 text-[10px] font-mono pointer-events-none rounded-sm">
          {compactOverlay ? '▶' : `▶ ${formatDuration(asset.durationSec)}`}
        </div>
      )}
    </div>
  )
}, (prev, next) =>
  prev.asset.id === next.asset.id &&
  prev.asset.hasThumb === next.asset.hasThumb &&
  prev.asset.isFavorite === next.asset.isFavorite &&
  prev.asset.is360 === next.asset.is360 &&
  prev.useSmallThumb === next.useSmallThumb &&
  prev.compactOverlay === next.compactOverlay &&
  prev.selectMode === next.selectMode &&
  prev.selected === next.selected &&
  prev.isVault === next.isVault &&
  prev.reorderIdx === next.reorderIdx &&
  prev.isPressing === next.isPressing &&
  prev.isDragging === next.isDragging &&
  prev.isHiddenForPart === next.isHiddenForPart &&
  Boolean(prev.onPointerDown) === Boolean(next.onPointerDown)
)
