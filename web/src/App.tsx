import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  FileText,
  FolderHeart,
  Heart,
  Image as ImageIcon,
  LogOut,
  Moon,
  Search,
  Settings,
  Sun,
  Upload,
} from 'lucide-react'
import { Album, api, Asset, formatDuration, StatusResponse } from './api'
import { AuthGate } from './components/AuthGate'
import { Lightbox } from './components/Lightbox'
import { AlbumsView } from './components/AlbumsView'
import { FilesView } from './components/FilesView'
import { SettingsModal } from './components/SettingsModal'
import { PublicShareView } from './components/PublicShareView'

type Tab = 'photos' | 'albums' | 'files'
type MediaFilter = 'media' | 'image' | 'video' | 'favorites'

export default function App() {
  // Handle public share route /s/:token
  const shareMatch = window.location.pathname.match(/^\/s\/([a-zA-Z0-9]+)$/)
  if (shareMatch) {
    return <PublicShareView token={shareMatch[1]} />
  }

  return <LumaApp />
}

function LumaApp() {
  const [status, setStatus] = useState<StatusResponse | null>(null)
  const [tab, setTab] = useState<Tab>('photos')
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('luma-theme')
    return saved === 'light' ? 'light' : 'dark'
  })

  const [mediaFilter, setMediaFilter] = useState<MediaFilter>('media')
  const [search, setSearch] = useState('')
  const [activeTag, setActiveTag] = useState('')

  const [mediaAssets, setMediaAssets] = useState<Asset[]>([])
  const [fileAssets, setFileAssets] = useState<Asset[]>([])
  const [albums, setAlbums] = useState<Album[]>([])
  const [tags, setTags] = useState<{ name: string; count: number }[]>([])

  const [lightbox, setLightbox] = useState<{ assets: Asset[]; index: number } | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [uploadPct, setUploadPct] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [toast, setToast] = useState('')

  const fileInputRef = useRef<HTMLInputElement>(null)
  const uploadAlbumRef = useRef<string | undefined>(undefined)
  const toastTimer = useRef<number | undefined>(undefined)

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(''), 3200)
  }, [])

  useEffect(() => {
    document.documentElement.classList.toggle('theme-dark', theme === 'dark')
    document.documentElement.classList.toggle('theme-light', theme === 'light')
    localStorage.setItem('luma-theme', theme)
  }, [theme])

  const loadStatus = useCallback(async () => {
    const s = await api.status()
    setStatus(s)
    return s
  }, [])

  const loadLibrary = useCallback(async () => {
    const [mRes, fRes, aRes, tRes] = await Promise.all([
      api.listAssets({
        kind: mediaFilter === 'favorites' ? 'media' : mediaFilter,
        favorite: mediaFilter === 'favorites',
        q: search,
        tag: activeTag,
      }),
      api.listAssets({ kind: 'file', q: search }),
      api.listAlbums(),
      api.listTags(),
    ])
    setMediaAssets(mRes.assets)
    setFileAssets(fRes.assets)
    setAlbums(aRes.albums)
    setTags(tRes.tags)
  }, [mediaFilter, search, activeTag])

  useEffect(() => {
    loadStatus().then((s) => {
      if (s.authenticated) loadLibrary()
    })
  }, [loadStatus])

  useEffect(() => {
    if (status?.authenticated) {
      const id = window.setTimeout(() => loadLibrary(), 120)
      return () => window.clearTimeout(id)
    }
  }, [status?.authenticated, loadLibrary])

  const groupedMedia = useMemo(() => {
    const map = new Map<string, Asset[]>()
    for (const a of mediaAssets) {
      const arr = map.get(a.dateGroup) || []
      arr.push(a)
      map.set(a.dateGroup, arr)
    }
    return Array.from(map.entries())
  }, [mediaAssets])

  async function handleFilesUpload(fileList: FileList | File[], albumId?: string) {
    const arr = Array.from(fileList)
    if (arr.length === 0) return
    setUploadPct(1)
    try {
      const res = await api.uploadFiles(arr, albumId, setUploadPct)
      const added = res.uploaded.filter((u) => !u.duplicate).length
      const dupes = res.uploaded.filter((u) => u.duplicate).length
      const msg =
        dupes > 0
          ? `Uploaded ${added} new file(s) (${dupes} duplicate skipped)`
          : `Uploaded ${added} file(s)`
      showToast(msg)
      await Promise.all([loadStatus(), loadLibrary()])
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Upload failed')
    } finally {
      setUploadPct(null)
      uploadAlbumRef.current = undefined
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  function triggerUpload(albumId?: string) {
    uploadAlbumRef.current = albumId
    fileInputRef.current?.click()
  }

  if (!status) {
    return (
      <div className="min-h-screen flex items-center justify-center text-xs" style={{ color: 'var(--text-secondary)' }}>
        Loading Luma...
      </div>
    )
  }

  if (!status.setup || !status.authenticated) {
    return (
      <AuthGate
        isSetup={status.setup}
        onSuccess={async () => {
          await loadStatus()
          await loadLibrary()
        }}
      />
    )
  }

  const lanLabel = status.lanUrls[0]?.replace(/^https?:\/\//, '') || 'Local'

  return (
    <div
      className="min-h-screen flex flex-col"
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        if (e.dataTransfer.files.length > 0) {
          handleFilesUpload(e.dataTransfer.files)
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) handleFilesUpload(e.target.files, uploadAlbumRef.current)
        }}
      />

      {/* Top Floating Translucent Header */}
      <header className="sticky top-0 z-30 px-4 sm:px-6 pt-4 pb-2">
        <div className="max-w-6xl mx-auto glass rounded-2xl px-4 py-2.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className="w-8 h-8 rounded-xl flex items-center justify-center font-semibold text-xs text-white shrink-0"
              style={{ background: 'linear-gradient(135deg, #6da3ff, #a78bfa)' }}
            >
              L
            </div>
            <span className="font-semibold tracking-tight text-sm">Luma</span>
            <button
              onClick={() => setShowSettings(true)}
              className="hidden md:inline-flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-full cursor-pointer hover:opacity-90"
              style={{ background: 'var(--pill-active)', color: 'var(--text-secondary)' }}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              {lanLabel}
            </button>
          </div>

          {/* Desktop Navigation Pills */}
          <nav className="hidden sm:flex items-center gap-1 text-xs">
            {(
              [
                ['photos', 'Photos', ImageIcon],
                ['albums', 'Albums', FolderHeart],
                ['files', 'Files', FileText],
              ] as const
            ).map(([key, label, Icon]) => {
              const active = tab === key
              return (
                <button
                  key={key}
                  onClick={() => setTab(key)}
                  className="px-3.5 py-1.5 rounded-xl font-medium inline-flex items-center gap-1.5 transition cursor-pointer"
                  style={{
                    background: active ? 'var(--pill-active)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {label}
                </button>
              )
            })}
          </nav>

          {/* Right Actions */}
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              title="Toggle Dark / Light Frosted Glass"
              className="w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer hover:opacity-85"
              style={{ background: 'var(--pill-active)' }}
            >
              {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
            <button
              onClick={() => setShowSettings(true)}
              title="Connect Phone & Settings"
              className="w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer hover:opacity-85"
              style={{ background: 'var(--pill-active)' }}
            >
              <Settings className="w-4 h-4" />
            </button>
            {status.authMode === 'password' && (
              <button
                onClick={async () => {
                  await api.logout()
                  loadStatus()
                }}
                title="Lock Luma"
                className="hidden sm:flex w-9 h-9 rounded-xl items-center justify-center cursor-pointer hover:opacity-85"
                style={{ background: 'var(--pill-active)' }}
              >
                <LogOut className="w-4 h-4" />
              </button>
            )}
            <button
              onClick={() => triggerUpload()}
              className="px-3.5 py-2 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer hover:opacity-95"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 pt-4 pb-28 sm:pb-12">
        {tab === 'photos' && (
          <div className="space-y-7">
            {/* Search & Filter Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="glass rounded-2xl px-3.5 py-2.5 flex items-center gap-2.5 w-full sm:w-80">
                <Search className="w-4 h-4 opacity-55 shrink-0" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search MM/DD/YYYY, camera, tag, name..."
                  className="bg-transparent outline-none text-xs w-full"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {(
                  [
                    ['media', 'All'],
                    ['image', 'Photos'],
                    ['video', 'Videos'],
                    ['favorites', 'Favorites'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    onClick={() => setMediaFilter(k)}
                    className="px-3 py-1.5 rounded-full transition cursor-pointer"
                    style={{
                      background: mediaFilter === k ? 'var(--pill-active)' : 'transparent',
                      color: mediaFilter === k ? 'var(--text-primary)' : 'var(--text-secondary)',
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Optional Tag Chips */}
            {tags.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {activeTag && (
                  <button
                    onClick={() => setActiveTag('')}
                    className="px-2.5 py-1 rounded-full cursor-pointer"
                    style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    #{activeTag} ×
                  </button>
                )}
                {tags
                  .filter((t) => t.name !== activeTag)
                  .slice(0, 10)
                  .map((t) => (
                    <button
                      key={t.name}
                      onClick={() => setActiveTag(t.name)}
                      className="glass px-2.5 py-1 rounded-full cursor-pointer hover:opacity-90"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      #{t.name}
                    </button>
                  ))}
              </div>
            )}

            {/* Empty State */}
            {groupedMedia.length === 0 ? (
              <div className="glass rounded-3xl p-12 sm:p-16 text-center space-y-4">
                <ImageIcon className="w-9 h-9 mx-auto opacity-45" />
                <div className="text-base font-semibold">Your library is ready</div>
                <p className="text-xs max-w-sm mx-auto" style={{ color: 'var(--text-secondary)' }}>
                  Drag & drop photos or videos anywhere on this window, tap Upload from your phone, or connect an existing folder in Settings.
                </p>
                <div className="flex items-center justify-center gap-2.5 pt-2">
                  <button
                    onClick={() => triggerUpload()}
                    className="px-4 py-2.5 rounded-xl text-xs font-medium cursor-pointer"
                    style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    Upload Media
                  </button>
                  <button
                    onClick={() => setShowSettings(true)}
                    className="glass px-4 py-2.5 rounded-xl text-xs font-medium cursor-pointer"
                  >
                    Connect Phone (QR)
                  </button>
                </div>
              </div>
            ) : (
              groupedMedia.map(([dateStr, items]) => (
                <section key={dateStr} className="space-y-3.5">
                  <div className="flex items-baseline justify-between px-0.5">
                    <h2 className="text-sm font-semibold tracking-tight">{dateStr}</h2>
                    <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      {items.length} item{items.length === 1 ? '' : 's'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3.5 sm:gap-4">
                    {items.map((a) => {
                      const flatIndex = mediaAssets.findIndex((x) => x.id === a.id)
                      return (
                        <div
                          key={a.id}
                          onClick={() => setLightbox({ assets: mediaAssets, index: flatIndex })}
                          className="photo-tile aspect-[4/3] cursor-pointer"
                        >
                          <img
                            src={`/api/assets/${a.id}/thumb`}
                            alt={a.origName}
                            loading="lazy"
                            className="w-full h-full object-cover"
                          />
                          {a.isFavorite && (
                            <div className="absolute top-2.5 right-2.5 glass w-7 h-7 rounded-full flex items-center justify-center">
                              <Heart className="w-3.5 h-3.5" fill="#fb7185" color="#fb7185" />
                            </div>
                          )}
                          {a.kind === 'video' && (
                            <div className="absolute bottom-2.5 right-2.5 glass px-2 py-0.5 rounded-lg text-[11px] font-mono">
                              ▶ {formatDuration(a.durationSec)}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </section>
              ))
            )}
          </div>
        )}

        {tab === 'albums' && (
          <AlbumsView
            albums={albums}
            onRefresh={loadLibrary}
            onOpenAsset={(assets, index) => setLightbox({ assets, index })}
            onUploadToAlbum={(id) => triggerUpload(id)}
            onToast={showToast}
          />
        )}

        {tab === 'files' && (
          <FilesView
            files={fileAssets}
            onUploadClick={() => triggerUpload()}
            onRefresh={loadLibrary}
            onToast={showToast}
          />
        )}
      </main>

      {/* Mobile Floating Bottom Glass Pill Navigation */}
      <nav className="sm:hidden fixed bottom-4 inset-x-4 z-30">
        <div className="glass-strong rounded-2xl px-2 py-2 flex items-center justify-around text-xs">
          {(
            [
              ['photos', 'Photos', ImageIcon],
              ['albums', 'Albums', FolderHeart],
              ['files', 'Files', FileText],
            ] as const
          ).map(([key, label, Icon]) => {
            const active = tab === key
            return (
              <button
                key={key}
                onClick={() => setTab(key)}
                className="px-4 py-2 rounded-xl font-medium inline-flex items-center gap-1.5 transition cursor-pointer"
                style={{
                  background: active ? 'var(--pill-active)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
              >
                <Icon className="w-4 h-4" />
                <span>{label}</span>
              </button>
            )
          })}
        </div>
      </nav>

      {/* Drag & Drop Fullscreen Overlay */}
      {dragging && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-6 pointer-events-none"
          style={{ background: 'var(--backdrop)', backdropFilter: 'blur(16px)' }}
        >
          <div className="glass-strong rounded-3xl p-10 text-center space-y-2 border-2 border-dashed" style={{ borderColor: 'var(--accent)' }}>
            <Upload className="w-9 h-9 mx-auto" style={{ color: 'var(--accent)' }} />
            <div className="text-base font-semibold">Drop files to upload to Luma</div>
            <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Photos, videos, or any file · Auto-sorted into MM/DD/YYYY with deduplication
            </div>
          </div>
        </div>
      )}

      {/* Upload Progress Pill */}
      {uploadPct !== null && (
        <div className="fixed bottom-20 sm:bottom-6 left-1/2 -translate-x-1/2 z-40 glass-strong rounded-2xl px-4 py-2.5 flex items-center gap-3 text-xs">
          <span>Uploading...</span>
          <div className="w-28 h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--pill-active)' }}>
            <div className="h-full transition-all" style={{ width: `${uploadPct}%`, background: 'var(--accent)' }} />
          </div>
          <span className="font-mono">{uploadPct}%</span>
        </div>
      )}

      {/* Toast */}
      {toast && (
        <div className="fixed bottom-20 sm:bottom-6 right-5 z-50 glass-strong rounded-2xl px-4 py-2.5 text-xs max-w-xs">
          {toast}
        </div>
      )}

      {/* Lightbox */}
      {lightbox && (
        <Lightbox
          assets={lightbox.assets}
          index={lightbox.index}
          albums={albums}
          onClose={() => setLightbox(null)}
          onIndexChange={(i) => setLightbox((prev) => (prev ? { ...prev, index: i } : null))}
          onAssetUpdated={(updated) => {
            setLightbox((prev) =>
              prev ? { ...prev, assets: prev.assets.map((x) => (x.id === updated.id ? updated : x)) } : null
            )
            loadLibrary()
          }}
          onAssetDeleted={(id) => {
            setLightbox((prev) => {
              if (!prev) return null
              const next = prev.assets.filter((x) => x.id !== id)
              if (next.length === 0) return null
              return { assets: next, index: Math.min(prev.index, next.length - 1) }
            })
            loadLibrary()
            loadStatus()
          }}
          onToast={showToast}
        />
      )}

      {/* Settings / Connect Modal */}
      {showSettings && (
        <SettingsModal
          status={status}
          onClose={() => setShowSettings(false)}
          onLibraryChanged={() => {
            loadStatus()
            loadLibrary()
          }}
          onToast={showToast}
        />
      )}
    </div>
  )
}
