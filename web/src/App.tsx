import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import {
  CalendarClock,
  CheckSquare,
  ChevronDown,
  Download,
  FileText,
  FolderHeart,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  LogOut,
  Menu,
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
import { Album, api, AppSettings, Asset, DiskStats, StatusResponse } from './api'
import { AuthGate } from './components/AuthGate'
import { BatchEditModal } from './components/BatchEditPopover'
import { Lightbox, OriginRect } from './components/Lightbox'
import { enqueueRemoteSmallFiles, setRemotePreloadPaused } from './utils/mediaCache'
import { useDragBoxSelect } from './hooks/useDragBoxSelect'
import { useGridReorder } from './hooks/useGridReorder'
import { usePinchGalleryZoom } from './hooks/usePinchGalleryZoom'
import { AlbumsView } from './components/AlbumsView'
import { FilesView } from './components/FilesView'
import { SettingsPage } from './components/SettingsModal'
import { PublicShareView } from './components/PublicShareView'
import { MediaTile } from './components/MediaTile'
import { CircularProgress, NavSection, Sidebar, UploadFileItem } from './components/Sidebar'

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
  | 'custom_desc'
  | 'custom_asc'
  | 'name_asc'
  | 'name_desc'
  | 'size_desc'
  | 'size_asc'

const SORT_FIELDS: { key: 'taken' | 'added' | 'custom' | 'name' | 'size'; label: string; defaultDir: 'asc' | 'desc' }[] = [
  { key: 'taken', label: 'Date Created', defaultDir: 'desc' },
  { key: 'added', label: 'Date Added', defaultDir: 'desc' },
  { key: 'custom', label: 'Custom', defaultDir: 'desc' },
  { key: 'name', label: 'Filename', defaultDir: 'asc' },
  { key: 'size', label: 'File Size', defaultDir: 'desc' },
]

function loadSavedFilters(scopeKey: string): { mediaFilter: MediaFilter; sortBy: SortOption; activeTag: string } {
  try {
    // One-time migration to switch default sort from taken_desc to added_desc for existing installs
    if (!localStorage.getItem('luma-sort-default-v2')) {
      localStorage.setItem('luma-sort-default-v2', '1')
      const mainRaw = localStorage.getItem('luma-filter:main')
      if (mainRaw) {
        const p = JSON.parse(mainRaw)
        if (!p.sortBy || p.sortBy === 'taken_desc') {
          p.sortBy = 'added_desc'
          localStorage.setItem('luma-filter:main', JSON.stringify(p))
        }
      }
    }
    const raw = localStorage.getItem(`luma-filter:${scopeKey}`)
    if (raw) {
      const parsed = JSON.parse(raw)
      return {
        mediaFilter: parsed.mediaFilter || 'media',
        sortBy: parsed.sortBy || 'added_desc',
        activeTag: parsed.activeTag || '',
      }
    }
  } catch {
    // ignore
  }
  return { mediaFilter: 'media', sortBy: 'added_desc', activeTag: '' }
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
  const [diskStats, setDiskStats] = useState<DiskStats | null>(null)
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
  // rowHeight = target height (px) of each justified row (higher = zoomed in / larger tiles)
  const [rowHeight, setRowHeight] = useState<number>(() => {
    const saved = Number(localStorage.getItem('luma-row-height'))
    if (saved >= 70 && saved <= 320) return saved
    return window.innerWidth < 640 ? 125 : 185
  })

  const initialMainFilters = loadSavedFilters('main')
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>(initialMainFilters.mediaFilter)
  const [sortBy, setSortBy] = useState<SortOption>(initialMainFilters.sortBy)
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [activeTag, setActiveTag] = useState(initialMainFilters.activeTag)
  const [showFilterMenu, setShowFilterMenu] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem('luma-sidebar-collapsed') === '1')
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [settingsSubTab, setSettingsSubTab] = useState<'general' | 'storage' | 'trash' | 'cleanup'>('general')
  const [pendingAlbumId, setPendingAlbumId] = useState<string | null>(null)
  const [activeAlbumId, setActiveAlbumId] = useState<string | null>(null)
  const [albumRefreshKey, setAlbumRefreshKey] = useState(0)
  const [showTagsView, setShowTagsView] = useState(false)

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
  const [batchPicker, setBatchPicker] = useState<'album' | 'tag' | 'edit' | null>(null)
  const [batchTagInput, setBatchTagInput] = useState('')

  const [lightbox, setLightbox] = useState<{ assets: Asset[]; index: number; originRect?: OriginRect; isVault?: boolean } | null>(null)
  const [uploadPct, setUploadPct] = useState<number | null>(null)
  const [uploadCount, setUploadCount] = useState(0)
  const [uploadItems, setUploadItems] = useState<UploadFileItem[]>([])
  const [mobileUploadExpanded, setMobileUploadExpanded] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [toast, setToast] = useState('')

  const fileInputRef = useRef<HTMLInputElement>(null)
  const uploadAlbumRef = useRef<string | undefined>(undefined)
  const toastTimer = useRef<number | undefined>(undefined)
  const gridRef = useRef<HTMLDivElement>(null)
  const pinchStartDist = useRef<number | null>(null)
  const pinchStartHeight = useRef<number>(rowHeight)
  const filterMenuRef = useRef<HTMLDivElement>(null)
  const defaultsApplied = useRef(false)
  const dragDepth = useRef(0)
  const uploadHandlerRef = useRef<(files: FileList | File[]) => void>(() => {})
  const sentinelRef = useRef<HTMLDivElement>(null)
  const refreshRef = useRef<() => void>(() => {})
  const PAGE_SIZE = 150

  const minRowH = isMobile ? 48 : 55
  const maxRowH = isMobile ? 360 : 520
  const clampedRowH = Math.min(maxRowH, Math.max(minRowH, rowHeight))
  const useSmallThumb = clampedRowH <= 145

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(''), 3200)
  }, [])

  // Persist filters per-album and for main gallery
  const filterScope = tab === 'albums' && activeAlbumId ? `album:${activeAlbumId}` : 'main'
  useEffect(() => {
    const saved = loadSavedFilters(filterScope)
    setMediaFilter(saved.mediaFilter)
    setSortBy(saved.sortBy)
    setActiveTag(saved.activeTag)
  }, [filterScope])

  useEffect(() => {
    try {
      localStorage.setItem(`luma-filter:${filterScope}`, JSON.stringify({ mediaFilter, sortBy, activeTag }))
    } catch {
      // ignore
    }
  }, [filterScope, mediaFilter, sortBy, activeTag])

  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 640)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    setRemotePreloadPaused(Boolean(lightbox))
  }, [lightbox])

  useEffect(() => {
    if (mediaAssets.length === 0) return
    const t = window.setTimeout(() => {
      enqueueRemoteSmallFiles(mediaAssets)
    }, 1200)
    return () => window.clearTimeout(t)
  }, [mediaAssets])

  useEffect(() => {
    localStorage.setItem('luma-row-height', String(clampedRowH))
    if (!defaultsApplied.current) return
    const t = window.setTimeout(() => {
      void api.patchSettings({ rowHeight: clampedRowH }).catch(() => {})
    }, 500)
    return () => window.clearTimeout(t)
  }, [clampedRowH])

  useEffect(() => {
    document.documentElement.classList.toggle('theme-dark', theme === 'dark')
    document.documentElement.classList.toggle('theme-light', theme === 'light')
    localStorage.setItem('luma-theme', theme)
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#121214' : '#fafafa')
    if (defaultsApplied.current) {
      void api.patchSettings({ theme }).catch(() => {})
    }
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
      setRowHeight((h) => Math.min(maxRowH, Math.max(minRowH, h + (e.deltaY > 0 ? -20 : 20))))
    }
    window.addEventListener('wheel', onWheel, { passive: false })
    return () => window.removeEventListener('wheel', onWheel)
  }, [tab, lightbox, minRowH, maxRowH])

  useDragBoxSelect({
    enabled: tab === 'photos' && selectMode,
    containerRef: gridRef,
    selectedIds,
    onSelectionChange: setSelectedIds,
  })
  usePinchGalleryZoom(gridRef, clampedRowH, minRowH, maxRowH, setRowHeight, tab === 'photos' && !lightbox)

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
      if (cfg.theme === 'dark' || cfg.theme === 'light') {
        setTheme(cfg.theme)
      }
      if (cfg.rowHeight && cfg.rowHeight >= 40 && cfg.rowHeight <= 600) {
        setRowHeight(cfg.rowHeight)
      }
      if (typeof cfg.sidebarCollapsed === 'boolean') {
        setSidebarCollapsed(cfg.sidebarCollapsed)
        localStorage.setItem('luma-sidebar-collapsed', cfg.sidebarCollapsed ? '1' : '0')
      }
      if (typeof cfg.eacLayout === 'number' && cfg.eacLayout >= 0 && cfg.eacLayout <= 3) {
        localStorage.setItem('luma_eac_layout', String(cfg.eacLayout))
      }
      if (cfg.defaultSort && ['taken_desc', 'taken_asc', 'added_desc', 'added_asc', 'custom_desc', 'custom_asc', 'name_asc', 'name_desc', 'size_desc', 'size_asc'].includes(cfg.defaultSort) && !localStorage.getItem('luma-filter:main')) {
        setSortBy(cfg.defaultSort as SortOption)
      }
    }
    return cfg
  }, [])

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSearch(search), 200)
    return () => window.clearTimeout(t)
  }, [search])

  const loadLibrary = useCallback(async () => {
    const [mRes, fRes, aRes, tRes, memRes, dRes] = await Promise.all([
      api.listAssets({
        kind: mediaFilter === 'favorites' ? 'media' : mediaFilter,
        favorite: mediaFilter === 'favorites',
        q: debouncedSearch,
        tag: activeTag,
        sort: sortBy,
        limit: PAGE_SIZE,
        offset: 0,
      }),
      api.listAssets({ kind: 'file', q: debouncedSearch, sort: sortBy, limit: 500 }),
      api.listAlbums(),
      api.listTags(),
      api.memories().catch(() => ({ date: '', count: 0, assets: [] })),
      api.diskStats().catch(() => null),
    ])
    setMediaAssets(mRes.assets)
    setHasMore(Boolean(mRes.hasMore))
    setFileAssets(fRes.assets)
    setAlbums(aRes.albums)
    setTags(tRes.tags)
    setMemories(memRes.assets || [])
    if (dRes) setDiskStats(dRes)
  }, [mediaFilter, debouncedSearch, activeTag, sortBy])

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
    setUploadCount(arr.length)
    setUploadPct(1)
    setUploadItems(
      arr.map((f, i) => ({
        id: `${Date.now()}-${i}-${f.name}`,
        name: f.name,
        size: f.size,
        pct: 0,
        status: 'queued',
      }))
    )
    try {
      const configured = settings?.uploadConcurrency ?? 3
      const concurrency = Math.min(arr.length, configured === 0 ? 6 : Math.min(8, Math.max(1, configured)))
      const totalBytes = arr.reduce((sum, f) => sum + Math.max(1, f.size), 0)
      const loadedPerFile = new Array<number>(arr.length).fill(0)
      let nextIdx = 0
      let added = 0
      let dupes = 0
      let firstErr: unknown = null

      const updateProgress = () => {
        const loaded = loadedPerFile.reduce((a, b) => a + b, 0)
        setUploadPct(Math.min(99, Math.max(1, Math.round((loaded / totalBytes) * 100))))
      }

      const setFileProgress = (i: number, pct: number, status: UploadFileItem['status']) => {
        setUploadItems((prev) => {
          if (!prev[i] || (prev[i].pct === pct && prev[i].status === status)) return prev
          const copy = prev.slice()
          copy[i] = { ...copy[i], pct, status }
          return copy
        })
      }

      const batchTs = Date.now()
      const worker = async () => {
        while (nextIdx < arr.length) {
          const idx = nextIdx++
          const file = arr[idx]
          setFileProgress(idx, 1, 'uploading')
          try {
            const res = await api.uploadFiles(
              [file],
              albumId,
              (pct) => {
                loadedPerFile[idx] = (pct / 100) * Math.max(1, file.size)
                setFileProgress(idx, Math.min(99, Math.max(1, Math.round(pct))), 'uploading')
                updateProgress()
              },
              { batchTs, batchSeq: idx }
            )
            loadedPerFile[idx] = Math.max(1, file.size)
            setFileProgress(idx, 100, 'done')
            updateProgress()
            added += res.uploaded.filter((u) => !u.duplicate).length
            dupes += res.uploaded.filter((u) => u.duplicate).length
          } catch (err) {
            setFileProgress(idx, 0, 'error')
            if (!firstErr) firstErr = err
          }
        }
      }

      await Promise.all(Array.from({ length: concurrency }, () => worker()))
      if (firstErr && added === 0 && dupes === 0) throw firstErr
      setUploadPct(100)
      const msg =
        dupes > 0
          ? `Uploaded ${added} new file(s) (${dupes} duplicate skipped)`
          : `Uploaded ${added} file(s)`
      showToast(msg)
      await Promise.all([loadStatus(), loadLibrary()])
      if (albumId) setAlbumRefreshKey((k) => k + 1)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Upload failed')
    } finally {
      setUploadPct(null)
      setUploadCount(0)
      setUploadItems([])
      setMobileUploadExpanded(false)
      uploadAlbumRef.current = undefined
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  uploadHandlerRef.current = (fl) => {
    void handleFilesUpload(fl, tab === 'albums' && activeAlbumId ? activeAlbumId : undefined)
  }

  // Global window-level drag-and-drop anywhere in the app (zero child-hover flicker)
  useEffect(() => {
    if (!status?.authenticated) return
    let internalDrag = false
    const hasFiles = (e: DragEvent) => !internalDrag && Array.from(e.dataTransfer?.types || []).includes('Files')

    const onDragStart = () => {
      internalDrag = true
      dragDepth.current = 0
      setDragging(false)
    }
    const onDragEnd = () => {
      internalDrag = false
      dragDepth.current = 0
      setDragging(false)
    }
    const onMouseDown = () => {
      internalDrag = false
    }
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
      if (internalDrag) {
        internalDrag = false
        dragDepth.current = 0
        setDragging(false)
        return
      }
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth.current = 0
      setDragging(false)
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        uploadHandlerRef.current(e.dataTransfer.files)
      }
    }

    window.addEventListener('dragstart', onDragStart)
    window.addEventListener('dragend', onDragEnd)
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragstart', onDragStart)
      window.removeEventListener('dragend', onDragEnd)
      window.removeEventListener('mousedown', onMouseDown)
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
      pinchStartHeight.current = clampedRowH
    }
  }

  function handleTouchMove(e: React.TouchEvent) {
    if (e.touches.length === 2 && pinchStartDist.current !== null) {
      const dx = e.touches[0].clientX - e.touches[1].clientX
      const dy = e.touches[0].clientY - e.touches[1].clientY
      const dist = Math.hypot(dx, dy)
      const ratio = dist / Math.max(1, pinchStartDist.current)
      setRowHeight(Math.min(maxRowH, Math.max(minRowH, Math.round(pinchStartHeight.current * ratio))))
    }
  }

  function handleTouchEnd() {
    pinchStartDist.current = null
  }

  const isCustomSort = sortBy === 'custom_desc' || sortBy === 'custom_asc'
  const galleryReorder = useGridReorder({
    enabled: tab === 'photos' && isCustomSort && !selectMode,
    assets: mediaAssets,
    gridRef,
    onCommitReorder: (fromIdx, toIdx) => {
      const next = mediaAssets.slice()
      const [moved] = next.splice(fromIdx, 1)
      if (!moved) return
      next.splice(toIdx, 0, moved)
      setMediaAssets(next)
      const beforeId = toIdx > 0 ? next[toIdx - 1].id : undefined
      const afterId = toIdx < next.length - 1 ? next[toIdx + 1].id : undefined
      const dir = sortBy === 'custom_asc' ? 'asc' : 'desc'
      void api.reorderAssets({ assetId: moved.id, beforeId, afterId, dir }).catch(() => {
        showToast('Failed to save custom order')
        void loadLibrary()
      })
    },
  })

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

  const activeNavSection: NavSection =
    tab === 'settings'
      ? settingsSubTab === 'cleanup'
        ? 'utilities'
        : settingsSubTab === 'trash'
          ? 'trash'
          : 'settings'
      : tab === 'albums'
        ? 'albums'
        : tab === 'files'
          ? 'files'
          : showTagsView
            ? 'tags'
            : mediaFilter === 'favorites'
              ? 'favorites'
              : 'photos'

  function handleSidebarNavigate(section: NavSection, sub?: 'storage' | 'trash' | 'cleanup') {
    exitSelectMode()
    setShowTagsView(false)
    if (section === 'photos') {
      setMediaFilter('media')
      setActiveTag('')
      navigate('photos')
    } else if (section === 'favorites') {
      setMediaFilter('favorites')
      navigate('photos')
    } else if (section === 'tags') {
      setShowTagsView(true)
      navigate('photos')
    } else if (section === 'albums') {
      navigate('albums')
    } else if (section === 'files') {
      navigate('files')
    } else if (section === 'utilities' || section === 'trash' || section === 'settings') {
      setSettingsSubTab(sub || 'general')
      navigate('settings')
    }
  }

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

      {/* Top Bar: Single row on mobile (Logo + Search/Filter), full actions on desktop */}
      <header className="sticky top-0 z-30 border-b px-4 sm:px-6 pt-[env(safe-area-inset-top)] sm:h-[53px] flex flex-col justify-center" style={{ background: 'var(--canvas-bg)', borderColor: 'var(--line-color)' }}>
        <div className="py-3 sm:py-2.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 shrink-0">
            <img src="/icon.svg" alt="Luma" className="w-8 h-8 sm:w-7 sm:h-7 shrink-0 cursor-pointer" onClick={() => handleSidebarNavigate('photos')} />
            <span className="hidden sm:inline font-semibold tracking-tight text-sm cursor-pointer" onClick={() => handleSidebarNavigate('photos')}>Luma</span>
            <button onClick={() => handleSidebarNavigate('settings')} className="btn-plain hidden lg:inline-flex items-center gap-1.5 text-[11px] ml-1">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              {lanLabel}
            </button>
          </div>

          {/* Search Bar with Inline Filter/Sort Icon */}
          <div className="flex-1 sm:max-w-xl flex items-center gap-3 min-w-0">
            <div
              className="flex-1 flex items-center gap-2.5 px-3.5 py-2 sm:px-3 sm:py-1.5 rounded-xl sm:rounded-lg relative"
              style={{ background: 'var(--pill-active)' }}
              ref={filterMenuRef}
            >
              <Search className="w-4 h-4 sm:w-3.5 sm:h-3.5 opacity-55 shrink-0" />
              <input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value)
                  if (tab !== 'photos' && !(tab === 'albums' && activeAlbumId)) navigate('photos')
                }}
                placeholder="Search photos, dates, tags..."
                className="bg-transparent outline-none text-base sm:text-xs w-full"
              />
              <button
                onClick={() => setShowFilterMenu((v) => !v)}
                title="Filter & Sort"
                className="btn-plain p-1 sm:p-0.5 shrink-0"
                style={{ color: showFilterMenu ? 'var(--text-primary)' : 'var(--text-secondary)' }}
              >
                <SlidersHorizontal className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              </button>

              {showFilterMenu && (
                <div className="glass-strong rounded-lg p-4 w-64 max-w-[calc(100vw-2rem)] absolute right-0 top-10 z-40 space-y-4 text-xs">
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                      Sort By
                    </div>
                    <div className="flex flex-col items-start gap-1">
                      {SORT_FIELDS.map(({ key, label, defaultDir }) => {
                        const [curKey, curDir] = sortBy.split('_') as [string, 'asc' | 'desc']
                        const isActive = curKey === key
                        return (
                          <button
                            key={key}
                            onClick={() => {
                              const nextDir = isActive ? (curDir === 'asc' ? 'desc' : 'asc') : defaultDir
                              setSortBy(`${key}_${nextDir}` as SortOption)
                            }}
                            className={`btn-plain py-1 text-left w-full flex items-center justify-between ${isActive ? 'btn-accent' : ''}`}
                          >
                            <span>{label}</span>
                            {isActive && <span className="font-mono text-[11px]">{curDir === 'asc' ? '↑ Asc' : '↓ Desc'}</span>}
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <div className="space-y-1.5 pt-3 border-t" style={{ borderColor: 'var(--line-color)' }}>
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
                    <div className="space-y-1.5 pt-3 border-t" style={{ borderColor: 'var(--line-color)' }}>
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

          {/* Right Actions (Desktop only; mobile uses bottom bar for Menu + Upload) */}
          <div className="hidden sm:flex items-center gap-3.5 shrink-0">
            {tab === 'photos' && (
              <>
                <button
                  onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
                  className={`btn-plain py-1 text-xs hidden sm:inline-flex items-center gap-1 ${selectMode ? 'btn-accent' : ''}`}
                >
                  <CheckSquare className="w-3.5 h-3.5" />
                  <span className="hidden md:inline">{selectMode ? 'Done' : 'Select'}</span>
                </button>
                <div className="hidden md:flex items-center gap-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
                  <button onClick={() => setRowHeight((h) => Math.max(minRowH, h - 20))} title="Zoom out" className="btn-plain p-1">
                    <ZoomOut className="w-3.5 h-3.5" />
                  </button>
                  <input
                    type="range"
                    aria-label="Gallery zoom"
                    min={minRowH}
                    max={maxRowH}
                    step={5}
                    value={clampedRowH}
                    onChange={(e) => setRowHeight(Number(e.target.value))}
                    className="w-20 accent-[var(--accent)] cursor-pointer"
                  />
                  <button onClick={() => setRowHeight((h) => Math.min(maxRowH, h + 20))} title="Zoom in" className="btn-plain p-1">
                    <ZoomIn className="w-3.5 h-3.5" />
                  </button>
                </div>
              </>
            )}
            <button
              onClick={() => triggerUpload(tab === 'albums' && activeAlbumId ? activeAlbumId : undefined)}
              className="btn-plain btn-accent py-1 text-xs inline-flex items-center gap-1.5"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload</span>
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
          </div>
        </div>
      </header>

      {/* Body: Collapsible Left Sidebar + Main Content */}
      <div className="flex-1 flex min-h-0">
        <Sidebar
          active={activeNavSection}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => {
            setSidebarCollapsed((prev) => {
              const next = !prev
              localStorage.setItem('luma-sidebar-collapsed', next ? '1' : '0')
              void api.patchSettings({ sidebarCollapsed: next }).catch(() => {})
              return next
            })
          }}
          onNavigate={handleSidebarNavigate}
          albums={albums}
          onSelectAlbum={(albumId) => {
            setPendingAlbumId(albumId)
            navigate('albums')
          }}
          uploadPct={uploadPct}
          uploadCount={uploadCount}
          uploadItems={uploadItems}
          diskStats={diskStats}
          mobileOpen={mobileMenuOpen}
          onCloseMobile={() => setMobileMenuOpen(false)}
        />

        <main className="flex-1 min-w-0 px-4 sm:px-6 pt-3 pb-24 sm:pb-12">
          {tab === 'photos' && (
            <div className="flex gap-2">
              <div className="flex-1 min-w-0 space-y-3">
                {/* Mobile Select Bar (pinch-to-zoom replaces zoom slider) */}
                <div className="flex sm:hidden items-center justify-between gap-2 pb-1">
                  <button
                    onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
                    className={`btn-plain py-1.5 px-1 text-sm font-medium inline-flex items-center gap-1.5 ${selectMode ? 'btn-accent' : ''}`}
                  >
                    <CheckSquare className="w-4 h-4" />
                    <span>{selectMode ? 'Done' : 'Select'}</span>
                  </button>
                </div>

                {/* Tags quick-filter strip when Tags is selected in sidebar */}
                {showTagsView && (
                  <div className="flex flex-wrap items-center gap-3 pb-2 border-b text-xs" style={{ borderColor: 'var(--line-color)' }}>
                    <span className="font-semibold">Tags:</span>
                    {tags.length === 0 ? (
                      <span style={{ color: 'var(--text-secondary)' }}>No tags yet — add tags in the Lightbox or Select bar.</span>
                    ) : (
                      tags.map((t) => (
                        <button
                          key={t.name}
                          onClick={() => setActiveTag((cur) => (cur === t.name ? '' : t.name))}
                          className={`btn-plain py-0.5 ${activeTag === t.name ? 'btn-tab-active' : ''}`}
                        >
                          #{t.name} ({t.count})
                        </button>
                      ))
                    )}
                  </div>
                )}

                {/* Active Filter Summary (media type / tag only; never shown for sort changes) */}
                {(mediaFilter !== 'media' || activeTag) && (
                  <div className="flex flex-wrap items-center gap-3 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    {mediaFilter !== 'media' && <span>{mediaFilter}</span>}
                    {activeTag && <span>#{activeTag}</span>}
                    <button
                      onClick={() => {
                        setMediaFilter('media')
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
                  <section className="space-y-2 pb-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold">
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>On This Day</span>
                    </div>
                    <div className="flex gap-2 overflow-x-auto pb-1">
                      {memories.map((m, idx) => (
                        <div
                          key={m.id}
                          onClick={() => setLightbox({ assets: memories, index: idx })}
                          className="w-36 h-24 shrink-0 overflow-hidden cursor-pointer relative rounded-lg"
                        >
                          <img src={`/api/assets/${m.id}/thumb?size=md`} alt={m.origName} loading="lazy" className="w-full h-full object-cover" />
                          <span className="absolute bottom-1.5 left-2 text-white text-[11px] font-medium drop-shadow">
                            {m.dateGroup.slice(-4)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* Empty State or Dense Continuous Square Tile Wall */}
                {mediaAssets.length === 0 ? (
                  <div className="p-12 sm:p-16 text-center space-y-4">
                    <ImageIcon className="w-9 h-9 mx-auto opacity-45" />
                    <div className="text-base font-semibold">Your library is ready</div>
                    <p className="text-xs max-w-sm mx-auto" style={{ color: 'var(--text-secondary)' }}>
                      Drag & drop photos or videos anywhere, tap Upload from your phone, or configure storage folders in Settings.
                    </p>
                    <div className="flex items-center justify-center gap-5 pt-2 text-xs">
                      <button onClick={() => triggerUpload()} className="btn-plain btn-accent py-1">
                        Upload Media
                      </button>
                      <button onClick={() => handleSidebarNavigate('settings')} className="btn-plain py-1">
                        Connect Phone (QR)
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                  <div
                    ref={gridRef}
                    onTouchStart={handleTouchStart}
                    onTouchMove={handleTouchMove}
                    onTouchEnd={handleTouchEnd}
                    className="justified-grid select-none"
                    style={{ ['--row-h' as string]: `${clampedRowH}px` }}
                  >
                    {mediaAssets.map((a, idx) => (
                      <Fragment key={a.id}>
                        {galleryReorder.activeDrag && galleryReorder.partedSlot === idx && (
                          <div
                            className="justified-tile luma-drop-spacer"
                            style={{ ['--ar' as string]: galleryReorder.activeDrag.ar }}
                          />
                        )}
                        <MediaTile
                          asset={a}
                          useSmallThumb={useSmallThumb}
                          compactOverlay={clampedRowH < 120}
                          selectMode={selectMode}
                          selected={selectedIds.has(a.id)}
                          reorderIdx={isCustomSort && !selectMode ? idx : undefined}
                          isPressing={galleryReorder.pressingId === a.id}
                          isDragging={galleryReorder.activeDrag?.asset.id === a.id}
                          isHiddenForPart={galleryReorder.activeDrag?.asset.id === a.id && galleryReorder.partedSlot !== null}
                          onPointerDown={
                            isCustomSort && !selectMode ? (e) => galleryReorder.handleTilePointerDown(e, a, idx) : undefined
                          }
                          onLongPress={() => {
                            if (isCustomSort) return
                            setSelectMode(true)
                            toggleTileSelect(idx, false)
                          }}
                          onClick={(e) => {
                            if (galleryReorder.didReorderDragRef.current) return
                            if (selectMode || e.shiftKey) {
                              if (!selectMode) setSelectMode(true)
                              toggleTileSelect(idx, e.shiftKey)
                            } else {
                              const r = e.currentTarget.getBoundingClientRect()
                              setLightbox({
                                assets: mediaAssets,
                                index: idx,
                                originRect: { left: r.left, top: r.top, width: r.width, height: r.height },
                              })
                            }
                          }}
                        />
                      </Fragment>
                    ))}
                    {galleryReorder.activeDrag && galleryReorder.partedSlot === mediaAssets.length && (
                      <div
                        className="justified-tile luma-drop-spacer"
                        style={{ ['--ar' as string]: galleryReorder.activeDrag.ar }}
                      />
                    )}
                  </div>
                  {galleryReorder.dropLine && (
                    <div
                      className="luma-drop-line"
                      style={{
                        left: `${galleryReorder.dropLine.x}px`,
                        top: `${galleryReorder.dropLine.y}px`,
                        height: `${galleryReorder.dropLine.height}px`,
                      }}
                    />
                  )}
                  {galleryReorder.activeDrag && (
                    <div
                      ref={galleryReorder.ghostRef}
                      className="fixed top-0 left-0 z-[60] pointer-events-none overflow-hidden rounded-lg"
                      style={{
                        width: `${galleryReorder.activeDrag.width}px`,
                        height: `${galleryReorder.activeDrag.height}px`,
                        transform: `translate3d(${galleryReorder.activeDrag.startX - galleryReorder.activeDrag.offsetX}px, ${galleryReorder.activeDrag.startY - galleryReorder.activeDrag.offsetY}px, 0) scale(0.88)`,
                        transformOrigin: '50% 15%',
                        boxShadow: '0 22px 48px rgba(0, 0, 0, 0.55), 0 0 0 2px var(--accent)',
                        willChange: 'transform',
                      }}
                    >
                      {galleryReorder.activeDrag.thumbSrc ? (
                        <img
                          src={galleryReorder.activeDrag.thumbSrc}
                          alt={galleryReorder.activeDrag.asset.origName}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="w-full h-full bg-black/60" />
                      )}
                    </div>
                  )}
                  </>
                )}

                {hasMore && (
                  <div ref={sentinelRef} className="py-6 text-center text-xs" style={{ color: 'var(--text-secondary)' }}>
                    {loadingMore ? 'Loading more...' : ''}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'albums' && (
            <AlbumsView
              albums={albums}
              initialAlbumId={pendingAlbumId}
              onClearInitialAlbum={() => setPendingAlbumId(null)}
              onActiveAlbumChange={setActiveAlbumId}
              refreshKey={albumRefreshKey}
              filterParams={{
                kind: mediaFilter === 'favorites' ? 'media' : mediaFilter,
                favorite: mediaFilter === 'favorites',
                q: debouncedSearch,
                tag: activeTag,
                sort: sortBy,
              }}
              rowHeight={clampedRowH}
              minRowH={minRowH}
              maxRowH={maxRowH}
              onRowHeightChange={setRowHeight}
              onRefresh={loadLibrary}
              onOpenAsset={(assets, index, originRect, isVault) => setLightbox({ assets, index, originRect, isVault })}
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
              initialTab={settingsSubTab}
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
      </div>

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
          <button onClick={() => setBatchPicker((p) => (p === 'edit' ? null : 'edit'))} className="btn-plain inline-flex items-center gap-1">
            <CalendarClock className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> <span className="hidden sm:inline">Edit Info</span>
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
      {batchPicker === 'edit' && selectMode && (
        <BatchEditModal
          selectedAssets={mediaAssets.filter((a) => selectedIds.has(a.id))}
          onClose={() => setBatchPicker(null)}
          onError={showToast}
          onDone={(msg) => {
            showToast(msg)
            exitSelectMode()
            void loadLibrary()
          }}
        />
      )}
      {(batchPicker === 'album' || batchPicker === 'tag') && selectMode && (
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

      {/* Mobile Bottom Bar: Menu (opens sidebar) + Upload, with generous edge padding & larger touch targets */}
      {!(selectMode && selectedIds.size > 0) && (
        <nav className="sm:hidden fixed bottom-0 inset-x-0 z-30 glass-strong border-t px-7 py-3.5 pb-[max(0.95rem,env(safe-area-inset-bottom))] flex items-center justify-between text-sm font-medium" style={{ borderColor: 'var(--line-color)' }}>
          <button
            onClick={() => setMobileMenuOpen(true)}
            className="btn-plain py-1.5 px-2 inline-flex items-center gap-2.5 text-sm font-medium"
          >
            <Menu className="w-5 h-5" />
            <span>Menu</span>
          </button>
          <button
            onClick={() => triggerUpload(tab === 'albums' && activeAlbumId ? activeAlbumId : undefined)}
            className="btn-plain btn-accent py-1.5 px-2 inline-flex items-center gap-2 text-sm font-medium"
          >
            <Upload className="w-5 h-5" />
            <span>Upload</span>
          </button>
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

      {/* Mobile-only Expandable Upload Progress Pill (Desktop uses docked Sidebar Upload Tray) */}
      {uploadPct !== null && (
        <div className="sm:hidden fixed bottom-20 left-1/2 -translate-x-1/2 z-40 glass-strong rounded-2xl w-[min(92vw,20rem)] text-xs overflow-hidden">
          <button
            type="button"
            onClick={() => setMobileUploadExpanded((v) => !v)}
            className="w-full px-4 py-2.5 flex items-center justify-between gap-3 cursor-pointer"
          >
            <span className="inline-flex items-center gap-2 font-medium">
              <CircularProgress pct={uploadPct} size={18} stroke={2.4} />
              <span>Uploading {uploadCount > 0 ? `(${uploadCount})` : ''}</span>
            </span>
            <span className="font-mono text-[11px]">{uploadPct}% {mobileUploadExpanded ? '▾' : '▸'}</span>
          </button>
          {mobileUploadExpanded && uploadItems.length > 0 && (
            <div className="px-4 pb-3 pt-2 max-h-48 overflow-y-auto space-y-2 border-t" style={{ borderColor: 'var(--line-color)' }}>
              {uploadItems.map((item) => (
                <div key={item.id} className="flex items-center gap-2 text-[11px]">
                  <CircularProgress pct={item.pct} size={16} stroke={2.2} />
                  <span className="truncate flex-1">{item.name}</span>
                  <span
                    className="font-mono text-[10px] shrink-0"
                    style={{ color: item.status === 'error' ? '#fb7185' : 'var(--text-secondary)' }}
                  >
                    {item.status === 'error' ? 'Err' : `${item.pct}%`}
                  </span>
                </div>
              ))}
            </div>
          )}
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
          originRect={lightbox.originRect}
          isVault={lightbox.isVault}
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
