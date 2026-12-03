import { useCallback, useEffect, useRef, useState } from 'react'
import {
  CheckSquare,
  ChevronDown,
  Download,
  FileText,
  FolderHeart,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  LogOut,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { Album, api, AppSettings, Asset, StatusResponse } from './api'
import { AuthGate } from './components/AuthGate'
import { Lightbox } from './components/Lightbox'
import { AlbumsView } from './components/AlbumsView'
import { FilesView } from './components/FilesView'
import { SettingsPage } from './components/SettingsModal'
import { PublicShareView } from './components/PublicShareView'
import { MediaTile } from './components/MediaTile'

type Tab = 'photos' | 'albums' | 'files' | 'settings'

function tabFromPath(pathname: string): Tab {
  if (pathname.startsWith('/albums')) return 'albums'
  if (pathname.startsWith('/files')) return 'files'
  if (pathname.startsWith('/settings')) return 'settings'
  return 'photos'
}

function pathForTab(t: Tab): string {
  return t === 'photos' ? '/' : `/${t}`
}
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
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [tab, setTabState] = useState<Tab>(() => tabFromPath(window.location.pathname))
  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    localStorage.getItem('luma-theme') === 'light' ? 'light' : 'dark'
  )

  const navigate = useCallback((next: Tab) => {
    setTabState(next)
    const target = pathForTab(next)
    if (window.location.pathname !== target) {
      window.history.pushState(null, '', target)
    }
    window.scrollTo({ top: 0 })
  }, [])

  useEffect(() => {
    const onPop = () => setTabState(tabFromPath(window.location.pathname))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const [isMobile, setIsMobile] = useState(() => window.innerWidth < 640)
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
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [memories, setMemories] = useState<Asset[]>([])
  const [fileAssets, setFileAssets] = useState<Asset[]>([])
  const [albums, setAlbums] = useState<Album[]>([])
  const [tags, setTags] = useState<{ name: string; count: number }[]>([])

  // Batch Multi-Select state
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [lastSelectedIdx, setLastSelectedIdx] = useState<number | null>(null)
  const [batchPicker, setBatchPicker] = useState<'album' | 'tag' | null>(null)
  const [batchTagInput, setBatchTagInput] = useState('')

  const [lightbox, setLightbox] = useState<{ assets: Asset[]; index: number } | null>(null)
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
  const defaultsApplied = useRef(false)
  const dragDepth = useRef(0)
  const uploadHandlerRef = useRef<(files: FileList | File[]) => void>(() => {})
  const sentinelRef = useRef<HTMLDivElement>(null)
  const refreshRef = useRef<() => void>(() => {})
  const PAGE_SIZE = 150

  const minCols = 2
  const maxCols = isMobile ? 6 : 12
  const clampedCols = Math.min(maxCols, Math.max(minCols, cols))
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

  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (tab !== 'photos' || lightbox) return
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      setCols((c) => Math.min(maxCols, Math.max(minCols, e.deltaY > 0 ? c + 1 : c - 1)))
    }
    window.addEventListener('wheel', onWheel, { passive: false })
    return () => window.removeEventListener('wheel', onWheel)
  }, [tab, lightbox, maxCols])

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

  const loadSettings = useCallback(async () => {
    const cfg = await api.getSettings()
    setSettings(cfg)
    if (!defaultsApplied.current) {
      defaultsApplied.current = true
      if (!localStorage.getItem('luma-zoom-cols') && cfg.defaultZoom >= 2) {
        setCols(cfg.defaultZoom)
      }
      if (cfg.defaultSort && cfg.defaultSort in SORT_LABELS) {
        setSortBy(cfg.defaultSort as SortOption)
      }
    }
    return cfg
  }, [])

  const loadLibrary = useCallback(async () => {
    const [mRes, fRes, aRes, tRes, memRes] = await Promise.all([
      api.listAssets({
        kind: mediaFilter === 'favorites' ? 'media' : mediaFilter,
        favorite: mediaFilter === 'favorites',
        q: search,
        tag: activeTag,
        sort: sortBy,
        limit: PAGE_SIZE,
        offset: 0,
      }),
      api.listAssets({ kind: 'file', q: search, sort: sortBy, limit: 500 }),
      api.listAlbums(),
      api.listTags(),
      api.memories().catch(() => ({ date: '', count: 0, assets: [] })),
    ])
    setMediaAssets(mRes.assets)
    setHasMore(Boolean(mRes.hasMore))
    setFileAssets(fRes.assets)
    setAlbums(aRes.albums)
    setTags(tRes.tags)
    setMemories(memRes.assets || [])
  }, [mediaFilter, search, activeTag, sortBy])

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore) return
    setLoadingMore(true)
    try {
      const mRes = await api.listAssets({
        kind: mediaFilter === 'favorites' ? 'media' : mediaFilter,
        favorite: mediaFilter === 'favorites',
        q: search,
        tag: activeTag,
        sort: sortBy,
        limit: PAGE_SIZE,
        offset: mediaAssets.length,
      })
      setMediaAssets((prev) => {
        const seen = new Set(prev.map((x) => x.id))
        const fresh = mRes.assets.filter((x) => !seen.has(x.id))
        return fresh.length > 0 ? [...prev, ...fresh] : prev
      })
      setHasMore(Boolean(mRes.hasMore))
    } finally {
      setLoadingMore(false)
    }
  }, [loadingMore, hasMore, mediaFilter, search, activeTag, sortBy, mediaAssets.length])

  // Infinite scroll observer near the bottom of the dense gallery
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || tab !== 'photos' || !hasMore) return
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          void loadMore()
        }
      },
      { rootMargin: '600px' }
    )
    obs.observe(el)
    return () => obs.disconnect()
  }, [tab, hasMore, loadMore])

  useEffect(() => {
    loadStatus().then((s) => {
      if (s.authenticated) {
        loadSettings()
        loadLibrary()
      }
    })
  }, [loadStatus])

  useEffect(() => {
    if (status?.authenticated) {
      const id = window.setTimeout(() => loadLibrary(), 100)
      return () => window.clearTimeout(id)
    }
  }, [status?.authenticated, loadLibrary])

  refreshRef.current = () => {
    void loadLibrary()
    void loadStatus()
  }

  // Single persistent SSE connection (never reconnects when search/sort changes)
  useEffect(() => {
    if (!status?.authenticated) return
    const es = new EventSource('/api/events')
    let timer: number | undefined
    const onChange = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        refreshRef.current()
      }, 250)
    }
    es.addEventListener('change', onChange)
    return () => {
      window.clearTimeout(timer)
      es.removeEventListener('change', onChange)
      es.close()
    }
  }, [status?.authenticated])

  async function handleFilesUpload(fileList: FileList | File[], albumId?: string) {
    const arr = Array.from(fileList)
    if (arr.length === 0) return
    setUploadPct(1)
    try {
      const configured = settings?.uploadConcurrency ?? 3
      const batchSize = configured === 0 ? arr.length : Math.max(1, configured)
      let added = 0
      let dupes = 0
      for (let i = 0; i < arr.length; i += batchSize) {
        const chunk = arr.slice(i, i + batchSize)
        const res = await api.uploadFiles(chunk, albumId, (pct) => {
          const overall = Math.round(((i + (pct / 100) * chunk.length) / arr.length) * 100)
          setUploadPct(Math.max(1, overall))
        })
        added += res.uploaded.filter((u) => !u.duplicate).length
        dupes += res.uploaded.filter((u) => u.duplicate).length
      }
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

  uploadHandlerRef.current = (fl) => {
    void handleFilesUpload(fl)
  }

  // Global window-level drag-and-drop anywhere in the app (zero child-hover flicker)
  useEffect(() => {
    if (!status?.authenticated) return
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types || []).includes('Files')

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth.current += 1
      setDragging(true)
    }
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (dragDepth.current === 0) setDragging(false)
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth.current = 0
      setDragging(false)
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        uploadHandlerRef.current(e.dataTransfer.files)
      }
    }

    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [status?.authenticated])

  function triggerUpload(albumId?: string) {
    uploadAlbumRef.current = albumId
    fileInputRef.current?.click()
  }

  function exitSelectMode() {
    setSelectMode(false)
    setSelectedIds(new Set())
    setLastSelectedIdx(null)
    setBatchPicker(null)
  }

  function toggleTileSelect(idx: number, shiftKey: boolean) {
    const asset = mediaAssets[idx]
    if (!asset) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (shiftKey && lastSelectedIdx !== null) {
        const start = Math.min(lastSelectedIdx, idx)
        const end = Math.max(lastSelectedIdx, idx)
        for (let i = start; i <= end; i++) {
          next.add(mediaAssets[i].id)
        }
      } else {
        if (next.has(asset.id)) next.delete(asset.id)
        else next.add(asset.id)
      }
      return next
    })
    setLastSelectedIdx(idx)
  }

  async function runBatch(action: string, extra?: { albumId?: string; tag?: string }) {
    const ids = Array.from(selectedIds)
    if (ids.length === 0) return
    try {
      await api.batchAssets({ action, assetIds: ids, ...extra })
      showToast(`${action === 'trash' ? 'Moved to Trash' : 'Updated'} (${ids.length} item${ids.length === 1 ? '' : 's'})`)
      exitSelectMode()
      await Promise.all([loadStatus(), loadLibrary()])
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Batch action failed')
    }
  }

  async function runBatchZip() {
    const ids = Array.from(selectedIds)
    if (ids.length === 0) return
    try {
      showToast(`Preparing ZIP (${ids.length} files)...`)
      await api.downloadBatchZip(ids)
      exitSelectMode()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'ZIP download failed')
    }
  }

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
      setCols(Math.min(maxCols, Math.max(minCols, Math.round(pinchStartCols.current * ratio))))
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
          await loadSettings()
          await loadLibrary()
        }}
      />
    )
  }

  const lanLabel = status.lanUrls[0]?.replace(/^https?:\/\//, '') || 'Local'

  return (
    <div className="min-h-screen flex flex-col">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) handleFilesUpload(e.target.files, uploadAlbumRef.current)
        }}
      />

      {/* Top Header with Inset Bottom Divider Line (does not touch page edges) */}
      <header className="sticky top-0 z-30 px-4 sm:px-6" style={{ background: 'var(--canvas-bg)' }}>
        <div
          className="max-w-7xl mx-auto py-3 flex items-center justify-between gap-3 border-b"
          style={{ borderColor: 'var(--line-color)' }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/icon.svg" alt="Luma" className="w-7 h-7 shrink-0 cursor-pointer" onClick={() => navigate('photos')} />
            <span className="font-semibold tracking-tight text-sm cursor-pointer" onClick={() => navigate('photos')}>Luma</span>
            <button onClick={() => navigate('settings')} className="btn-plain hidden md:inline-flex items-center gap-1.5 text-[11px] ml-1">
              <span className="w-1.5 h-1.5 bg-emerald-400" />
              {lanLabel}
            </button>
          </div>

          <nav className="hidden sm:flex items-center gap-5 text-xs">
            {(
              [
                ['photos', 'Photos', ImageIcon],
                ['albums', 'Albums', FolderHeart],
                ['files', 'Files', FileText],
                ['settings', 'Settings', Settings],
              ] as const
            ).map(([key, label, Icon]) => {
              const active = tab === key
              return (
                <button
                  key={key}
                  onClick={() => {
                    navigate(key)
                    exitSelectMode()
                  }}
                  className={`btn-plain py-1 inline-flex items-center gap-1.5 ${active ? 'btn-tab-active' : ''}`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {label}
                </button>
              )
            })}
          </nav>

          <div className="flex items-center gap-4">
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
            <button onClick={() => triggerUpload()} className="btn-plain btn-accent py-1 text-xs inline-flex items-center gap-1.5">
              <Upload className="w-3.5 h-3.5" />
              <span>Upload</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 w-full max-w-7xl mx-auto px-2 sm:px-6 pt-3 pb-20 sm:pb-12">
        {tab === 'photos' && (
          <div className="space-y-2.5">
            {/* Simple 2-row Mobile / 1-row Desktop Toolbar with Split Underlines */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 sm:gap-4 px-1 sm:px-0 py-1.5">
              {/* Row 1 on mobile: Search + Filter/Select each with its own underline */}
              <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-5 w-full sm:w-auto">
                <div
                  className="px-1 py-1.5 flex items-center gap-2 w-full sm:w-64 border-b"
                  style={{ borderColor: 'var(--line-color)' }}
                >
                  <Search className="w-3.5 h-3.5 opacity-55 shrink-0" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search photos, dates, tags..."
                    className="bg-transparent outline-none text-xs w-full"
                  />
                </div>

                {/* Filter & Select group with its own underline */}
                <div
                  className="flex items-center gap-4 pb-1.5 border-b w-fit"
                  style={{ borderColor: 'var(--line-color)' }}
                >
                  {/* Filter & Sort Dropdown */}
                  <div className="relative" ref={filterMenuRef}>
                    <button
                      onClick={() => setShowFilterMenu((v) => !v)}
                      className="btn-plain py-0.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5" />
                      <span>Filter</span>
                      <ChevronDown className="w-3.5 h-3.5 opacity-60" />
                    </button>

                    {showFilterMenu && (
                      <div className="glass-strong p-4 w-64 max-w-[calc(100vw-1.5rem)] absolute left-0 sm:left-auto sm:right-0 top-8 z-40 space-y-4 text-xs">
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

                  {/* Plain Select Toggle */}
                  <button
                    onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
                    className={`btn-plain py-0.5 text-xs inline-flex items-center gap-1 whitespace-nowrap ${selectMode ? 'btn-accent' : ''}`}
                  >
                    <CheckSquare className="w-3.5 h-3.5" />
                    <span>{selectMode ? 'Done' : 'Select'}</span>
                  </button>
                </div>
              </div>

              {/* Smooth Zoom Control */}
              <div className="flex items-center justify-end gap-1.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                  <button onClick={() => setCols((c) => Math.min(maxCols, c + 1))} title="Zoom out" className="btn-plain p-1">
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
                    className="w-20 sm:w-28 accent-[var(--accent)] cursor-pointer"
                  />
                  <button onClick={() => setCols((c) => Math.max(minCols, c - 1))} title="Zoom in" className="btn-plain p-1">
                    <ZoomIn className="w-3.5 h-3.5" />
                  </button>
                </div>
            </div>

            {/* Active Filter/Sort Summary */}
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

            {/* "On This Day" Memories Strip — ONLY shown when > 4 photos from that day */}
            {memories.length > 4 && !search && mediaFilter === 'media' && !activeTag && (
              <section className="glass rounded-2xl p-3 space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <Sparkles className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                  <span>On This Day</span>
                </div>
                <div className="flex gap-1.5 overflow-x-auto pb-1">
                  {memories.map((m, idx) => (
                    <div
                      key={m.id}
                      onClick={() => setLightbox({ assets: memories, index: idx })}
                      className="w-20 h-20 shrink-0 overflow-hidden cursor-pointer relative"
                    >
                      <img src={`/api/assets/${m.id}/thumb?size=sm`} alt={m.origName} loading="lazy" className="w-full h-full object-cover" />
                      <span className="absolute bottom-0.5 right-0.5 bg-black/60 text-white text-[9px] px-1">
                        {m.dateGroup.slice(-4)}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Empty State or Dense Continuous Square Tile Wall */}
            {mediaAssets.length === 0 ? (
              <div className="glass rounded-3xl p-12 sm:p-16 text-center space-y-4">
                <ImageIcon className="w-9 h-9 mx-auto opacity-45" />
                <div className="text-base font-semibold">Your library is ready</div>
                <p className="text-xs max-w-sm mx-auto" style={{ color: 'var(--text-secondary)' }}>
                  Drag & drop photos or videos anywhere, tap Upload from your phone, or configure storage folders in Settings.
                </p>
                <div className="flex items-center justify-center gap-5 pt-2 text-xs">
                  <button onClick={() => triggerUpload()} className="btn-plain btn-accent py-1">
                    Upload Media
                  </button>
                  <button onClick={() => navigate('settings')} className="btn-plain py-1">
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
                style={{ gridTemplateColumns: `repeat(${clampedCols}, minmax(0, 1fr))` }}
              >
                {mediaAssets.map((a, idx) => (
                  <MediaTile
                    key={a.id}
                    asset={a}
                    useSmallThumb={useSmallThumb}
                    clampedCols={clampedCols}
                    selectMode={selectMode}
                    selected={selectedIds.has(a.id)}
                    onLongPress={() => {
                      setSelectMode(true)
                      toggleTileSelect(idx, false)
                    }}
                    onClick={(e) => {
                      if (selectMode || e.shiftKey) {
                        if (!selectMode) setSelectMode(true)
                        toggleTileSelect(idx, e.shiftKey)
                      } else {
                        setLightbox({ assets: mediaAssets, index: idx })
                      }
                    }}
                  />
                ))}
              </div>
            )}

            {/* Infinite-scroll sentinel */}
            {hasMore && (
              <div ref={sentinelRef} className="py-6 text-center text-xs" style={{ color: 'var(--text-secondary)' }}>
                {loadingMore ? 'Loading more...' : ''}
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
          <FilesView files={fileAssets} onUploadClick={() => triggerUpload()} onRefresh={loadLibrary} onToast={showToast} />
        )}

        {tab === 'settings' && (
          <SettingsPage
            status={status}
            theme={theme}
            onThemeChange={setTheme}
            onLibraryChanged={() => {
              loadStatus()
              loadSettings()
              loadLibrary()
            }}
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

      {/* Batch Multi-Select Bottom Bar (replaces mobile nav cleanly when active) */}
      {selectMode && selectedIds.size > 0 && (
        <div className="fixed bottom-0 sm:bottom-6 inset-x-0 sm:inset-x-auto sm:left-1/2 sm:-translate-x-1/2 z-40 glass-strong px-4 py-3 sm:py-2.5 flex flex-wrap items-center justify-around sm:justify-center gap-3 sm:gap-4 text-xs pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <span className="font-semibold">{selectedIds.size}</span>
          <button onClick={() => setBatchPicker((p) => (p === 'album' ? null : 'album'))} className="btn-plain inline-flex items-center gap-1">
            <FolderPlus className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> <span className="hidden sm:inline">Album</span>
          </button>
          <button onClick={() => setBatchPicker((p) => (p === 'tag' ? null : 'tag'))} className="btn-plain inline-flex items-center gap-1">
            <Tag className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> <span className="hidden sm:inline">Tag</span>
          </button>
          <button onClick={() => runBatch('favorite')} className="btn-plain inline-flex items-center gap-1">
            <Heart className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> <span className="hidden sm:inline">Favorite</span>
          </button>
          <button onClick={runBatchZip} className="btn-plain btn-accent inline-flex items-center gap-1">
            <Download className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> <span>ZIP</span>
          </button>
          <button onClick={() => runBatch('trash')} className="btn-plain btn-danger inline-flex items-center gap-1">
            <Trash2 className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> <span className="hidden sm:inline">Trash</span>
          </button>
          <button onClick={exitSelectMode} className="btn-plain p-0.5" title="Cancel">
            <X className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
          </button>
        </div>
      )}

      {/* Batch Album / Tag Popover */}
      {batchPicker && selectMode && (
        <div className="fixed bottom-16 sm:bottom-20 left-1/2 -translate-x-1/2 z-50 glass-strong p-4 w-64 max-w-[calc(100vw-2rem)] space-y-2.5 text-xs">
          {batchPicker === 'album' ? (
            <>
              <div className="font-semibold">Add {selectedIds.size} item(s) to Album</div>
              {albums.length === 0 ? (
                <div style={{ color: 'var(--text-secondary)' }}>No albums yet.</div>
              ) : (
                <div className="flex flex-col items-start gap-1">
                  {albums.map((al) => (
                    <button key={al.id} onClick={() => runBatch('album', { albumId: al.id })} className="btn-plain py-1 w-full text-left">
                      {al.name} {al.isLocked ? '🔒' : ''}
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (batchTagInput.trim()) {
                  runBatch('tag', { tag: batchTagInput.trim() })
                  setBatchTagInput('')
                }
              }}
              className="flex items-center gap-2"
            >
              <input
                autoFocus
                value={batchTagInput}
                onChange={(e) => setBatchTagInput(e.target.value)}
                placeholder="Tag name..."
                className="glass-input flex-1 px-2.5 py-1.5 text-xs outline-none"
              />
              <button type="submit" className="btn-plain btn-accent py-1">
                Apply
              </button>
            </form>
          )}
        </div>
      )}

      {/* Flush Mobile Bottom Glass Navigation (hidden while Select bar is shown) */}
      {!(selectMode && selectedIds.size > 0) && (
        <nav className="sm:hidden fixed bottom-0 inset-x-0 z-30 glass-strong px-3 py-2.5 pb-[max(0.65rem,env(safe-area-inset-bottom))] flex items-center justify-around text-xs">
          {(
            [
              ['photos', 'Photos', ImageIcon],
              ['albums', 'Albums', FolderHeart],
              ['files', 'Files', FileText],
              ['settings', 'Settings', Settings],
            ] as const
          ).map(([key, label, Icon]) => {
            const active = tab === key
            return (
              <button
                key={key}
                onClick={() => {
                  navigate(key)
                  exitSelectMode()
                }}
                className={`btn-plain py-1 inline-flex items-center gap-1 ${active ? 'btn-tab-active' : ''}`}
              >
                <Icon className="w-4 h-4" />
                <span>{label}</span>
              </button>
            )
          })}
        </nav>
      )}

      {/* Drag & Drop Overlay */}
      {dragging && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6 pointer-events-none" style={{ background: 'var(--backdrop)', backdropFilter: 'blur(16px)' }}>
          <div className="glass-strong rounded-3xl p-10 text-center space-y-2 border-2 border-dashed" style={{ borderColor: 'var(--accent)' }}>
            <Upload className="w-9 h-9 mx-auto" style={{ color: 'var(--accent)' }} />
            <div className="text-base font-semibold">Drop files to upload to Luma</div>
            <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Stored in your configured folder · Optional RAID-1 mirror & deduplication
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
        <div className="fixed bottom-20 sm:bottom-6 right-5 z-[60] glass-strong px-4 py-2.5 text-xs max-w-xs">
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
    </div>
  )
}
