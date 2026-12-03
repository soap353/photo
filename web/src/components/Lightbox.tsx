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
import { Album, api, Asset, formatBytes, formatDuration } from '../api'

interface Props {
  assets: Asset[]
  index: number
  albums: Album[]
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
  onClose,
  onIndexChange,
  onAssetUpdated,
  onAssetDeleted,
  onToast,
}: Props) {
  const asset = assets[index]
  const [showInfo, setShowInfo] = useState(false)
  const [showAllMeta, setShowAllMeta] = useState(false)
  const [playLive, setPlayLive] = useState(false)
  const [videoFallback, setVideoFallback] = useState(false)
  const [imgFallback, setImgFallback] = useState(false)
  const [tagInput, setTagInput] = useState('')
  const [showAlbums, setShowAlbums] = useState(false)
  const [touchStartX, setTouchStartX] = useState<number | null>(null)

  // Image scroll-to-zoom & drag-pan / swipe state
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [swipeDx, setSwipeDx] = useState(0)
  const dragOrigin = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  const swipeOrigin = useRef<{ x: number; y: number; active: boolean } | null>(null)
  const wheelSwipeLock = useRef(0)

  useEffect(() => {
    setPlayLive(false)
    setVideoFallback(false)
    setImgFallback(false)
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setShowAllMeta(false)
  }, [index])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      if (e.key === 'ArrowRight' && index < assets.length - 1) onIndexChange(index + 1)
      if (e.key === 'ArrowLeft' && index > 0) onIndexChange(index - 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [index, assets.length, onClose, onIndexChange])

  if (!asset) return null

  function handleImageWheel(e: React.WheelEvent) {
    // Trackpad horizontal two-finger swipe to move between photos in sequence
    if (zoom <= 1 && Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 28) {
      const now = Date.now()
      if (now - wheelSwipeLock.current > 320) {
        wheelSwipeLock.current = now
        if (e.deltaX > 0 && index < assets.length - 1) onIndexChange(index + 1)
        if (e.deltaX < 0 && index > 0) onIndexChange(index - 1)
      }
      return
    }
    if (asset.kind !== 'image' || playLive) return
    e.preventDefault()
    const delta = e.deltaY < 0 ? 0.25 : -0.25
    setZoom((prev) => {
      const next = Math.min(5, Math.max(1, Number((prev + delta).toFixed(2))))
      if (next === 1) setPan({ x: 0, y: 0 })
      return next
    })
  }

  function handleMouseDown(e: React.MouseEvent) {
    if (zoom > 1) {
      e.preventDefault()
      dragOrigin.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y }
      return
    }
    if ((e.target as HTMLElement).tagName === 'VIDEO') return
    swipeOrigin.current = { x: e.clientX, y: e.clientY, active: true }
  }

  function handleMouseMove(e: React.MouseEvent) {
    if (dragOrigin.current) {
      setPan({
        x: dragOrigin.current.panX + (e.clientX - dragOrigin.current.x),
        y: dragOrigin.current.panY + (e.clientY - dragOrigin.current.y),
      })
      return
    }
    if (swipeOrigin.current?.active) {
      setSwipeDx(e.clientX - swipeOrigin.current.x)
    }
  }

  function handleMouseUp() {
    dragOrigin.current = null
    if (swipeOrigin.current?.active) {
      if (swipeDx < -60 && index < assets.length - 1) onIndexChange(index + 1)
      else if (swipeDx > 60 && index > 0) onIndexChange(index - 1)
      swipeOrigin.current = null
      setSwipeDx(0)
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

  // Returns true if a click on an object-contain <img> landed in the empty letterbox area outside the actual photo
  function isClickOutsideRenderedImage(e: React.MouseEvent<HTMLImageElement>): boolean {
    const img = e.currentTarget
    if (!img.naturalWidth || !img.naturalHeight) return false
    const rect = img.getBoundingClientRect()
    const natAR = img.naturalWidth / img.naturalHeight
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
    const y = e.clientY - rect.top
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
        if (e.touches.length === 1) setTouchStartX(e.touches[0].clientX)
      }}
      onTouchMove={(e) => {
        if (touchStartX !== null && e.touches.length === 1 && zoom <= 1) {
          setSwipeDx(e.touches[0].clientX - touchStartX)
        }
      }}
      onTouchEnd={(e) => {
        if (touchStartX === null || zoom > 1) {
          setSwipeDx(0)
          return
        }
        const dx = e.changedTouches[0].clientX - touchStartX
        if (dx < -40 && index < assets.length - 1) onIndexChange(index + 1)
        if (dx > 40 && index > 0) onIndexChange(index - 1)
        setTouchStartX(null)
        setSwipeDx(0)
      }}
    >
      {/* Top Controls (Simple on mobile: filename + Info + Close) */}
      <div
        className="flex items-center justify-between gap-2 p-3 sm:p-4 z-10"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose()
        }}
      >
        <div className="glass-strong px-3 py-2 flex items-center gap-2.5 min-w-0">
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
        <div className="hidden sm:flex glass-strong px-3 py-2 items-center gap-3.5">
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
        <div className="flex sm:hidden glass-strong px-3 py-2 items-center gap-4 shrink-0">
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

      {/* Main Media Stage + Details Drawer */}
      <div
        className="flex-1 flex min-h-0 relative px-4 py-2 sm:px-12 sm:py-4 gap-4"
        onClick={(e) => {
          if (e.target === e.currentTarget && zoom <= 1) onClose()
        }}
      >
        <div
          className="flex-1 relative flex items-center justify-center min-w-0 min-h-0 overflow-hidden"
          onClick={(e) => {
            if (e.target === e.currentTarget && zoom <= 1) onClose()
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
            <button onClick={() => onIndexChange(index - 1)} className="btn-plain hidden sm:flex absolute left-1 z-10 p-2">
              <ChevronLeft className="w-6 h-6" />
            </button>
          )}

          {asset.kind === 'video' ? (
            <video
              key={`${asset.id}-${videoFallback ? 'stream' : 'raw'}`}
              src={videoFallback ? `/api/assets/${asset.id}/stream` : `/api/assets/${asset.id}/file`}
              controls
              autoPlay
              playsInline
              onError={() => {
                if (!videoFallback) setVideoFallback(true)
              }}
              className="w-full h-full object-contain outline-none"
            />
          ) : playLive && asset.liveVideoId ? (
            <video
              key={asset.liveVideoId}
              src={`/api/assets/${asset.liveVideoId}/file`}
              autoPlay
              loop
              playsInline
              onClick={() => setPlayLive(false)}
              className="w-full h-full object-contain outline-none cursor-pointer"
            />
          ) : (
            <div className="relative w-full h-full flex items-center justify-center">
              <img
                key={`${asset.id}-${imgFallback ? 'fb' : 'raw'}`}
                src={imgFallback ? `/api/assets/${asset.id}/thumb?size=md` : `/api/assets/${asset.id}/file`}
                alt={asset.origName}
                draggable={false}
                onClick={(e) => {
                  if (zoom <= 1 && Math.abs(swipeDx) < 6 && isClickOutsideRenderedImage(e)) {
                    onClose()
                  }
                }}
                onError={() => {
                  if (!imgFallback) setImgFallback(true)
                }}
                className="w-full h-full object-contain select-none"
                style={{
                  transform: `translate(${zoom > 1 ? pan.x : swipeDx}px, ${zoom > 1 ? pan.y : 0}px) scale(${zoom})`,
                  cursor: zoom > 1 ? 'grab' : 'pointer',
                  transition: dragOrigin.current || swipeOrigin.current?.active || touchStartX !== null ? 'none' : 'transform 140ms ease-out',
                }}
              />
              {asset.liveVideoId && (
                <button
                  onClick={() => setPlayLive(true)}
                  className="btn-plain btn-accent absolute top-3 left-3 text-xs tracking-wider"
                >
                  ▶ LIVE
                </button>
              )}
            </div>
          )}

          {index < assets.length - 1 && (
            <button onClick={() => onIndexChange(index + 1)} className="btn-plain hidden sm:flex absolute right-1 z-10 p-2">
              <ChevronRight className="w-6 h-6" />
            </button>
          )}
        </div>

        {/* Full Metadata & Tags Drawer (full-screen sheet on mobile, side panel on desktop) */}
        {showInfo && (
          <aside className="glass-strong p-5 w-full sm:w-88 shrink-0 overflow-y-auto space-y-5 fixed inset-0 sm:static z-40 sm:z-20">
            <div className="flex items-center justify-between pb-2 border-b sm:border-b-0 sm:pb-0" style={{ borderColor: 'var(--glass-border)' }}>
              <h3 className="text-sm font-semibold">Details</h3>
              <button onClick={() => setShowInfo(false)} className="btn-plain sm:hidden p-1.5" aria-label="Close details">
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

      {/* Mobile Bottom Action Bar */}
      <div className="flex sm:hidden glass-strong px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] items-center justify-around z-10">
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
