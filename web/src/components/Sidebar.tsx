import { useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  FileText,
  FolderHeart,
  HardDrive,
  Heart,
  Image as ImageIcon,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Tag,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react'
import { Album, DiskStats, formatBytes } from '../api'

export type NavSection =
  | 'photos'
  | 'files'
  | 'favorites'
  | 'albums'
  | 'tags'
  | 'utilities'
  | 'trash'
  | 'locked'
  | 'settings'

export interface UploadFileItem {
  id: string
  name: string
  size: number
  pct: number
  status: 'queued' | 'uploading' | 'done' | 'error'
}

export function CircularProgress({ pct, size = 18, stroke = 2.2 }: { pct: number; size?: number; stroke?: number }) {
  const clamped = Math.max(0, Math.min(100, pct))
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const offset = c * (1 - clamped / 100)
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="shrink-0 -rotate-90">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--pill-active)" strokeWidth={stroke} />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke="var(--accent)"
        strokeWidth={stroke}
        strokeDasharray={c}
        strokeDashoffset={offset}
        strokeLinecap="round"
        style={{ transition: 'stroke-dashoffset 140ms linear' }}
      />
    </svg>
  )
}

interface Props {
  active: NavSection
  collapsed: boolean
  onToggleCollapse: () => void
  onNavigate: (section: NavSection, settingsSubTab?: 'storage' | 'trash' | 'cleanup') => void
  albums: Album[]
  onSelectAlbum: (albumId: string) => void
  uploadPct: number | null
  uploadCount: number
  uploadItems: UploadFileItem[]
  diskStats: DiskStats | null
  mobileOpen?: boolean
  onCloseMobile?: () => void
}

