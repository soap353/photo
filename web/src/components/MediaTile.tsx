import { useEffect, useRef, useState } from 'react'
import { Check, Heart } from 'lucide-react'
import { Asset, formatDuration, onFirstVideoFrame } from '../api'

interface Props {
  asset: Asset
  useSmallThumb: boolean
  compactOverlay: boolean
  selectMode: boolean
  selected: boolean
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

export function MediaTile({
  asset,
  useSmallThumb,
  compactOverlay,
  selectMode,
  selected,
  onClick,
  onLongPress,
}: Props) {
  const [prebuffer, setPrebuffer] = useState(false)
  const [hoverPlay, setHoverPlay] = useState(false)
  const [hoverReady, setHoverReady] = useState(false)
  const [videoFallback, setVideoFallback] = useState(false)
  const [thumbErr, setThumbErr] = useState(false)
  const prebufferTimer = useRef<number | undefined>(undefined)
  const hoverTimer = useRef<number | undefined>(undefined)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const longPressTimer = useRef<number | undefined>(undefined)
  const longPressed = useRef(false)

  useEffect(() => {
    return () => {
      window.clearTimeout(prebufferTimer.current)
      window.clearTimeout(hoverTimer.current)
      window.clearTimeout(longPressTimer.current)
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

  const handleTouchStart = () => {
    longPressed.current = false
    longPressTimer.current = window.setTimeout(() => {
      longPressed.current = true
      onLongPress()
    }, 480)
  }

  const clearLongPress = () => {
    window.clearTimeout(longPressTimer.current)
  }

  const aspectRatio =
    asset.width > 0 && asset.height > 0
      ? Math.min(2.6, Math.max(0.45, asset.width / asset.height))
      : 1.333

  return (
    <div
      onClick={(e) => {
        if (longPressed.current) {
          longPressed.current = false
          return
        }
        onClick(e)
      }}
      onTouchStart={handleTouchStart}
      onTouchEnd={clearLongPress}
      onTouchMove={clearLongPress}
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
      className="justified-tile"
      style={{
        ['--ar' as string]: aspectRatio,
        ...(selected ? { outline: '2.5px solid #ffffff', outlineOffset: '-2.5px', boxShadow: 'inset 0 0 0 4px rgba(0,0,0,0.65)' } : {}),
      }}
    >
      {asset.kind === 'video' && (!asset.hasThumb || thumbErr) ? (
        <div className="w-full h-full flex items-center justify-center bg-black/40 text-white/70 text-lg">
          ▶
        </div>
      ) : (
        <img
          src={`/api/assets/${asset.id}/thumb?size=${useSmallThumb ? 'sm' : 'md'}&v=${asset.hasThumb ? 1 : 0}`}
          alt={asset.origName}
          loading="lazy"
          decoding="async"
          onError={() => setThumbErr(true)}
        />
      )}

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

      {asset.liveVideoId && !compactOverlay && !selectMode && (
        <div className="absolute top-1.5 left-1.5 bg-black/55 text-white px-1 py-0.5 text-[9px] tracking-wider font-semibold pointer-events-none rounded-sm">
          LIVE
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
}
