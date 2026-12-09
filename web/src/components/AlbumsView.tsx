import { Fragment, useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  CalendarClock,
  CheckSquare,
  Download,
  FolderMinus,
  FolderOpen,
  Heart,
  Lock,
  MoreVertical,
  Plus,
  Trash2,
  X,
} from 'lucide-react'
import { Album, api, Asset } from '../api'
import { OriginRect } from './Lightbox'
import { BatchEditModal } from './BatchEditPopover'
import { MediaTile } from './MediaTile'
import { useDragBoxSelect } from '../hooks/useDragBoxSelect'
import { useGridReorder } from '../hooks/useGridReorder'
import { usePinchGalleryZoom } from '../hooks/usePinchGalleryZoom'
import { clearVaultRamCache, enqueueRemoteSmallFiles } from '../utils/mediaCache'
import { clearLightboxMemory } from '../utils/lightboxCache'

interface Props {
  albums: Album[]
  initialAlbumId?: string | null
  onClearInitialAlbum?: () => void
  onActiveAlbumChange?: (albumId: string | null) => void
  refreshKey?: number
  filterParams?: { kind?: string; favorite?: boolean; q?: string; tag?: string; sort?: string }
  rowHeight?: number
  minRowH?: number
  maxRowH?: number
  onRowHeightChange?: (h: number) => void
  onRefresh: () => void
  onOpenAsset: (assets: Asset[], index: number, originRect?: OriginRect, isVault?: boolean) => void
  onToast: (msg: string) => void
}