export function Sidebar({
  active,
  collapsed,
  onToggleCollapse,
  onNavigate,
  albums,
  onSelectAlbum,
  uploadPct,
  uploadCount,
  uploadItems,
  diskStats,
  mobileOpen = false,
  onCloseMobile,
}: Props) {
  const [albumsOpen, setAlbumsOpen] = useState(true)
  const [uploadsExpanded, setUploadsExpanded] = useState(false)

  const itemCls = (isActive: boolean) =>
    `w-full flex items-center gap-3 px-3 py-2 rounded-lg text-xs transition cursor-pointer ${
      isActive ? 'font-semibold' : 'opacity-75 hover:opacity-100'
    }`

  const itemStyle = (isActive: boolean) => ({
    background: isActive ? 'var(--pill-active)' : 'transparent',
    color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)',
  })

  const lockedAlbums = albums.filter((a) => a.isLocked)
  const showLabels = mobileOpen || !collapsed
  const navAndClose = (section: NavSection, sub?: 'storage' | 'trash' | 'cleanup') => {
    onNavigate(section, sub)
    onCloseMobile?.()
  }

  return (
    <>
      {mobileOpen && (
        <div
          className="sm:hidden fixed inset-0 z-40"
          style={{ background: 'var(--backdrop)', backdropFilter: 'blur(8px)' }}
          onClick={onCloseMobile}
        />
      )}
      <aside
        className={`${
          mobileOpen ? 'fixed inset-y-0 left-0 z-50 flex w-64 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]' : 'hidden'
        } sm:flex flex-col shrink-0 border-r sm:sticky sm:top-[53px] sm:h-[calc(100vh-53px)] sm:self-start transition-all duration-200 select-none ${
          mobileOpen ? 'w-64' : collapsed ? 'w-14' : 'w-56'
        }`}
        style={{ borderColor: 'var(--line-color)', background: 'var(--canvas-bg)' }}
      >
        {/* Top Collapse / Close Toggle */}
        <div className={`px-3 pt-3 pb-2 flex items-center ${!mobileOpen && collapsed ? 'justify-center' : 'justify-between'}`}>
          {(mobileOpen || !collapsed) && (
            <span className="text-[10px] font-semibold uppercase tracking-wider px-1" style={{ color: 'var(--text-secondary)' }}>
              Browse
            </span>
          )}
          {mobileOpen ? (
            <button onClick={onCloseMobile} title="Close menu" className="btn-plain p-1 rounded-md sm:hidden">
              <X className="w-4 h-4" />
            </button>
          ) : (
            <button
              onClick={onToggleCollapse}
              title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              className="btn-plain p-1 rounded-md"
            >
              {collapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
            </button>
          )}
        </div>

      {/* Scrollable Nav */}
      <div className="flex-1 overflow-y-auto px-2 space-y-1">
        <button onClick={() => navAndClose('photos')} className={itemCls(active === 'photos')} style={itemStyle(active === 'photos')} title="Photos">
          <ImageIcon className="w-4 h-4 shrink-0" />
          {showLabels && <span>Photos</span>}
        </button>

        <button onClick={() => navAndClose('files')} className={itemCls(active === 'files')} style={itemStyle(active === 'files')} title="Files">
          <FileText className="w-4 h-4 shrink-0" />
          {showLabels && <span>Files</span>}
        </button>

        {/* LIBRARY Section */}
        {showLabels && (
          <div className="pt-4 pb-1 px-3 text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
            Library
          </div>
        )}

        <button onClick={() => navAndClose('favorites')} className={itemCls(active === 'favorites')} style={itemStyle(active === 'favorites')} title="Favorites">
          <Heart className="w-4 h-4 shrink-0" />
          {showLabels && <span>Favorites</span>}
        </button>

        {/* Expandable Albums Tree */}
        <div>
          <div className="flex items-center">
            <button
              onClick={() => navAndClose('albums')}
              className={itemCls(active === 'albums')}
              style={itemStyle(active === 'albums')}
              title="Albums"
            >
              <FolderHeart className="w-4 h-4 shrink-0" />
              {showLabels && <span className="flex-1 text-left">Albums</span>}
            </button>
            {showLabels && albums.length > 0 && (
              <button
                onClick={() => setAlbumsOpen((v) => !v)}
                className="btn-plain p-1.5 mr-1"
                title={albumsOpen ? 'Collapse albums' : 'Expand albums'}
              >
                {albumsOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              </button>
            )}
          </div>

          {showLabels && albumsOpen && albums.length > 0 && (
            <div className="pl-4 pr-1 py-1 space-y-0.5">
              {albums.slice(0, 8).map((al) => (
                <button
                  key={al.id}
                  onClick={() => {
                    onSelectAlbum(al.id)
                    onCloseMobile?.()
                  }}
                  className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md text-xs opacity-80 hover:opacity-100 cursor-pointer"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <div className="w-5 h-5 rounded-sm overflow-hidden shrink-0 flex items-center justify-center" style={{ background: 'var(--pill-active)' }}>
                    {al.isLocked ? (
                      <Lock className="w-2.5 h-2.5" />
                    ) : al.coverAssetId ? (
                      <img src={`/api/assets/${al.coverAssetId}/thumb?size=sm`} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <FolderHeart className="w-3 h-3 opacity-60" />
                    )}
                  </div>
                  <span className="truncate">{al.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <button onClick={() => navAndClose('tags')} className={itemCls(active === 'tags')} style={itemStyle(active === 'tags')} title="Tags">
          <Tag className="w-4 h-4 shrink-0" />
          {showLabels && <span>Tags</span>}
        </button>

        <button
          onClick={() => navAndClose('utilities', 'cleanup')}
          className={itemCls(active === 'utilities')}
          style={itemStyle(active === 'utilities')}
          title="Utilities (Cleanup)"
        >
          <Wrench className="w-4 h-4 shrink-0" />
          {showLabels && <span>Utilities</span>}
        </button>

        <button
          onClick={() => navAndClose('trash', 'trash')}
          className={itemCls(active === 'trash')}
          style={itemStyle(active === 'trash')}
          title="Trash"
        >
          <Trash2 className="w-4 h-4 shrink-0" />
          {showLabels && <span>Trash</span>}
        </button>

        <button
          onClick={() => {
            if (lockedAlbums.length === 1) {
              onSelectAlbum(lockedAlbums[0].id)
              onCloseMobile?.()
            } else {
              navAndClose('albums')
            }
          }}
          className={itemCls(active === 'locked')}
          style={itemStyle(active === 'locked')}
          title="Locked Vault"
        >
          <Lock className="w-4 h-4 shrink-0" />
          {showLabels && <span>Locked Vault</span>}
        </button>

        <div className="pt-2 mt-2 border-t" style={{ borderColor: 'var(--line-color)' }}>
          <button onClick={() => navAndClose('settings')} className={itemCls(active === 'settings')} style={itemStyle(active === 'settings')} title="Settings">
            <Settings className="w-4 h-4 shrink-0" />
            {showLabels && <span>Settings</span>}
          </button>
        </div>
      </div>

      {/* Docked Expandable Live Upload Tray at Bottom of Sidebar */}
      {uploadPct !== null && (
        <div className="border-t text-xs" style={{ borderColor: 'var(--line-color)' }}>
          <button
            type="button"
            onClick={() => setUploadsExpanded((v) => !v)}
            className="w-full p-3 flex items-center justify-between gap-2 hover:opacity-100 opacity-90 transition cursor-pointer"
            title="Toggle per-file upload progress"
          >
            <span className="inline-flex items-center gap-2 font-medium truncate">
              <CircularProgress pct={uploadPct} size={18} stroke={2.4} />
              {showLabels && <span className="truncate">Uploading {uploadCount > 0 ? `(${uploadCount})` : ''}</span>}
            </span>
            {showLabels && (
              <span className="inline-flex items-center gap-1 shrink-0">
                <span className="font-mono text-[11px]">{uploadPct}%</span>
                {uploadsExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              </span>
            )}
          </button>
          {showLabels && uploadsExpanded && uploadItems.length > 0 && (
            <div className="px-3 pb-3 max-h-48 overflow-y-auto space-y-2 border-t pt-2" style={{ borderColor: 'var(--line-color)' }}>
              {uploadItems.map((item) => (
                <div key={item.id} className="flex items-center gap-2 text-[11px]">
                  <CircularProgress pct={item.pct} size={16} stroke={2.2} />
                  <span className="truncate flex-1" title={item.name}>
                    {item.name}
                  </span>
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

      {/* Storage Ratio Widget at Bottom of Sidebar */}
      {diskStats && diskStats.diskTotalBytes > 0 && (() => {
        const pct = Math.min(100, Math.max(1, Math.round((diskStats.diskUsedBytes / diskStats.diskTotalBytes) * 100)))
        return (
          <button
            onClick={() => navAndClose('settings', 'storage')}
            title={`Storage: ${formatBytes(diskStats.diskUsedBytes)} of ${formatBytes(diskStats.diskTotalBytes)} used (${formatBytes(diskStats.diskFreeBytes)} available)`}
            className="p-3 border-t text-left text-xs space-y-1.5 w-full hover:opacity-100 opacity-85 transition cursor-pointer"
            style={{ borderColor: 'var(--line-color)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium truncate">
                <HardDrive className="w-3.5 h-3.5 shrink-0" />
                {showLabels && <span>Storage</span>}
              </span>
              {showLabels && (
                <span className="font-mono text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                  {pct}%
                </span>
              )}
            </div>
            {showLabels && (
              <div className="text-[11px] truncate" style={{ color: 'var(--text-secondary)' }}>
                {formatBytes(diskStats.diskUsedBytes)} of {formatBytes(diskStats.diskTotalBytes)} used
              </div>
            )}
            <div className="w-full h-1 rounded-full overflow-hidden" style={{ background: 'var(--pill-active)' }}>
              <div className="h-full transition-all" style={{ width: `${pct}%`, background: 'var(--accent)' }} />
            </div>
          </button>
        )
      })()}
    </aside>
    </>
  )
}
