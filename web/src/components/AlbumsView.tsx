import { useState } from 'react'
import { ArrowLeft, FolderOpen, Lock, Plus, Share2, Trash2, Unlock, Upload, X } from 'lucide-react'
import { Album, api, Asset, formatDuration } from '../api'

interface Props {
  albums: Album[]
  onRefresh: () => void
  onOpenAsset: (assets: Asset[], index: number) => void
  onUploadToAlbum: (albumId: string) => void
  onToast: (msg: string) => void
}

export function AlbumsView({ albums, onRefresh, onOpenAsset, onUploadToAlbum, onToast }: Props) {
  const [showCreate, setShowCreate] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [password, setPassword] = useState('')
  const [hideFromTimeline, setHideFromTimeline] = useState(true)

  const [unlockTarget, setUnlockTarget] = useState<Album | null>(null)
  const [unlockPw, setUnlockPw] = useState('')
  const [unlockErr, setUnlockErr] = useState('')

  const [activeAlbum, setActiveAlbum] = useState<Album | null>(null)
  const [albumAssets, setAlbumAssets] = useState<Asset[]>([])

  async function openAlbum(al: Album) {
    if (al.isLocked && !al.unlocked) {
      setUnlockTarget(al)
      setUnlockPw('')
      setUnlockErr('')
      return
    }
    try {
      const res = await api.getAlbumAssets(al.id)
      setActiveAlbum(res.album)
      setAlbumAssets(res.assets)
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
      onRefresh()
      const res = await api.getAlbumAssets(target.id)
      setActiveAlbum(res.album)
      setAlbumAssets(res.assets)
      onToast(`Unlocked "${target.name}"`)
    } catch (err) {
      setUnlockErr(err instanceof Error ? err.message : 'Incorrect password')
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) return
    try {
      await api.createAlbum({
        name: name.trim(),
        description: description.trim(),
        password: password || undefined,
        hideFromTimeline: password ? hideFromTimeline : false,
      })
      setShowCreate(false)
      setName('')
      setDescription('')
      setPassword('')
      setHideFromTimeline(true)
      onRefresh()
      onToast(password ? 'Password-locked album created' : 'Album created')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Create failed')
    }
  }

  async function lockNow(al: Album) {
    await api.lockAlbum(al.id)
    setActiveAlbum(null)
    setAlbumAssets([])
    onRefresh()
    onToast(`Locked "${al.name}"`)
  }

  async function shareAlbum(al: Album) {
    try {
      const res = await api.createShare({ targetType: 'album', targetId: al.id })
      const url = `${window.location.origin}${res.url}`
      await navigator.clipboard?.writeText(url).catch(() => {})
      onToast(`Share link copied: ${url}`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Share failed')
    }
  }

  async function deleteAlbum(al: Album) {
    if (!confirm(`Delete album "${al.name}"? (Photos stay in your library.)`)) return
    await api.deleteAlbum(al.id)
    setActiveAlbum(null)
    onRefresh()
    onToast('Album deleted')
  }

  if (activeAlbum) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              onClick={() => setActiveAlbum(null)}
              className="glass w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer hover:opacity-85"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold tracking-tight">{activeAlbum.name}</h2>
                {activeAlbum.isLocked && (
                  <span className="text-[11px] px-2 py-0.5 rounded-full" style={{ background: 'var(--pill-active)' }}>
                    🔓 Unlocked
                  </span>
                )}
              </div>
              {activeAlbum.description && (
                <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  {activeAlbum.description}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => onUploadToAlbum(activeAlbum.id)}
              className="glass px-3 py-2 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" /> Add Media
            </button>
            <button
              onClick={() => shareAlbum(activeAlbum)}
              className="glass px-3 py-2 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Share2 className="w-3.5 h-3.5" /> Share
            </button>
            {activeAlbum.isLocked && (
              <button
                onClick={() => lockNow(activeAlbum)}
                className="glass px-3 py-2 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Lock className="w-3.5 h-3.5" /> Lock Now
              </button>
            )}
            <button
              onClick={() => deleteAlbum(activeAlbum)}
              className="glass w-9 h-9 rounded-xl flex items-center justify-center text-rose-400 cursor-pointer"
              title="Delete album"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        </div>

        {albumAssets.length === 0 ? (
          <div className="glass rounded-3xl p-12 text-center space-y-2">
            <FolderOpen className="w-8 h-8 mx-auto opacity-50" />
            <div className="text-sm font-medium">This album is empty</div>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Upload directly into this album or add existing photos from the Lightbox.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3.5">
            {albumAssets.map((a, idx) => (
              <div
                key={a.id}
                onClick={() => onOpenAsset(albumAssets, idx)}
                className="photo-tile aspect-[4/3] cursor-pointer"
              >
                <img
                  src={`/api/assets/${a.id}/thumb`}
                  alt={a.origName}
                  loading="lazy"
                  className="w-full h-full object-cover"
                />
                {a.kind === 'video' && (
                  <div className="absolute bottom-2.5 right-2.5 glass px-2 py-0.5 rounded-lg text-[11px] font-mono">
                    ▶ {formatDuration(a.durationSec)}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">Albums</h2>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Organize collections, share public links, or lock private albums with a password.
          </p>
        </div>
        <button
          onClick={() => setShowCreate(true)}
          className="px-3.5 py-2 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
          style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
        >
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
          {albums.map((al) => {
            const lockedClosed = al.isLocked && !al.unlocked
            return (
              <div
                key={al.id}
                onClick={() => openAlbum(al)}
                className="glass rounded-3xl p-3 space-y-3 cursor-pointer hover:scale-[1.01] transition"
              >
                <div className="aspect-[16/10] rounded-2xl overflow-hidden relative flex items-center justify-center" style={{ background: 'var(--pill-active)' }}>
                  {lockedClosed ? (
                    <div
                      className="w-full h-full flex flex-col items-center justify-center gap-2"
                      style={{ background: 'linear-gradient(135deg, rgba(99,102,241,0.32), rgba(236,72,153,0.24))' }}
                    >
                      <div className="glass-strong w-11 h-11 rounded-2xl flex items-center justify-center">
                        <Lock className="w-5 h-5" />
                      </div>
                      <span className="text-[11px] font-medium">Password Protected</span>
                    </div>
                  ) : al.coverAssetId ? (
                    <img
                      src={`/api/assets/${al.coverAssetId}/thumb`}
                      alt={al.name}
                      loading="lazy"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <FolderOpen className="w-7 h-7 opacity-40" />
                  )}
                </div>

                <div className="flex items-center justify-between px-1.5">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold truncate">{al.name}</div>
                    <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      {lockedClosed ? 'Locked · Tap to unlock' : `${al.assetCount} item${al.assetCount === 1 ? '' : 's'}`}
                    </div>
                  </div>
                  {al.isLocked && (
                    <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-lg" style={{ background: 'var(--pill-active)' }}>
                      {lockedClosed ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                      {lockedClosed ? 'Locked' : 'Open'}
                    </span>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Create Album Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--backdrop)', backdropFilter: 'blur(18px)' }}>
          <form onSubmit={handleCreate} className="glass-strong rounded-3xl p-6 w-full max-w-sm space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Create Album</h3>
              <button type="button" onClick={() => setShowCreate(false)} className="opacity-70 hover:opacity-100 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <input
                required
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Album name (e.g. Summer Trip, Private Vault)"
                className="glass-input w-full px-3.5 py-2.5 rounded-xl text-xs outline-none"
              />
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Description (optional)"
                className="glass-input w-full px-3.5 py-2.5 rounded-xl text-xs outline-none"
              />
              <div className="pt-2 border-t space-y-2.5" style={{ borderColor: 'var(--glass-border)' }}>
                <div className="flex items-center gap-1.5 text-xs font-medium">
                  <Lock className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                  <span>Password Lock (Optional)</span>
                </div>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Leave blank for unlocked album"
                  className="glass-input w-full px-3.5 py-2.5 rounded-xl text-xs outline-none"
                />
                {password && (
                  <label className="flex items-center gap-2 text-xs cursor-pointer select-none" style={{ color: 'var(--text-secondary)' }}>
                    <input
                      type="checkbox"
                      checked={hideFromTimeline}
                      onChange={(e) => setHideFromTimeline(e.target.checked)}
                      className="rounded"
                    />
                    Hide items from main Photos timeline while locked
                  </label>
                )}
              </div>
            </div>

            <button
              type="submit"
              className="w-full py-2.5 rounded-xl text-xs font-medium cursor-pointer"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              Create Album
            </button>
          </form>
        </div>
      )}

      {/* Unlock Album Modal */}
      {unlockTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--backdrop)', backdropFilter: 'blur(18px)' }}>
          <form onSubmit={handleUnlock} className="glass-strong rounded-3xl p-6 w-full max-w-xs space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Lock className="w-4 h-4" />
                <span>Unlock "{unlockTarget.name}"</span>
              </div>
              <button type="button" onClick={() => setUnlockTarget(null)} className="opacity-70 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <input
              type="password"
              autoFocus
              required
              value={unlockPw}
              onChange={(e) => setUnlockPw(e.target.value)}
              placeholder="Enter album password"
              className="glass-input w-full px-3.5 py-2.5 rounded-xl text-xs outline-none"
            />
            {unlockErr && <div className="text-xs text-rose-400">{unlockErr}</div>}
            <button
              type="submit"
              className="w-full py-2.5 rounded-xl text-xs font-medium cursor-pointer"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              Unlock
            </button>
          </form>
        </div>
      )}
    </div>
  )
}
