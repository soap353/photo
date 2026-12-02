import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  FileText,
  FolderHeart,
  Heart,
  Image as ImageIcon,
  LogOut,
  Search,
  Settings,
  SlidersHorizontal,
  Upload,
  ZoomIn,
  ZoomOut,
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
type SortOption =
  | 'taken_desc'
  | 'taken_asc'
  | 'added_desc'
  | 'added_asc'
  | 'name_asc'
  | 'name_desc'
  | 'size_desc'
  | 'size_asc'

const SORT_LABELS: Record<SortOption, string> = {
  taken_desc: 'Date Created (Newest)',
  taken_asc: 'Date Created (Oldest)',
  added_desc: 'Date Added (Newest)',
  added_asc: 'Date Added (Oldest)',
  name_asc: 'Name (A–Z)',
  name_desc: 'Name (Z–A)',
  size_desc: 'Size (Largest)',
  size_asc: 'Size (Smallest)',
}

export default function App() {
  const shareMatch = window.location.pathname.match(/^\/s\/([a-zA-Z0-9]+)$/)
  if (shareMatch) {
    return <PublicShareView token={shareMatch[1]} />
  }
  return <LumaApp />
}

function LumaApp() {
  const [status, setStatus] = useState<StatusResponse | null>(null)
  const [tab, setTab] = useState<Tab>('photos')
  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    localStorage.getItem('luma-theme') === 'light' ? 'light' : 'dark'
  )

  const [isMobile, setIsMobile] = useState(() => window.innerWidth < 640)
  // cols = number of square tiles per row (higher = zoomed out, lower = zoomed in)
  const [cols, setCols] = useState<number>(() => {
    const saved = Number(localStorage.getItem('luma-zoom-cols'))
    if (saved >= 2 && saved <= 12) return saved
    return window.innerWidth < 640 ? 4 : 7
  })

  const [mediaFilter, setMediaFilter] = useState<MediaFilter>('media')
  const [sortBy, setSortBy] = useState<SortOption>('taken_desc')
  const [search, setSearch] = useState('')
  const [activeTag, setActiveTag] = useState('')
  const [showFilterMenu, setShowFilterMenu] = useState(false)

  const [mediaAssets, setMediaAssets] = useState<Asset[]>([])
  const [fileAssets, setFileAssets] = useState<Asset[]>([])
  const [albums, setAlbums] = useState<Album[]>([])
  const [tags, setTags] = useState<{ name: string; count: number }[]>([])

  const [lightbox, setLightbox] = useState<{ assets: Asset[]; index: number } | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [uploadPct, setUploadPct] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [toast, setToast] = useState('')
  const [scrollDate, setScrollDate] = useState('')

  const fileInputRef = useRef<HTMLInputElement>(null)
  const uploadAlbumRef = useRef<string | undefined>(undefined)
  const toastTimer = useRef<number | undefined>(undefined)
  const scrollTimer = useRef<number | undefined>(undefined)
  const gridRef = useRef<HTMLDivElement>(null)
  const pinchStartDist = useRef<number | null>(null)
  const pinchStartCols = useRef<number>(cols)
  const filterMenuRef = useRef<HTMLDivElement>(null)

  const minCols = 2
  const maxCols = isMobile ? 6 : 12
  const clampedCols = Math.min(maxCols, Math.max(minCols, cols))
  // Use ultra-light 160px thumbnails when zoomed out; sharper 640px when zoomed in
  const useSmallThumb = isMobile ? clampedCols >= 4 : clampedCols >= 6

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(''), 3200)
  }, [])

  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 640)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    localStorage.setItem('luma-zoom-cols', String(clampedCols))
  }, [clampedCols])

  useEffect(() => {
    document.documentElement.classList.toggle('theme-dark', theme === 'dark')
    document.documentElement.classList.toggle('theme-light', theme === 'light')
    localStorage.setItem('luma-theme', theme)
  }, [theme])

  // Close filter dropdown on outside click
  useEffect(() => {
    if (!showFilterMenu) return
    const onClick = (e: MouseEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(e.target as Node)) {
        setShowFilterMenu(false)
      }
    }
    window.addEventListener('mousedown', onClick)
    return () => window.removeEventListener('mousedown', onClick)
  }, [showFilterMenu])

  // Ctrl/Cmd + Wheel smooth zoom on the gallery
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (tab !== 'photos' || lightbox || showSettings) return
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      setCols((c) => {
        const next = e.deltaY > 0 ? c + 1 : c - 1
        return Math.min(maxCols, Math.max(minCols, next))
      })
    }
    window.addEventListener('wheel', onWheel, { passive: false })
    return () => window.removeEventListener('wheel', onWheel)
  }, [tab, lightbox, showSettings, maxCols])

  // Brief floating translucent date pill while scrolling the dense wall
  useEffect(() => {
    const onScroll = () => {
      if (tab !== 'photos' || mediaAssets.length === 0 || !gridRef.current) return
      const rect = gridRef.current.getBoundingClientRect()
      const tileWidth = rect.width / clampedCols
      const scrolledIntoGrid = Math.max(0, 120 - rect.top)
      const rowIdx = Math.floor(scrolledIntoGrid / Math.max(1, tileWidth))
      const assetIdx = Math.min(mediaAssets.length - 1, Math.max(0, rowIdx * clampedCols))
      const a = mediaAssets[assetIdx]
      if (a) {
        const label =
          sortBy.startsWith('added_')
            ? new Date(a.createdAt).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' })
            : a.dateGroup
        setScrollDate(label)
        window.clearTimeout(scrollTimer.current)
        scrollTimer.current = window.setTimeout(() => setScrollDate(''), 1100)
      }
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [tab, mediaAssets, clampedCols, sortBy])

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
        sort: sortBy,
      }),
      api.listAssets({ kind: 'file', q: search, sort: sortBy }),
      api.listAlbums(),
      api.listTags(),
    ])
    setMediaAssets(mRes.assets)
    setFileAssets(fRes.assets)
    setAlbums(aRes.albums)
    setTags(tRes.tags)
  }, [mediaFilter, search, activeTag, sortBy])

  useEffect(() => {
    loadStatus().then((s) => {
      if (s.authenticated) loadLibrary()
    })
  }, [loadStatus])

  useEffect(() => {
    if (status?.authenticated) {
      const id = window.setTimeout(() => loadLibrary(), 100)
      return () => window.clearTimeout(id)
    }
  }, [status?.authenticated, loadLibrary])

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

  // Two-finger pinch-to-zoom on mobile touchscreens
  function handleTouchStart(e: React.TouchEvent) {
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX
      const dy = e.touches[0].clientY - e.touches[1].clientY
      pinchStartDist.current = Math.hypot(dx, dy)
      pinchStartCols.current = clampedCols
    }
  }

  function handleTouchMove(e: React.TouchEvent) {
    if (e.touches.length === 2 && pinchStartDist.current !== null) {
      const dx = e.touches[0].clientX - e.touches[1].clientX
      const dy = e.touches[0].clientY - e.touches[1].clientY
      const dist = Math.hypot(dx, dy)
      const ratio = pinchStartDist.current / Math.max(1, dist)
      const next = Math.round(pinchStartCols.current * ratio)
      setCols(Math.min(maxCols, Math.max(minCols, next)))
    }
  }

  function handleTouchEnd() {
    pinchStartDist.current = null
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

      {/* Top Floating Translucent Header — Plain Buttons Only */}
      <header className="sticky top-0 z-30 px-3 sm:px-6 pt-3 pb-2">
        <div className="max-w-7xl mx-auto glass rounded-2xl px-4 py-2.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/icon.svg" alt="Luma" className="w-7 h-7 rounded-lg shrink-0" />
            <span className="font-semibold tracking-tight text-sm">Luma</span>
            <button
              onClick={() => setShowSettings(true)}
              className="btn-plain hidden md:inline-flex items-center gap-1.5 text-[11px] ml-1"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              {lanLabel}
            </button>
          </div>

          {/* Desktop Plain Navigation */}
          <nav className="hidden sm:flex items-center gap-5 text-xs">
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
                  className={`btn-plain py-1 inline-flex items-center gap-1.5 ${active ? 'btn-tab-active' : ''}`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {label}
                </button>
              )
            })}
          </nav>

          {/* Right Plain Actions (Theme moved to Settings) */}
          <div className="flex items-center gap-3.5">
            <button
              onClick={() => setShowSettings(true)}
              title="Settings, Theme & Connect Phone"
              className="btn-plain p-1 inline-flex items-center"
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
                className="btn-plain hidden sm:inline-flex p-1 items-center"
              >
                <LogOut className="w-4 h-4" />
              </button>
            )}
            <button
              onClick={() => triggerUpload()}
              className="btn-plain btn-accent py-1 text-xs inline-flex items-center gap-1.5"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 w-full max-w-7xl mx-auto px-3 sm:px-6 pt-2 pb-24 sm:pb-10">
        {tab === 'photos' && (
          <div className="space-y-3">
            {/* Compact Toolbar: Search + Filter/Sort Dropdown + Smooth Zoom Slider */}
            <div className="flex flex-wrap items-center justify-between gap-3 py-1">
              <div className="flex items-center gap-3 flex-1 min-w-[200px] max-w-md">
                <div className="glass rounded-xl px-3 py-1.5 flex items-center gap-2 flex-1">
                  <Search className="w-3.5 h-3.5 opacity-55 shrink-0" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search name, MM/DD/YYYY, camera, tag..."
                    className="bg-transparent outline-none text-xs w-full"
                  />
                </div>

                {/* Filter & Sort Dropdown */}
                <div className="relative" ref={filterMenuRef}>
                  <button
                    onClick={() => setShowFilterMenu((v) => !v)}
                    className="btn-plain py-1.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>Filter & Sort</span>
                    <ChevronDown className="w-3.5 h-3.5 opacity-60" />
                  </button>

                  {showFilterMenu && (
                    <div className="glass-strong rounded-2xl p-4 w-64 max-w-[calc(100vw-2rem)] absolute right-0 top-9 z-40 space-y-4 text-xs">
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                          Sort By
                        </div>
                        <div className="flex flex-col items-start gap-1">
                          {(Object.keys(SORT_LABELS) as SortOption[]).map((opt) => (
                            <button
                              key={opt}
                              onClick={() => {
                                setSortBy(opt)
                                setShowFilterMenu(false)
                              }}
                              className={`btn-plain py-1 text-left w-full ${sortBy === opt ? 'btn-accent' : ''}`}
                            >
                              {SORT_LABELS[opt]}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="space-y-1.5 pt-3 border-t" style={{ borderColor: 'var(--glass-border)' }}>
                        <div className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                          Show
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1">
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
                              onClick={() => {
                                setMediaFilter(k)
                                setShowFilterMenu(false)
                              }}
                              className={`btn-plain py-0.5 ${mediaFilter === k ? 'btn-tab-active' : ''}`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {tags.length > 0 && (
                        <div className="space-y-1.5 pt-3 border-t" style={{ borderColor: 'var(--glass-border)' }}>
                          <div className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                            Tags
                          </div>
                          <div className="flex flex-wrap gap-x-3 gap-y-1">
                            {activeTag && (
                              <button
                                onClick={() => {
                                  setActiveTag('')
                                  setShowFilterMenu(false)
                                }}
                                className="btn-plain btn-accent py-0.5"
                              >
                                Clear #{activeTag}
                              </button>
                            )}
                            {tags.slice(0, 10).map((t) => (
                              <button
                                key={t.name}
                                onClick={() => {
                                  setActiveTag(t.name)
                                  setShowFilterMenu(false)
                                }}
                                className={`btn-plain py-0.5 ${activeTag === t.name ? 'btn-accent' : ''}`}
                              >
                                #{t.name}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Smooth Zoom Control (Higher value = Zoomed In / Larger Tiles) */}
              <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
                <button
                  onClick={() => setCols((c) => Math.min(maxCols, c + 1))}
                  title="Zoom out (more tiles)"
                  className="btn-plain p-1"
                >
                  <ZoomOut className="w-3.5 h-3.5" />
                </button>
                <input
                  type="range"
                  aria-label="Gallery zoom"
                  min={minCols}
                  max={maxCols}
                  step={1}
                  value={maxCols + minCols - clampedCols}
                  onChange={(e) => setCols(maxCols + minCols - Number(e.target.value))}
                  className="w-24 sm:w-28 accent-[var(--accent)] cursor-pointer"
                />
                <button
                  onClick={() => setCols((c) => Math.max(minCols, c - 1))}
                  title="Zoom in (larger tiles)"
                  className="btn-plain p-1"
                >
                  <ZoomIn className="w-3.5 h-3.5" />
                </button>
                <span className="hidden sm:inline text-[11px] tabular-nums ml-1">
                  {mediaAssets.length}
                </span>
              </div>
            </div>

            {/* Active Filter/Sort Summary Line */}
            {(mediaFilter !== 'media' || activeTag || sortBy !== 'taken_desc') && (
              <div className="flex flex-wrap items-center gap-3 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                <span>{SORT_LABELS[sortBy]}</span>
                {mediaFilter !== 'media' && <span>· {mediaFilter}</span>}
                {activeTag && <span>· #{activeTag}</span>}
                <button
                  onClick={() => {
                    setMediaFilter('media')
                    setSortBy('taken_desc')
                    setActiveTag('')
                  }}
                  className="btn-plain btn-accent text-[11px]"
                >
                  Reset
                </button>
              </div>
            )}

            {/* Empty State or Dense Continuous Square Tile Wall */}
            {mediaAssets.length === 0 ? (
              <div className="glass rounded-3xl p-12 sm:p-16 text-center space-y-4">
                <ImageIcon className="w-9 h-9 mx-auto opacity-45" />
                <div className="text-base font-semibold">Your library is ready</div>
                <p className="text-xs max-w-sm mx-auto" style={{ color: 'var(--text-secondary)' }}>
                  Drag & drop photos or videos anywhere, tap Upload from your phone, or connect an existing folder in Settings.
                </p>
                <div className="flex items-center justify-center gap-5 pt-2 text-xs">
                  <button onClick={() => triggerUpload()} className="btn-plain btn-accent py-1">
                    Upload Media
                  </button>
                  <button onClick={() => setShowSettings(true)} className="btn-plain py-1">
                    Connect Phone (QR)
                  </button>
                </div>
              </div>
            ) : (
              <div
                ref={gridRef}
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
                className="grid gap-[3px] select-none"
                style={{
                  gridTemplateColumns: `repeat(${clampedCols}, minmax(0, 1fr))`,
                }}
              >
                {mediaAssets.map((a, idx) => (
                  <div
                    key={a.id}
                    onClick={() => setLightbox({ assets: mediaAssets, index: idx })}
                    className="dense-tile"
                    title={`${a.origName} (${a.dateGroup})`}
                  >
                    <img
                      src={useSmallThumb ? `/api/assets/${a.id}/thumb?size=sm` : `/api/assets/${a.id}/thumb`}
                      alt={a.origName}
                      loading="lazy"
                      decoding="async"
                    />
                    {a.isFavorite && clampedCols <= 8 && (
                      <div className="absolute top-1.5 right-1.5 pointer-events-none">
                        <Heart className="w-3.5 h-3.5 drop-shadow" fill="#fb7185" color="#fb7185" />
                      </div>
                    )}
                    {a.kind === 'video' && (
                      <div className="absolute bottom-1 right-1 bg-black/55 text-white px-1.5 py-0.5 text-[10px] font-mono pointer-events-none">
                        {clampedCols >= 8 ? '▶' : `▶ ${formatDuration(a.durationSec)}`}
                      </div>
                    )}
                  </div>
                ))}
              </div>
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

      {/* Brief Floating Translucent Date Pill on Scroll */}
      {scrollDate && tab === 'photos' && (
        <div className="fixed top-20 left-1/2 -translate-x-1/2 z-30 glass-strong rounded-full px-3.5 py-1 text-xs font-medium pointer-events-none">
          {scrollDate}
        </div>
      )}

      {/* Mobile Floating Bottom Glass Navigation — Plain Buttons */}
      <nav className="sm:hidden fixed bottom-4 inset-x-4 z-30">
        <div className="glass-strong rounded-2xl px-4 py-2.5 flex items-center justify-around text-xs">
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
                className={`btn-plain py-1 inline-flex items-center gap-1.5 ${active ? 'btn-tab-active' : ''}`}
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
          <div className="w-28 h-1.5 overflow-hidden" style={{ background: 'var(--pill-active)' }}>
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

      {/* Settings / Theme / Connect Modal */}
      {showSettings && (
        <SettingsModal
          status={status}
          theme={theme}
          onThemeChange={setTheme}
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
