import { useEffect, useState } from 'react'
import { ArrowLeft, FolderOpen, Lock, Plus, Trash2, Unlock, Upload, X } from 'lucide-react'
import { Album, api, Asset, formatDuration } from '../api'

interface Props {
  albums: Album[]
  initialAlbumId?: string | null
  onClearInitialAlbum?: () => void
  onRefresh: () => void
  onOpenAsset: (assets: Asset[], index: number) => void
  onUploadToAlbum: (albumId: string) => void
  onToast: (msg: string) => void
}

export function AlbumsView({ albums, initialAlbumId, onClearInitialAlbum, onRefresh, onOpenAsset, onUploadToAlbum, onToast }: Props) {
  const [showCreate, setShowCreate] = useState(false)
  const [name, setName] = useState('')
  const [usePassword, setUsePassword] = useState(false)
  const [password, setPassword] = useState('')
  const [hideFromTimeline, setHideFromTimeline] = useState(true)

  const [unlockTarget, setUnlockTarget] = useState<Album | null>(null)
  const [unlockPw, setUnlockPw] = useState('')
  const [unlockErr, setUnlockErr] = useState('')

  const [activeAlbum, setActiveAlbum] = useState<Album | null>(null)
  const [albumAssets, setAlbumAssets] = useState<Asset[]>([])

  useEffect(() => {
    if (!initialAlbumId) return
    const found = albums.find((a) => a.id === initialAlbumId)
    if (found) {
      void openAlbum(found)
      onClearInitialAlbum?.()
    }
  }, [initialAlbumId, albums])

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
    const pw = usePassword ? password : ''
    if (usePassword && !pw) return
    try {
      await api.createAlbum({
        name: name.trim(),
        password: pw || undefined,
        hideFromTimeline: pw ? hideFromTimeline : false,
      })
      setShowCreate(false)
      setName('')
      setUsePassword(false)
      setPassword('')
      setHideFromTimeline(true)
      onRefresh()
      onToast(pw ? 'Password-locked album created' : 'Album created')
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

  async function deleteAlbum(al: Album) {
    if (!confirm(`Delete album "${al.name}"? (Photos stay in your library.)`)) return
    await api.deleteAlbum(al.id)
    setActiveAlbum(null)
    onRefresh()
    onToast('Album deleted')
  }

  if (activeAlbum) {
    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button onClick={() => setActiveAlbum(null)} className="btn-plain p-1">
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold tracking-tight">{activeAlbum.name}</h2>
                {activeAlbum.isLocked && (
                  <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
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

          <div className="flex items-center gap-4 text-xs">
            <button onClick={() => onUploadToAlbum(activeAlbum.id)} className="btn-plain btn-accent py-1 inline-flex items-center gap-1.5">
              <Upload className="w-3.5 h-3.5" /> Add Media
            </button>
            {activeAlbum.isLocked && (
              <button onClick={() => lockNow(activeAlbum)} className="btn-plain py-1 inline-flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5" /> Lock Now
              </button>
            )}
            <button onClick={() => deleteAlbum(activeAlbum)} className="btn-plain btn-danger p-1" title="Delete album">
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
          <div className="justified-grid" style={{ ['--row-h' as string]: '170px' }}>
            {albumAssets.map((a, idx) => {
              const ar = a.width > 0 && a.height > 0 ? Math.min(2.6, Math.max(0.45, a.width / a.height)) : 1.333
              return (
                <div
                  key={a.id}
                  onClick={() => onOpenAsset(albumAssets, idx)}
                  className="justified-tile"
                  style={{ ['--ar' as string]: ar }}
                >
                  <img src={`/api/assets/${a.id}/thumb?size=md`} alt={a.origName} loading="lazy" decoding="async" />
                  {a.kind === 'video' && (
                    <div className="absolute bottom-1 right-1 bg-black/55 text-white px-1.5 py-0.5 text-[10px] font-mono rounded-sm">
                      ▶ {formatDuration(a.durationSec)}
                    </div>
                  )}
                </div>
              )
            })}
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
            Organize collections, share public links, or lock private albums with a password.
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
                      style={{ background: 'var(--pill-active)' }}
                    >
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
                      {lockedClosed ? 'Locked · Tap to unlock' : `${al.assetCount} item${al.assetCount === 1 ? '' : 's'}`}
                    </div>
                  </div>
                  {al.isLocked && (
                    <span className="inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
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
                className="glass-input w-full px-3.5 py-2.5 rounded-xl text-xs outline-none"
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
                <div className="space-y-2.5 pt-1">
                  <input
                    required
                    type="password"
                    name="album_secret"
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter album password"
                    className="glass-input w-full px-3.5 py-2.5 rounded-xl text-xs outline-none"
                  />
                  <label className="flex items-center gap-2 text-xs cursor-pointer select-none" style={{ color: 'var(--text-secondary)' }}>
                    <input type="checkbox" checked={hideFromTimeline} onChange={(e) => setHideFromTimeline(e.target.checked)} />
                    Hide items from main Photos gallery while locked
                  </label>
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
          <form onSubmit={handleUnlock} className="glass-strong rounded-3xl p-6 w-full max-w-xs space-y-4">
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
              autoFocus
              required
              value={unlockPw}
              onChange={(e) => setUnlockPw(e.target.value)}
              placeholder="Enter album password"
              className="glass-input w-full px-3.5 py-2.5 rounded-xl text-xs outline-none"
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