export function AlbumsView({
  albums,
  initialAlbumId,
  onClearInitialAlbum,
  onActiveAlbumChange,
  refreshKey = 0,
  filterParams,
  rowHeight = 170,
  minRowH = 48,
  maxRowH = 360,
  onRowHeightChange,
  onRefresh,
  onOpenAsset,
  onToast,
}: Props) {
  const [showCreate, setShowCreate] = useState(false)
  const [name, setName] = useState('')
  const [usePassword, setUsePassword] = useState(false)
  const [password, setPassword] = useState('')

  const [unlockTarget, setUnlockTarget] = useState<Album | null>(null)
  const [unlockPw, setUnlockPw] = useState('')
  const [unlockErr, setUnlockErr] = useState('')
  const [showOptions, setShowOptions] = useState(false)
  const [editName, setEditName] = useState('')
  const [editPassword, setEditPassword] = useState('')
  const [savingOptions, setSavingOptions] = useState(false)
  const [showBatchEdit, setShowBatchEdit] = useState(false)

  const [activeAlbum, setActiveAlbum] = useState<Album | null>(null)
  const [albumAssets, setAlbumAssets] = useState<Asset[]>([])
  const activeAlbumRef = useRef<Album | null>(null)
  activeAlbumRef.current = activeAlbum

  // Album Select Mode
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const albumGridRef = useRef<HTMLDivElement>(null)

  useDragBoxSelect({
    enabled: Boolean(activeAlbum) && selectMode,
    containerRef: albumGridRef,
    selectedIds,
    onSelectionChange: setSelectedIds,
  })
  usePinchGalleryZoom(albumGridRef, rowHeight, minRowH, maxRowH, onRowHeightChange, Boolean(activeAlbum))

  useEffect(() => {
    onActiveAlbumChange?.(activeAlbum ? activeAlbum.id : null)
  }, [activeAlbum, onActiveAlbumChange])

  // Immediately re-lock any locked album and wipe its RAM cache when leaving AlbumsView (e.g. switching tabs)
  useEffect(() => {
    return () => {
      const cur = activeAlbumRef.current
      if (cur?.isLocked) {
        clearVaultRamCache()
        void api.lockAlbum(cur.id).catch(() => {})
      }
      onActiveAlbumChange?.(null)
    }
  }, [onActiveAlbumChange])

  useEffect(() => {
    if (albumAssets.length === 0 || activeAlbum?.isLocked) return
    const t = window.setTimeout(() => enqueueRemoteSmallFiles(albumAssets), 800)
    return () => window.clearTimeout(t)
  }, [albumAssets, activeAlbum?.isLocked])

  // Refresh open album contents when filters, sort, or global upload change
  useEffect(() => {
    if (!activeAlbum) return
    void api
      .getAlbumAssets(activeAlbum.id, filterParams)
      .then((res) => {
        setActiveAlbum(res.album)
        setAlbumAssets(res.assets)
      })
      .catch(() => {})
  }, [refreshKey, filterParams?.kind, filterParams?.favorite, filterParams?.q, filterParams?.tag, filterParams?.sort])

  useEffect(() => {
    if (!initialAlbumId) return
    const found = albums.find((a) => a.id === initialAlbumId)
    if (found) {
      void openAlbum(found)
      onClearInitialAlbum?.()
    }
  }, [initialAlbumId, albums])

  async function leaveActiveAlbum() {
    const cur = activeAlbum
    setActiveAlbum(null)
    setAlbumAssets([])
    setSelectMode(false)
    setSelectedIds(new Set())
    if (cur?.isLocked) {
      clearVaultRamCache()
      clearLightboxMemory()
      await api.lockAlbum(cur.id).catch(() => {})
      onRefresh()
    }
  }

  async function openAlbum(al: Album) {
    if (al.isLocked) {
      setUnlockTarget(al)
      setUnlockPw('')
      setUnlockErr('')
      return
    }
    try {
      const res = await api.getAlbumAssets(al.id)
      setActiveAlbum(res.album)
      setAlbumAssets(res.assets)
      setSelectMode(false)
      setSelectedIds(new Set())
    } catch (err) {
      if (err instanceof Error && err.message === 'album_locked') {
        setUnlockTarget(al)
        setUnlockPw('')
        setUnlockErr('')
      } else {
        onToast(err instanceof Error ? err.message : 'Failed to open album')
      }
    }
  }

  async function handleUnlock(e: React.FormEvent) {
    e.preventDefault()
    if (!unlockTarget) return
    setUnlockErr('')
    try {
      await api.unlockAlbum(unlockTarget.id, unlockPw)
      const target = unlockTarget
      setUnlockTarget(null)
      setUnlockPw('')
      const res = await api.getAlbumAssets(target.id)
      setActiveAlbum(res.album)
      setAlbumAssets(res.assets)
      setSelectMode(false)
      setSelectedIds(new Set())
      onRefresh()
    } catch (err) {
      setUnlockErr(err instanceof Error ? err.message : 'Incorrect password')
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) return
    const pw = usePassword ? password : ''
    if (usePassword && !pw) return
    try {
      await api.createAlbum({
        name: name.trim(),
        password: pw || undefined,
        hideFromTimeline: Boolean(pw),
      })
      setShowCreate(false)
      setName('')
      setUsePassword(false)
      setPassword('')
      onRefresh()
      onToast(pw ? 'Password-locked album created' : 'Album created')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Create failed')
    }
  }

  async function handleSaveOptions(e: React.FormEvent) {
    e.preventDefault()
    if (!activeAlbum) return
    const trimmedName = editName.trim()
    if (!trimmedName) return
    setSavingOptions(true)
    try {
      const payload: { name?: string; password?: string } = {}
      if (trimmedName !== activeAlbum.name) payload.name = trimmedName
      if (editPassword.length > 0) payload.password = editPassword
      if (Object.keys(payload).length > 0) {
        await api.updateAlbum(activeAlbum.id, payload)
        const res = await api.getAlbumAssets(activeAlbum.id)
        setActiveAlbum(res.album)
        setAlbumAssets(res.assets)
        onRefresh()
        onToast('Album updated')
      }
      setShowOptions(false)
      setEditPassword('')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to update album')
    } finally {
      setSavingOptions(false)
    }
  }

  async function handleRemovePassword() {
    if (!activeAlbum || !activeAlbum.isLocked) return
    if (!confirm(`Remove password protection from "${activeAlbum.name}"? Its contents will appear in the main gallery.`)) return
    setSavingOptions(true)
    try {
      await api.updateAlbum(activeAlbum.id, { password: '' })
      const res = await api.getAlbumAssets(activeAlbum.id)
      setActiveAlbum(res.album)
      setAlbumAssets(res.assets)
      setShowOptions(false)
      setEditPassword('')
      onRefresh()
      onToast('Album password removed')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to remove password')
    } finally {
      setSavingOptions(false)
    }
  }

  async function deleteAlbum(al: Album) {
    if (!confirm(`Delete album "${al.name}" and move its contents to Trash?`)) return
    if (!confirm(`Are you sure? All photos and videos inside "${al.name}" will be moved to Trash (recoverable for 7 days).`)) return
    if (al.isLocked) clearVaultRamCache()
    await api.deleteAlbum(al.id, true)
    setActiveAlbum(null)
    setAlbumAssets([])
    setSelectMode(false)
    setSelectedIds(new Set())
    onRefresh()
    onToast('Album and contents moved to Trash')
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function runAlbumBatch(action: 'favorite' | 'trash' | 'remove' | 'zip') {
    if (!activeAlbum || selectedIds.size === 0) return
    const ids = Array.from(selectedIds)
    try {
      if (action === 'zip') {
        const res = await fetch('/api/assets/batch/zip', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assetIds: ids }),
        })
        if (!res.ok) throw new Error('ZIP download failed')
        const blob = await res.blob()
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `luma-${activeAlbum.name.replace(/\s+/g, '-')}.zip`
        a.click()
        URL.revokeObjectURL(url)
        onToast(`Downloading ${ids.length} item(s)`)
        return
      }
      if (action === 'remove') {
        await Promise.all(ids.map((aid) => api.removeAlbumAsset(activeAlbum.id, aid)))
        onToast(`Removed ${ids.length} item(s) from album`)
      } else if (action === 'trash') {
        if (!confirm(`Move ${ids.length} item(s) to Trash?`)) return
        await api.batchAssets({ action: 'trash', assetIds: ids })
        onToast(`Moved ${ids.length} item(s) to Trash`)
      } else if (action === 'favorite') {
        await api.batchAssets({ action: 'favorite', assetIds: ids })
        onToast(`Favorited ${ids.length} item(s)`)
      }
      setSelectMode(false)
      setSelectedIds(new Set())
      const res = await api.getAlbumAssets(activeAlbum.id)
      setActiveAlbum(res.album)
      setAlbumAssets(res.assets)
      onRefresh()
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Action failed')
    }
  }

  const isCustomSort = filterParams?.sort === 'custom_desc' || filterParams?.sort === 'custom_asc'
  const albumReorder = useGridReorder({
    enabled: Boolean(activeAlbum) && isCustomSort && !selectMode,
    assets: albumAssets,
    gridRef: albumGridRef,
    onCommitReorder: (fromIdx, toIdx) => {
      if (!activeAlbum) return
      const next = albumAssets.slice()
      const [moved] = next.splice(fromIdx, 1)
      if (!moved) return
      next.splice(toIdx, 0, moved)
      setAlbumAssets(next)
      const beforeId = toIdx > 0 ? next[toIdx - 1].id : undefined
      const afterId = toIdx < next.length - 1 ? next[toIdx + 1].id : undefined
      const dir = filterParams?.sort === 'custom_asc' ? 'asc' : 'desc'
      void api.reorderAlbumAssets(activeAlbum.id, { assetId: moved.id, beforeId, afterId, dir }).catch(() => {
        onToast('Failed to save album custom order')
      })
    },
  })

  if (activeAlbum) {
    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button onClick={leaveActiveAlbum} className="btn-plain p-1" title="Back to Albums">
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold tracking-tight">{activeAlbum.name}</h2>
                {activeAlbum.isLocked && <Lock className="w-3.5 h-3.5 opacity-60" />}
              </div>
              {activeAlbum.description && (
                <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  {activeAlbum.description}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-4 text-xs">
            <button
              onClick={() => {
                if (selectMode) {
                  setSelectMode(false)
                  setSelectedIds(new Set())
                } else {
                  setSelectMode(true)
                }
              }}
              className={`btn-plain py-1 inline-flex items-center gap-1 ${selectMode ? 'btn-accent' : ''}`}
            >
              <CheckSquare className="w-3.5 h-3.5" />
              <span>{selectMode ? 'Done' : 'Select'}</span>
            </button>
            <button
              onClick={() => {
                setEditName(activeAlbum.name)
                setEditPassword('')
                setShowOptions(true)
              }}
              className="btn-plain p-1"
              title="Album options"
            >
              <MoreVertical className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Album Options Modal (Rename, Change/Remove Password, Delete) */}
        {showOptions && (
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget) setShowOptions(false)
            }}
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            style={{ background: 'var(--backdrop)', backdropFilter: 'blur(18px)' }}
          >
            <form onSubmit={handleSaveOptions} autoComplete="off" className="glass-strong rounded-3xl p-6 w-full max-w-sm space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold">Album Options</h3>
                <button type="button" onClick={() => setShowOptions(false)} className="btn-plain p-1">
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    Album Name
                  </label>
                  <input
                    required
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    placeholder="Album name"
                    className="glass-input w-full px-3.5 py-2 rounded-xl text-base sm:text-xs outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {activeAlbum.isLocked ? 'New Password (leave blank to keep current)' : 'Set Password (optional)'}
                  </label>
                  <input
                    type="password"
                    name="album_new_pw"
                    autoComplete="new-password"
                    value={editPassword}
                    onChange={(e) => setEditPassword(e.target.value)}
                    placeholder={activeAlbum.isLocked ? 'Enter new password' : 'Enter password to lock album'}
                    className="glass-input w-full px-3.5 py-2 rounded-xl text-base sm:text-xs outline-none"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 pt-2 border-t text-xs" style={{ borderColor: 'var(--line-color)' }}>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    disabled={savingOptions}
                    onClick={() => {
                      setShowOptions(false)
                      void deleteAlbum(activeAlbum)
                    }}
                    className="btn-plain btn-danger py-1 inline-flex items-center gap-1"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete Album</span>
                  </button>
                  {activeAlbum.isLocked && (
                    <button
                      type="button"
                      disabled={savingOptions}
                      onClick={() => void handleRemovePassword()}
                      className="btn-plain py-1"
                    >
                      Unlock Permanently
                    </button>
                  )}
                </div>
                <button type="submit" disabled={savingOptions} className="btn-plain btn-accent py-1">
                  {savingOptions ? 'Saving...' : 'Save'}
                </button>
              </div>
            </form>
          </div>
        )}

        {albumAssets.length === 0 ? (
          <div className="glass rounded-3xl p-12 text-center space-y-2">
            <FolderOpen className="w-8 h-8 mx-auto opacity-50" />
            <div className="text-sm font-medium">This album is empty</div>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Use the top Upload button to add media directly to this album, or add existing photos from the gallery.
            </p>
          </div>
        ) : (
          <>
          <div
            ref={albumGridRef}
            className="justified-grid select-none"
            style={{ ['--row-h' as string]: `${rowHeight}px` }}
          >
            {albumAssets.map((a, idx) => (
              <Fragment key={a.id}>
                {albumReorder.activeDrag && albumReorder.partedSlot === idx && (
                  <div
                    className="justified-tile luma-drop-spacer"
                    style={{ ['--ar' as string]: albumReorder.activeDrag.ar }}
                  />
                )}
                <MediaTile
                  asset={a}
                  useSmallThumb={rowHeight <= 145}
                  compactOverlay={rowHeight < 110}
                  selectMode={selectMode}
                  selected={selectedIds.has(a.id)}
                  isVault={activeAlbum.isLocked}
                  reorderIdx={isCustomSort && !selectMode ? idx : undefined}
                  isPressing={albumReorder.pressingId === a.id}
                  isDragging={albumReorder.activeDrag?.asset.id === a.id}
                  isHiddenForPart={albumReorder.activeDrag?.asset.id === a.id && albumReorder.partedSlot !== null}
                  onPointerDown={
                    isCustomSort && !selectMode ? (e) => albumReorder.handleTilePointerDown(e, a, idx) : undefined
                  }
                  onClick={(e) => {
                    if (albumReorder.didReorderDragRef.current) return
                    if (selectMode) {
                      toggleSelect(a.id)
                    } else {
                      const r = e.currentTarget.getBoundingClientRect()
                      onOpenAsset(albumAssets, idx, { left: r.left, top: r.top, width: r.width, height: r.height }, activeAlbum.isLocked)
                    }
                  }}
                  onLongPress={() => {}}
                />
              </Fragment>
            ))}
            {albumReorder.activeDrag && albumReorder.partedSlot === albumAssets.length && (
              <div
                className="justified-tile luma-drop-spacer"
                style={{ ['--ar' as string]: albumReorder.activeDrag.ar }}
              />
            )}
          </div>
          {albumReorder.dropLine && (
            <div
              className="luma-drop-line"
              style={{
                left: `${albumReorder.dropLine.x}px`,
                top: `${albumReorder.dropLine.y}px`,
                height: `${albumReorder.dropLine.height}px`,
              }}
            />
          )}
          {albumReorder.activeDrag && (
            <div
              ref={albumReorder.ghostRef}
              className="fixed top-0 left-0 z-[60] pointer-events-none overflow-hidden rounded-lg"
              style={{
                width: `${albumReorder.activeDrag.width}px`,
                height: `${albumReorder.activeDrag.height}px`,
                transform: `translate3d(${albumReorder.activeDrag.startX - albumReorder.activeDrag.offsetX}px, ${albumReorder.activeDrag.startY - albumReorder.activeDrag.offsetY}px, 0) scale(0.88)`,
                transformOrigin: '50% 15%',
                boxShadow: '0 22px 48px rgba(0, 0, 0, 0.55), 0 0 0 2px var(--accent)',
                willChange: 'transform',
              }}
            >
              {albumReorder.activeDrag.thumbSrc ? (
                <img
                  src={albumReorder.activeDrag.thumbSrc}
                  alt={albumReorder.activeDrag.asset.origName}
                  className="w-full h-full object-cover"
                />
              ) : (
                <div className="w-full h-full bg-black/60" />
              )}
            </div>
          )}
          </>
        )}

        {/* Album Batch Action Bar */}
        {showBatchEdit && selectMode && (
          <BatchEditModal
            selectedAssets={albumAssets.filter((a) => selectedIds.has(a.id))}
            onClose={() => setShowBatchEdit(false)}
            onError={onToast}
            onDone={async (msg) => {
              onToast(msg)
              setShowBatchEdit(false)
              setSelectMode(false)
              setSelectedIds(new Set())
              const res = await api.getAlbumAssets(activeAlbum.id)
              setActiveAlbum(res.album)
              setAlbumAssets(res.assets)
              onRefresh()
            }}
          />
        )}
        {selectMode && selectedIds.size > 0 && (
          <div className="fixed bottom-4 sm:bottom-6 left-1/2 -translate-x-1/2 z-40 glass-strong px-4 py-2.5 flex items-center gap-4 text-xs shadow-2xl max-w-[calc(100vw-1.5rem)] overflow-x-auto">
            <span className="font-semibold whitespace-nowrap">{selectedIds.size} selected</span>
            <button onClick={() => runAlbumBatch('favorite')} title="Favorite" className="btn-plain p-1">
              <Heart className="w-4 h-4" />
            </button>
            <button onClick={() => setShowBatchEdit(true)} title="Fix Time / Rename / Bulk Tag" className="btn-plain p-1 inline-flex items-center gap-1 whitespace-nowrap">
              <CalendarClock className="w-4 h-4" />
              <span className="hidden sm:inline">Edit Info</span>
            </button>
            <button onClick={() => runAlbumBatch('zip')} title="Download ZIP" className="btn-plain p-1">
              <Download className="w-4 h-4" />
            </button>
            <button onClick={() => runAlbumBatch('remove')} title="Remove from Album" className="btn-plain p-1 inline-flex items-center gap-1 whitespace-nowrap">
              <FolderMinus className="w-4 h-4" />
              <span className="hidden sm:inline">Remove</span>
            </button>
            <button onClick={() => runAlbumBatch('trash')} title="Move to Trash" className="btn-plain btn-danger p-1">
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              onClick={() => {
                setSelectMode(false)
                setSelectedIds(new Set())
              }}
              title="Cancel"
              className="btn-plain p-1"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">Albums</h2>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Organize collections or protect private albums with a password.
          </p>
        </div>
        <button onClick={() => setShowCreate(true)} className="btn-plain btn-accent py-1 text-xs inline-flex items-center gap-1.5">
          <Plus className="w-3.5 h-3.5" /> New Album
        </button>
      </div>

      {albums.length === 0 ? (
        <div className="glass rounded-3xl p-12 text-center space-y-3">
          <FolderOpen className="w-8 h-8 mx-auto opacity-50" />
          <div className="text-sm font-medium">No albums yet</div>
          <p className="text-xs max-w-xs mx-auto" style={{ color: 'var(--text-secondary)' }}>
            Create a regular album or a password-locked private vault to keep sensitive photos hidden.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
          {albums.map((al) => (
            <div
              key={al.id}
              onClick={() => openAlbum(al)}
              className="glass rounded-3xl p-3 space-y-3 cursor-pointer hover:scale-[1.01] transition"
            >
              <div className="aspect-[16/10] rounded-2xl overflow-hidden relative flex items-center justify-center" style={{ background: 'var(--pill-active)' }}>
                {al.isLocked ? (
                  <div className="w-full h-full flex flex-col items-center justify-center gap-2" style={{ background: 'var(--pill-active)' }}>
                    <div className="glass-strong w-11 h-11 flex items-center justify-center">
                      <Lock className="w-5 h-5" />
                    </div>
                    <span className="text-[11px] font-medium">Password Protected</span>
                  </div>
                ) : al.coverAssetId ? (
                  <img src={`/api/assets/${al.coverAssetId}/thumb`} alt={al.name} loading="lazy" className="w-full h-full object-cover" />
                ) : (
                  <FolderOpen className="w-7 h-7 opacity-40" />
                )}
              </div>

              <div className="flex items-center justify-between px-1.5">
                <div className="min-w-0">
                  <div className="text-sm font-semibold truncate">{al.name}</div>
                  <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                    {al.isLocked ? 'Locked · Tap to open' : `${al.assetCount} item${al.assetCount === 1 ? '' : 's'}`}
                  </div>
                </div>
                {al.isLocked && (
                  <span className="inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    <Lock className="w-3 h-3" />
                    Locked
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create Album Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--backdrop)', backdropFilter: 'blur(18px)' }}>
          <form onSubmit={handleCreate} autoComplete="off" className="glass-strong rounded-3xl p-6 w-full max-w-sm space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Create Album</h3>
              <button
                type="button"
                onClick={() => {
                  setShowCreate(false)
                  setName('')
                  setUsePassword(false)
                  setPassword('')
                }}
                className="btn-plain p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <input
                required
                autoFocus
                name="album_title"
                autoComplete="off"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Album name"
                className="glass-input w-full px-3.5 py-2.5 rounded-xl text-base sm:text-xs outline-none"
              />

              <label className="flex items-center gap-2 text-xs cursor-pointer select-none pt-1">
                <input
                  type="checkbox"
                  checked={usePassword}
                  onChange={(e) => {
                    const checked = e.target.checked
                    setUsePassword(checked)
                    if (!checked) setPassword('')
                  }}
                />
                <Lock className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                <span>Password secured</span>
              </label>

              {usePassword && (
                <div className="pt-1">
                  <input
                    required
                    type="password"
                    name="album_secret"
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter album password"
                    className="glass-input w-full px-3.5 py-2.5 rounded-xl text-base sm:text-xs outline-none"
                  />
                </div>
              )}
            </div>

            <div className="flex justify-end gap-4 pt-1 text-xs">
              <button
                type="button"
                onClick={() => {
                  setShowCreate(false)
                  setName('')
                  setUsePassword(false)
                  setPassword('')
                }}
                className="btn-plain py-1"
              >
                Cancel
              </button>
              <button type="submit" className="btn-plain btn-accent py-1">
                Create Album
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Unlock Album Modal */}
      {unlockTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--backdrop)', backdropFilter: 'blur(18px)' }}>
          <form onSubmit={handleUnlock} autoComplete="off" className="glass-strong rounded-3xl p-6 w-full max-w-xs space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Lock className="w-4 h-4" />
                <span>Unlock "{unlockTarget.name}"</span>
              </div>
              <button type="button" onClick={() => setUnlockTarget(null)} className="btn-plain p-1">
                <X className="w-4 h-4" />
              </button>
            </div>
            <input
              type="password"
              name="album_unlock_pw"
              autoComplete="new-password"
              autoFocus
              required
              value={unlockPw}
              onChange={(e) => setUnlockPw(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleUnlock(e)
                }
              }}
              placeholder="Enter album password"
              className="glass-input w-full px-3.5 py-2.5 rounded-xl text-base sm:text-xs outline-none"
            />
            {unlockErr && <div className="text-xs text-rose-400">{unlockErr}</div>}
            <div className="flex justify-end gap-4 text-xs">
              <button type="button" onClick={() => setUnlockTarget(null)} className="btn-plain py-1">
                Cancel
              </button>
              <button type="submit" className="btn-plain btn-accent py-1">
                Unlock
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
