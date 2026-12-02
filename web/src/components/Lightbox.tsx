import { useEffect, useState } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FolderPlus,
  Heart,
  Info,
  Share2,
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
  const [tagInput, setTagInput] = useState('')
  const [showAlbums, setShowAlbums] = useState(false)
  const [touchStartX, setTouchStartX] = useState<number | null>(null)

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

  async function shareAsset() {
    try {
      const res = await api.createShare({ targetType: 'asset', targetId: asset.id })
      const fullUrl = `${window.location.origin}${res.url}`
      await navigator.clipboard?.writeText(fullUrl).catch(() => {})
      onToast(`Share link copied: ${fullUrl}`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to create share link')
    }
  }

  async function deleteAsset() {
    if (!confirm(`Delete "${asset.origName}" from Luma?`)) return
    try {
      await api.deleteAsset(asset.id)
      onAssetDeleted(asset.id)
      onToast('Deleted')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Delete failed')
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col"
      style={{ background: 'var(--backdrop)', backdropFilter: 'blur(24px)' }}
      onTouchStart={(e) => setTouchStartX(e.touches[0].clientX)}
      onTouchEnd={(e) => {
        if (touchStartX === null) return
        const dx = e.changedTouches[0].clientX - touchStartX
        if (dx < -50 && index < assets.length - 1) onIndexChange(index + 1)
        if (dx > 50 && index > 0) onIndexChange(index - 1)
        setTouchStartX(null)
      }}
    >
      {/* Top Floating Controls */}
      <div className="flex items-center justify-between gap-3 p-4 z-10">
        <div className="glass-strong rounded-2xl px-3.5 py-2 flex items-center gap-2.5 min-w-0">
          <span className="text-xs font-medium truncate max-w-[180px] sm:max-w-xs">{asset.origName}</span>
          <span className="text-[11px] hidden sm:inline" style={{ color: 'var(--text-secondary)' }}>
            {asset.dateGroup}
          </span>
        </div>

        <div className="glass-strong rounded-2xl p-1.5 flex items-center gap-1">
          <button
            onClick={toggleFavorite}
            title="Favorite"
            className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-white/10 transition cursor-pointer"
          >
            <Heart
              className="w-4 h-4"
              fill={asset.isFavorite ? '#fb7185' : 'none'}
              color={asset.isFavorite ? '#fb7185' : 'currentColor'}
            />
          </button>
          <button
            onClick={() => setShowAlbums((v) => !v)}
            title="Add to Album"
            className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-white/10 transition cursor-pointer"
          >
            <FolderPlus className="w-4 h-4" />
          </button>
          <button
            onClick={shareAsset}
            title="Create Public Share Link"
            className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-white/10 transition cursor-pointer"
          >
            <Share2 className="w-4 h-4" />
          </button>
          <a
            href={`/api/assets/${asset.id}/file?download=1`}
            title="Download Original"
            className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-white/10 transition"
          >
            <Download className="w-4 h-4" />
          </a>
          <button
            onClick={() => setShowInfo((v) => !v)}
            title="Details & EXIF"
            className="w-9 h-9 rounded-xl flex items-center justify-center transition cursor-pointer"
            style={{ background: showInfo ? 'var(--pill-active)' : 'transparent' }}
          >
            <Info className="w-4 h-4" />
          </button>
          <button
            onClick={deleteAsset}
            title="Delete"
            className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-rose-500/20 text-rose-400 transition cursor-pointer"
          >
            <Trash2 className="w-4 h-4" />
          </button>
          <button
            onClick={onClose}
            title="Close (Esc)"
            className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-white/10 transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Add-to-Album Popover */}
      {showAlbums && (
        <div className="absolute right-4 top-20 z-30 glass-strong rounded-2xl p-3 w-64 space-y-1.5">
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
                className="w-full text-left px-3 py-2 rounded-xl text-xs hover:bg-white/10 flex items-center justify-between cursor-pointer"
              >
                <span className="truncate">{al.name}</span>
                {al.isLocked && <span className="text-[10px] opacity-70">🔒</span>}
              </button>
            ))
          )}
        </div>
      )}

      {/* Main Media Stage + Optional Info Drawer */}
      <div className="flex-1 flex min-h-0 relative px-4 pb-4 gap-4">
        <div className="flex-1 relative flex items-center justify-center min-w-0">
          {index > 0 && (
            <button
              onClick={() => onIndexChange(index - 1)}
              className="hidden sm:flex absolute left-2 z-10 glass-strong w-10 h-10 rounded-full items-center justify-center cursor-pointer hover:scale-105 transition"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}

          {asset.kind === 'video' ? (
            <video
              key={asset.id}
              src={`/api/assets/${asset.id}/file`}
              controls
              autoPlay
              playsInline
              className="max-h-full max-w-full rounded-2xl shadow-2xl outline-none"
            />
          ) : (
            <img
              key={asset.id}
              src={`/api/assets/${asset.id}/file`}
              alt={asset.origName}
              className="max-h-full max-w-full object-contain rounded-2xl shadow-2xl select-none"
            />
          )}

          {index < assets.length - 1 && (
            <button
              onClick={() => onIndexChange(index + 1)}
              className="hidden sm:flex absolute right-2 z-10 glass-strong w-10 h-10 rounded-full items-center justify-center cursor-pointer hover:scale-105 transition"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* EXIF & Tags Drawer */}
        {showInfo && (
          <aside className="glass-strong rounded-3xl p-5 w-full sm:w-80 shrink-0 overflow-y-auto space-y-5 absolute sm:static inset-x-4 bottom-4 max-h-[65vh] sm:max-h-full z-20">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Details</h3>
              <button onClick={() => setShowInfo(false)} className="sm:hidden p-1 opacity-70">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5 text-xs">
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Date</span>
                <span>{asset.dateGroup}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Size</span>
                <span>{formatBytes(asset.sizeBytes)}</span>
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
              {Boolean(asset.exif?.aperture || asset.exif?.iso || asset.exif?.shutter) && (
                <div className="glass rounded-xl px-3 py-2 flex flex-wrap gap-2 text-[11px]">
                  {Boolean(asset.exif.focalLength) && <span>{String(asset.exif.focalLength)}</span>}
                  {Boolean(asset.exif.aperture) && <span>{String(asset.exif.aperture)}</span>}
                  {Boolean(asset.exif.shutter) && <span>{String(asset.exif.shutter)}</span>}
                  {Boolean(asset.exif.iso) && <span>ISO {String(asset.exif.iso)}</span>}
                </div>
              )}
            </div>

            {/* Tags Editor */}
            <div className="space-y-2.5 pt-2 border-t" style={{ borderColor: 'var(--glass-border)' }}>
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Tag className="w-3.5 h-3.5" />
                <span>Tags</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(asset.tags || []).map((t) => (
                  <span
                    key={t}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px]"
                    style={{ background: 'var(--pill-active)' }}
                  >
                    {t}
                    <button onClick={() => removeTag(t)} className="opacity-60 hover:opacity-100 cursor-pointer">
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <form onSubmit={addTag} className="flex gap-1.5">
                <input
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  placeholder="Add tag..."
                  className="glass-input flex-1 px-3 py-1.5 rounded-xl text-xs outline-none"
                />
                <button
                  type="submit"
                  className="px-3 py-1.5 rounded-xl text-xs font-medium cursor-pointer"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  Add
                </button>
              </form>
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
