import { useRef, useState } from 'react'
import { Check, Heart } from 'lucide-react'
import { Asset, formatDuration } from '../api'

interface Props {
  asset: Asset
  useSmallThumb: boolean
  compactOverlay: boolean
  selectMode: boolean
  selected: boolean
  onClick: (e: React.MouseEvent) => void
  onLongPress: () => void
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
  const [playLive, setPlayLive] = useState(false)
  const [thumbErr, setThumbErr] = useState(false)
  const longPressTimer = useRef<number | undefined>(undefined)
  const longPressed = useRef(false)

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
        if (!selectMode && asset.liveVideoId) setPlayLive(true)
      }}
      onMouseLeave={() => {
        setPlayLive(false)
      }}
      className="justified-tile"
      style={{
        ['--ar' as string]: aspectRatio,
        ...(selected ? { outline: '2px solid var(--accent)', outlineOffset: '-2px' } : {}),
      }}
      title={`${asset.origName} (${asset.dateGroup})`}
    >
      {playLive && asset.liveVideoId ? (
        <video
          src={`/api/assets/${asset.liveVideoId}/file`}
          autoPlay
          loop
          muted
          playsInline
          className="w-full h-full object-cover"
        />
      ) : asset.kind === 'video' && (!asset.hasThumb || thumbErr) ? (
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

      {selectMode && (
        <div
          className="absolute top-1.5 left-1.5 w-5 h-5 flex items-center justify-center pointer-events-none rounded-sm"
          style={{
            background: selected ? 'var(--accent)' : 'rgba(0,0,0,0.45)',
            color: '#fff',
          }}
        >
          {selected && <Check className="w-3.5 h-3.5" />}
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
