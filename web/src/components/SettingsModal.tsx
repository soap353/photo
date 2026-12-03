import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import {
  Copy,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Link2,
  Lock,
  Moon,
  Power,
  RefreshCw,
  RotateCcw,
  Server,
  Smartphone,
  Sun,
  Trash2,
} from 'lucide-react'
import {
  api,
  AppSettings,
  Asset,
  DiskStats,
  ExternalFolder,
  formatBytes,
  ShareItem,
  StatusResponse,
  TrashItem,
} from '../api'

interface Props {
  status: StatusResponse
  theme: 'dark' | 'light'
  initialTab?: SettingsTab
  onThemeChange: (t: 'dark' | 'light') => void
  onLibraryChanged: () => void
  onToast: (msg: string) => void
}

type SettingsTab = 'general' | 'storage' | 'trash' | 'cleanup'

export function SettingsPage({ status, theme, initialTab, onThemeChange, onLibraryChanged, onToast }: Props) {
  const [subTab, setSubTab] = useState<SettingsTab>(initialTab || 'general')

  useEffect(() => {
    if (initialTab) setSubTab(initialTab)
  }, [initialTab])
  const [qrDataUrl, setQrDataUrl] = useState('')

  const [cfg, setCfg] = useState<AppSettings | null>(null)
  const [disk, setDisk] = useState<DiskStats | null>(null)
  const [folders, setFolders] = useState<ExternalFolder[]>([])
  const [shares, setShares] = useState<ShareItem[]>([])
  const [trash, setTrash] = useState<TrashItem[]>([])
  const [cleanup, setCleanup] = useState<{
    largest: Asset[]
    nearDuplicates: Asset[]
    duplicateGroups: { reason: string; assets: Asset[] }[]
  }>({ largest: [], nearDuplicates: [], duplicateGroups: [] })

  // Form inputs
  const [storageDir, setStorageDir] = useState('')
  const [mirrorDir, setMirrorDir] = useState('')
  const [extPath, setExtPath] = useState('')
  const [extLabel, setExtLabel] = useState('')
  const [portInput, setPortInput] = useState('8080')
  const [authModeInput, setAuthModeInput] = useState<'password' | 'none'>('password')
  const [newPassword, setNewPassword] = useState('')
  const [updateInfo, setUpdateInfo] = useState<{
    currentCommit: string
    latestCommit: string
    latestMessage: string
    updateAvailable: boolean
    platform: string
  } | null>(null)
  const [busy, setBusy] = useState(false)

  const primaryLan = status.lanUrls[0] || window.location.origin

  useEffect(() => {
    QRCode.toDataURL(primaryLan, { width: 160, margin: 1 }).then(setQrDataUrl).catch(() => {})
    loadAll()
  }, [primaryLan])

  async function loadAll() {
    const [sCfg, dStats, fRes, shRes, trRes, clRes] = await Promise.all([
      api.getSettings(),
      api.diskStats(),
      api.listExternal(),
      api.listShares(),
      api.listTrash(),
      api.cleanup(),
    ])
    setCfg(sCfg)
    setStorageDir(sCfg.storageDir)
    setMirrorDir(sCfg.mirrorDir)
    setPortInput(String(sCfg.serverPort || sCfg.activePort || 8080))
    setAuthModeInput(sCfg.authMode === 'none' ? 'none' : 'password')
    setDisk(dStats)
    setFolders(fRes.folders)
    setShares(shRes.shares)
    setTrash(trRes.items)
    setCleanup(clRes)
  }

  async function savePatch(patch: Partial<AppSettings>, msg = 'Settings saved') {
    setBusy(true)
    try {
      const updated = await api.patchSettings(patch)
      setCfg(updated)
      setStorageDir(updated.storageDir)
      setMirrorDir(updated.mirrorDir)
      onLibraryChanged()
      onToast(msg)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setBusy(false)
    }
  }

  async function saveAuth(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await api.changeAuth(authModeInput, newPassword)
      setNewPassword('')
      await loadAll()
      onLibraryChanged()
      onToast(authModeInput === 'none' ? 'Switched to Trusted LAN mode' : 'Master passcode updated')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Auth update failed')
    } finally {
      setBusy(false)
    }
  }

  async function browseFolder(title: string, onPicked: (path: string) => void) {
    setBusy(true)
    try {
      const res = await api.pickFolder(title)
      if (!res.cancelled && res.path) {
        onPicked(res.path)
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Folder picker unavailable — type path manually')
    } finally {
      setBusy(false)
    }
  }

  async function syncMirror() {
    setBusy(true)
    try {
      const res = await api.syncMirror()
      if (!res.online) {
        onToast('Mirror drive is currently offline or not configured')
      } else {
        onToast(`Mirror synced: ${res.synced} copied, ${res.alreadyPresent} up-to-date${res.failed ? `, ${res.failed} failed` : ''}`)
      }
      await loadAll()
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Mirror sync failed')
    } finally {
      setBusy(false)
    }
  }

  async function addFolder(e: React.FormEvent) {
    e.preventDefault()
    if (!extPath.trim()) return
    setBusy(true)
    try {
      const res = await api.addExternal(extPath.trim(), extLabel.trim())
      setExtPath('')
      setExtLabel('')
      await loadAll()
      onLibraryChanged()
      onToast(`Folder added — indexed ${res.added} file(s)`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to add folder')
    } finally {
      setBusy(false)
    }
  }

  async function rescan(id: string) {
    setBusy(true)
    try {
      const res = await api.scanExternal(id)
      await loadAll()
      onLibraryChanged()
      onToast(`Rescan complete — ${res.added} new file(s)`)
    } finally {
      setBusy(false)
    }
  }

  async function removeFolder(id: string) {
    if (!confirm('Remove external folder from Luma? (Original files on disk are never deleted.)')) return
    await api.deleteExternal(id)
    await loadAll()
    onLibraryChanged()
    onToast('External folder removed')
  }

  async function restoreItem(id: string) {
    await api.restoreTrash(id)
    await loadAll()
    onLibraryChanged()
    onToast('Restored from Trash')
  }

  async function deleteForever(id: string) {
    if (!confirm('Permanently delete this file from disk?')) return
    await api.deleteTrashPermanent(id)
    await loadAll()
    onLibraryChanged()
    onToast('Permanently deleted')
  }

  async function emptyTrash() {
    if (!confirm(`Permanently delete all ${trash.length} trashed item(s)?`)) return
    const res = await api.emptyTrash()
    await loadAll()
    onLibraryChanged()
    onToast(`Emptied Trash (${res.deleted} removed)`)
  }

  async function trashFromCleanup(id: string) {
    await api.deleteAsset(id)
    await loadAll()
    onLibraryChanged()
    onToast('Moved to Trash (recoverable for 7 days)')
  }

  async function keepBestTrashRest(assetsInGroup: Asset[]) {
    const rest = assetsInGroup.slice(1)
    if (rest.length === 0) return
    setBusy(true)
    try {
      await api.batchAssets({ action: 'trash', assetIds: rest.map((a) => a.id) })
      await loadAll()
      onLibraryChanged()
      onToast(`Moved ${rest.length} duplicate${rest.length > 1 ? 's' : ''} to Trash`)
    } finally {
      setBusy(false)
    }
  }

  const pageTitle =
    subTab === 'trash'
      ? `Trash (${trash.length})`
      : subTab === 'cleanup'
        ? 'Utilities'
        : 'Settings'

  return (
    <div className="max-w-3xl mx-auto space-y-5 px-1 sm:px-0">
      {/* Page Title */}
      <div className="pb-2 border-b" style={{ borderColor: 'var(--glass-border)' }}>
        <h1 className="text-base font-semibold tracking-tight">{pageTitle}</h1>
      </div>

      {/* Page Body */}
      <div className="space-y-5">
          {(subTab === 'general' || subTab === 'storage') && (
            <>
              {/* Appearance */}
              <section className="glass rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold">Appearance</div>
                  <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                    Dark Obsidian Glass or Light Airy Glass
                  </div>
                </div>
                <div className="flex items-center gap-5 text-xs">
                  <button onClick={() => onThemeChange('dark')} className={`btn-plain py-1 inline-flex items-center gap-1.5 ${theme === 'dark' ? 'btn-tab-active' : ''}`}>
                    <Moon className="w-3.5 h-3.5" /> Dark Glass
                  </button>
                  <button onClick={() => onThemeChange('light')} className={`btn-plain py-1 inline-flex items-center gap-1.5 ${theme === 'light' ? 'btn-tab-active' : ''}`}>
                    <Sun className="w-3.5 h-3.5" /> Light Glass
                  </button>
                </div>
              </section>

              {/* Default Gallery Zoom, Sort & Upload Behavior */}
              {cfg && (
                <section className="glass rounded-2xl p-4 space-y-3.5 text-xs">
                  <div className="text-sm font-semibold">Gallery & Upload Defaults</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="space-y-1">
                      <span style={{ color: 'var(--text-secondary)' }}>Default Zoom (columns: {cfg.defaultZoom})</span>
                      <input
                        type="range"
                        min={2}
                        max={12}
                        value={cfg.defaultZoom}
                        onChange={(e) => savePatch({ defaultZoom: Number(e.target.value) }, 'Default zoom updated')}
                        className="w-full accent-[var(--accent)]"
                      />
                    </label>

                    <label className="space-y-1">
                      <span style={{ color: 'var(--text-secondary)' }}>Default Sort</span>
                      <select
                        value={cfg.defaultSort}
                        onChange={(e) => savePatch({ defaultSort: e.target.value }, 'Default sort updated')}
                        className="glass-input w-full px-2.5 py-1.5 rounded-xl text-xs outline-none"
                      >
                        <option value="taken_desc">Date Created (Newest)</option>
                        <option value="taken_asc">Date Created (Oldest)</option>
                        <option value="added_desc">Date Added (Newest)</option>
                        <option value="name_asc">Name (A–Z)</option>
                        <option value="size_desc">Size (Largest)</option>
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span style={{ color: 'var(--text-secondary)' }}>Folder Date Format</span>
                      <select
                        value={cfg.folderFormat}
                        onChange={(e) => savePatch({ folderFormat: e.target.value as 'MM/DD/YYYY' | 'YYYY/MM' }, 'Folder format updated')}
                        className="glass-input w-full px-2.5 py-1.5 rounded-xl text-xs outline-none"
                      >
                        <option value="MM/DD/YYYY">MM/DD/YYYY</option>
                        <option value="YYYY/MM">YYYY/MM</option>
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span style={{ color: 'var(--text-secondary)' }}>
                        Upload Batch Size ({cfg.uploadConcurrency === 0 ? 'Unlimited' : cfg.uploadConcurrency})
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={8}
                        value={cfg.uploadConcurrency}
                        onChange={(e) => savePatch({ uploadConcurrency: Number(e.target.value) }, 'Upload batch size updated')}
                        className="w-full accent-[var(--accent)]"
                      />
                    </label>
                  </div>

                  <label className="flex items-center gap-2 pt-1 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={cfg.dedupeEnabled}
                      onChange={(e) => savePatch({ dedupeEnabled: e.target.checked }, 'Deduplication setting updated')}
                    />
                    <span>Skip duplicate files automatically (SHA-256)</span>
                  </label>
                </section>
              )}

              {/* Password & Auth Mode Switcher */}
              {cfg && (
                <section className="glass rounded-2xl p-4 space-y-3 text-xs">
                  <div className="flex items-center gap-1.5 text-sm font-semibold">
                    <Lock className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                    <span>Access & Passcode</span>
                  </div>
                  {cfg.cliNoAuth ? (
                    <div style={{ color: 'var(--text-secondary)' }}>
                      Running with <code>--no-auth</code> CLI flag. Restart without <code>--no-auth</code> to enable master passcode login.
                    </div>
                  ) : (
                    <form onSubmit={saveAuth} className="space-y-2.5">
                      <div className="flex items-center gap-5">
                        <button type="button" onClick={() => setAuthModeInput('password')} className={`btn-plain py-0.5 ${authModeInput === 'password' ? 'btn-tab-active' : ''}`}>
                          Passcode Login
                        </button>
                        <button type="button" onClick={() => setAuthModeInput('none')} className={`btn-plain py-0.5 ${authModeInput === 'none' ? 'btn-tab-active' : ''}`}>
                          Trusted LAN (No Login)
                        </button>
                      </div>
                      {authModeInput === 'password' && (
                        <input
                          type="password"
                          value={newPassword}
                          onChange={(e) => setNewPassword(e.target.value)}
                          placeholder="New master passcode (4+ chars)"
                          className="glass-input w-full px-3 py-2 rounded-xl text-xs outline-none"
                        />
                      )}
                      <button type="submit" disabled={busy} className="btn-plain btn-accent py-1">
                        Save Access Settings
                      </button>
                    </form>
                  )}
                </section>
              )}

              {/* Server Port, Restart & Shutdown */}
              {cfg && (
                <section className="glass p-4 space-y-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-sm font-semibold">
                      <Server className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                      <span>Service & Port</span>
                    </div>
                    <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      Running on :{cfg.activePort}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <label className="flex items-center gap-2">
                      <span style={{ color: 'var(--text-secondary)' }}>Port</span>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={portInput}
                        onChange={(e) => setPortInput(e.target.value)}
                        className="glass-input w-24 px-2.5 py-1.5 text-xs font-mono outline-none"
                      />
                    </label>
                    <button
                      disabled={busy}
                      onClick={() => {
                        const p = Number(portInput)
                        if (!Number.isInteger(p) || p < 1 || p > 65535) {
                          onToast('Port must be between 1 and 65535')
                          return
                        }
                        savePatch({ serverPort: p }, `Port ${p} saved — click Restart Service to apply`)
                      }}
                      className="btn-plain btn-accent py-1"
                    >
                      Save Port
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-5 pt-2 border-t" style={{ borderColor: 'var(--glass-border)' }}>
                    <button
                      disabled={busy}
                      onClick={async () => {
                        if (!confirm('Restart the Luma service now?')) return
                        setBusy(true)
                        try {
                          const res = await api.restartServer()
                          onToast(`Restarting Luma on port ${res.targetPort}...`)
                          window.setTimeout(() => {
                            const url = new URL(window.location.href)
                            url.port = String(res.targetPort)
                            window.location.href = url.toString()
                          }, 2200)
                        } catch (err) {
                          onToast(err instanceof Error ? err.message : 'Restart failed')
                          setBusy(false)
                        }
                      }}
                      className="btn-plain btn-accent py-1 inline-flex items-center gap-1.5"
                    >
                      <RefreshCw className="w-3.5 h-3.5" /> Restart Service
                    </button>
                    <button
                      disabled={busy}
                      onClick={async () => {
                        if (!confirm('Shut down the Luma service? You will need to start it again on the host machine.')) return
                        setBusy(true)
                        try {
                          await api.shutdownServer()
                          onToast('Luma is shutting down...')
                        } catch (err) {
                          onToast(err instanceof Error ? err.message : 'Shutdown failed')
                          setBusy(false)
                        }
                      }}
                      className="btn-plain btn-danger py-1 inline-flex items-center gap-1.5"
                    >
                      <Power className="w-3.5 h-3.5" /> Shutdown Service
                    </button>
                  </div>
                </section>
              )}

              {/* GitHub Updates (Library-Safe Binary Swap) */}
              <section className="glass p-4 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-semibold">Updates (GitHub)</div>
                  <button
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true)
                      try {
                        const info = await api.checkUpdate()
                        setUpdateInfo(info)
                        onToast(info.updateAvailable ? `New commit available: ${info.latestCommit}` : 'Luma is up to date')
                      } catch (err) {
                        onToast(err instanceof Error ? err.message : 'Update check failed')
                      } finally {
                        setBusy(false)
                      }
                    }}
                    className="btn-plain btn-accent py-1 inline-flex items-center gap-1"
                  >
                    <RefreshCw className="w-3.5 h-3.5" /> Check for Updates
                  </button>
                </div>
                <p style={{ color: 'var(--text-secondary)' }}>
                  Updates replace only the Luma binary from GitHub Releases—your SQLite database, photos, videos, and mirrors are never touched.
                </p>
                {updateInfo && (
                  <div className="pt-1 space-y-1.5">
                    <div>
                      Current: <code className="font-mono">{updateInfo.currentCommit}</code> · Latest:{' '}
                      <code className="font-mono">{updateInfo.latestCommit}</code> ({updateInfo.platform})
                    </div>
                    <div className="truncate" style={{ color: 'var(--text-secondary)' }}>
                      {updateInfo.latestMessage}
                    </div>
                    {updateInfo.updateAvailable && (
                      <button
                        disabled={busy}
                        onClick={async () => {
                          if (!confirm('Download and install the latest Luma binary? Your library data will not be modified.')) return
                          setBusy(true)
                          try {
                            const res = await api.applyUpdate()
                            onToast(res.message)
                          } catch (err) {
                            onToast(err instanceof Error ? err.message : 'Update failed')
                          } finally {
                            setBusy(false)
                          }
                        }}
                        className="btn-plain btn-accent py-1"
                      >
                        Install Update Now
                      </button>
                    )}
                  </div>
                )}
              </section>

              {/* Mobile / LAN Connect */}
              <section className="glass rounded-2xl p-4 flex flex-col sm:flex-row items-center gap-4">
                {qrDataUrl && <img src={qrDataUrl} alt="LAN QR Code" className="w-28 h-28 rounded-2xl bg-white p-1.5 shrink-0" />}
                <div className="space-y-1.5 text-center sm:text-left min-w-0">
                  <div className="flex items-center justify-center sm:justify-start gap-1.5 text-sm font-semibold">
                    <Smartphone className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                    <span>Connect on Local Network</span>
                  </div>
                  <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                    Scan from your phone on the same Wi-Fi to view and upload photos directly.
                  </p>
                  <div className="flex flex-wrap gap-1.5 pt-1 justify-center sm:justify-start">
                    {(status.lanUrls.length ? status.lanUrls : [window.location.origin]).map((u) => (
                      <code key={u} className="text-[11px] px-2 py-0.5 font-mono" style={{ background: 'var(--pill-active)' }}>
                        {u}
                      </code>
                    ))}
                  </div>
                  {status.hasCACert && (
                    <div className="pt-2 space-y-1">
                      <a href="/ca.crt" download="luma-ca.crt" className="btn-plain btn-accent text-xs inline-flex items-center gap-1.5">
                        Download Luma Root CA Certificate (for "Connection is secure")
                      </a>
                      <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        Install &amp; trust once on your PC/phone (Windows: Trusted Root CAs · iOS: Profile → Certificate Trust Settings · Android: CA Certificate) for a green padlock with no warning.
                      </div>
                    </div>
                  )}
                </div>
              </section>

              {/* Active Share Links */}
              {shares.length > 0 && (
                <section className="space-y-2">
                  <div className="flex items-center gap-1.5 text-sm font-semibold">
                    <Link2 className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                    <span>Active Share Links ({shares.length})</span>
                  </div>
                  <div className="glass rounded-2xl divide-y" style={{ borderColor: 'var(--glass-border)' }}>
                    {shares.map((s) => (
                      <div key={s.token} className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
                        <code className="truncate font-mono text-[11px]">{window.location.origin}/s/{s.token}</code>
                        <button
                          onClick={async () => {
                            await api.deleteShare(s.token)
                            await loadAll()
                            onToast('Share link revoked')
                          }}
                          className="btn-plain btn-danger shrink-0 text-xs"
                        >
                          Revoke
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              )}
              {/* Storage Ratio & Usage Bar */}
              {disk && disk.diskTotalBytes > 0 && (() => {
                const pct = Math.min(100, Math.max(1, Math.round((disk.diskUsedBytes / disk.diskTotalBytes) * 100)))
                const lumaUsed = disk.photosBytes + disk.videosBytes + disk.filesBytes + disk.trashBytes + disk.thumbsBytes
                return (
                  <section className="glass rounded-2xl p-4 space-y-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold">Storage Usage</span>
                      <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        {formatBytes(disk.diskUsedBytes)} / {formatBytes(disk.diskTotalBytes)} ({pct}% used · {formatBytes(disk.diskFreeBytes)} available)
                      </span>
                    </div>
                    <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--pill-active)' }}>
                      <div className="h-full transition-all" style={{ width: `${pct}%`, background: 'var(--accent)' }} />
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      Luma library: {formatBytes(lumaUsed)} ({formatBytes(disk.photosBytes)} photos · {formatBytes(disk.videosBytes)} videos · {formatBytes(disk.filesBytes)} files)
                    </div>
                  </section>
                )
              })()}

              {/* Custom Primary Storage Folder */}
              <section className="glass rounded-2xl p-4 space-y-2.5 text-xs">
                <div className="flex items-center gap-1.5 text-sm font-semibold">
                  <HardDrive className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                  <span>Primary Storage Folder</span>
                </div>
                <p style={{ color: 'var(--text-secondary)' }}>
                  Choose the exact folder on this computer/drive where uploaded photos, videos, and files are stored.
                </p>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                  <input
                    value={storageDir}
                    onChange={(e) => setStorageDir(e.target.value)}
                    placeholder="e.g. D:\LumaLibrary or /mnt/drive1/luma"
                    className="glass-input flex-1 px-3 py-2 text-xs outline-none"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      browseFolder('Select Primary Storage Folder', (p) => {
                        setStorageDir(p)
                        savePatch({ storageDir: p }, 'Primary storage folder updated')
                      })
                    }
                    className="btn-plain py-2 px-1 inline-flex items-center gap-1"
                  >
                    <FolderOpen className="w-3.5 h-3.5" /> Browse
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => savePatch({ storageDir }, 'Primary storage folder updated')}
                    className="btn-plain btn-accent py-2 px-1"
                  >
                    Save
                  </button>
                </div>
              </section>

              {/* Optional RAID-1 Mirroring */}
              <section className="glass rounded-2xl p-4 space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-sm font-semibold">
                    <Copy className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                    <span>RAID-1 Drive Mirror (Optional)</span>
                  </div>
                  {cfg?.mirrorDir && (
                    <span className="inline-flex items-center gap-1 text-[11px]">
                      <span className={`w-1.5 h-1.5 rounded-full ${cfg.mirrorOnline ? 'bg-emerald-400' : 'bg-amber-400'}`} />
                      {cfg.mirrorOnline ? 'Mirror Online' : 'Drive Offline'}
                    </span>
                  )}
                </div>
                <p style={{ color: 'var(--text-secondary)' }}>
                  Automatically store a duplicate copy of every uploaded file on a second drive. If unplugged, uploads still succeed and can catch up via Sync Mirror.
                </p>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                  <input
                    value={mirrorDir}
                    onChange={(e) => setMirrorDir(e.target.value)}
                    placeholder="Leave blank to disable (e.g. E:\LumaMirror or /mnt/backup)"
                    className="glass-input flex-1 px-3 py-2 text-xs outline-none"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      browseFolder('Select RAID-1 Mirror Drive Folder', (p) => {
                        setMirrorDir(p)
                        savePatch({ mirrorDir: p }, 'RAID-1 mirror path saved')
                      })
                    }
                    className="btn-plain py-2 px-1 inline-flex items-center gap-1"
                  >
                    <FolderOpen className="w-3.5 h-3.5" /> Browse
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => savePatch({ mirrorDir }, mirrorDir ? 'RAID-1 mirror path saved' : 'RAID-1 mirroring disabled')}
                    className="btn-plain btn-accent py-2 px-1"
                  >
                    Save
                  </button>
                </div>
                {cfg?.mirrorDir && (
                  <div className="pt-1">
                    <button disabled={busy} onClick={syncMirror} className="btn-plain btn-accent py-1 inline-flex items-center gap-1.5">
                      <RefreshCw className="w-3.5 h-3.5" /> Sync All Existing Files to Mirror
                    </button>
                  </div>
                )}
              </section>

              {/* Watched External Folders */}
              <section className="glass rounded-2xl p-4 space-y-3 text-xs">
                <div className="flex items-center gap-1.5 text-sm font-semibold">
                  <FolderPlus className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                  <span>Watched External Folders (Read-Only)</span>
                </div>
                <form onSubmit={addFolder} className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                  <input
                    value={extPath}
                    onChange={(e) => setExtPath(e.target.value)}
                    placeholder="Existing folder path to index in-place"
                    className="glass-input flex-1 px-3 py-2 text-xs outline-none"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => browseFolder('Select Watched External Folder', (p) => setExtPath(p))}
                    className="btn-plain py-2 px-1 inline-flex items-center gap-1"
                  >
                    <FolderOpen className="w-3.5 h-3.5" /> Browse
                  </button>
                  <input
                    value={extLabel}
                    onChange={(e) => setExtLabel(e.target.value)}
                    placeholder="Label"
                    className="glass-input sm:w-24 px-3 py-2 text-xs outline-none"
                  />
                  <button type="submit" disabled={busy} className="btn-plain btn-accent py-2 px-1">
                    Add
                  </button>
                </form>
                {folders.length > 0 && (
                  <div className="divide-y" style={{ borderColor: 'var(--glass-border)' }}>
                    {folders.map((f) => (
                      <div key={f.id} className="py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-medium truncate">{f.label} ({f.assetCount})</div>
                          <div className="text-[11px] truncate" style={{ color: 'var(--text-secondary)' }}>{f.path}</div>
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <button onClick={() => rescan(f.id)} title="Rescan" className="btn-plain p-1"><RefreshCw className="w-3.5 h-3.5" /></button>
                          <button onClick={() => removeFolder(f.id)} title="Remove" className="btn-plain btn-danger p-1"><Trash2 className="w-3.5 h-3.5" /></button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Disk Breakdown & Thumbnail Maintenance */}
              {disk && (
                <section className="glass rounded-2xl p-4 space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold">Storage Breakdown & Thumbnails</span>
                    <span style={{ color: 'var(--text-secondary)' }}>FFmpeg: {status.hasFFmpeg ? 'Active' : 'Not detected'}</span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-[11px]">
                    <div><div style={{ color: 'var(--text-secondary)' }}>Photos</div><div className="font-semibold">{formatBytes(disk.photosBytes)}</div></div>
                    <div><div style={{ color: 'var(--text-secondary)' }}>Videos</div><div className="font-semibold">{formatBytes(disk.videosBytes)}</div></div>
                    <div><div style={{ color: 'var(--text-secondary)' }}>Files</div><div className="font-semibold">{formatBytes(disk.filesBytes)}</div></div>
                    <div><div style={{ color: 'var(--text-secondary)' }}>Trash</div><div className="font-semibold">{formatBytes(disk.trashBytes)}</div></div>
                    <div><div style={{ color: 'var(--text-secondary)' }}>Thumbs</div><div className="font-semibold">{formatBytes(disk.thumbsBytes)}</div></div>
                  </div>
                  <div className="flex flex-wrap gap-5 pt-1">
                    <button
                      onClick={async () => {
                        const r = await api.regenerateThumbs()
                        onToast(`Queued ${r.queued} thumbnail/sprite job(s)`)
                      }}
                      className="btn-plain btn-accent py-1"
                    >
                      Regenerate Missing Thumbs
                    </button>
                    <button
                      onClick={async () => {
                        if (!confirm('Clear cached thumbnails? They can be regenerated anytime.')) return
                        const r = await api.clearThumbs()
                        await loadAll()
                        onToast(`Cleared ${r.removed} thumbnail file(s)`)
                      }}
                      className="btn-plain btn-danger py-1"
                    >
                      Clear Thumbnail Cache
                    </button>
                  </div>
                </section>
              )}
            </>
          )}

          {subTab === 'trash' && (
            <section className="space-y-3 text-xs">
              <div className="flex items-center justify-between">
                <p style={{ color: 'var(--text-secondary)' }}>
                  Deleted items stay recoverable for 7 days before automatic permanent removal.
                </p>
                {trash.length > 0 && (
                  <button onClick={emptyTrash} className="btn-plain btn-danger shrink-0">
                    Empty Trash
                  </button>
                )}
              </div>
              {trash.length === 0 ? (
                <div className="glass rounded-2xl p-8 text-center" style={{ color: 'var(--text-secondary)' }}>
                  Trash is empty.
                </div>
              ) : (
                <div className="glass rounded-2xl divide-y" style={{ borderColor: 'var(--glass-border)' }}>
                  {trash.map((item) => (
                    <div key={item.id} className="px-4 py-3 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="font-medium truncate">{item.origName}</div>
                        <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                          {formatBytes(item.sizeBytes)} · {item.daysLeft}d remaining
                        </div>
                      </div>
                      <div className="flex items-center gap-4 shrink-0">
                        <button onClick={() => restoreItem(item.id)} className="btn-plain btn-accent inline-flex items-center gap-1">
                          <RotateCcw className="w-3.5 h-3.5" /> Restore
                        </button>
                        <button onClick={() => deleteForever(item.id)} className="btn-plain btn-danger">
                          Delete
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {subTab === 'cleanup' && (
            <section className="space-y-5 text-xs">
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-semibold">Duplicate &amp; Near-Duplicate Finder</div>
                    <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      Detects visually identical/similar photos &amp; videos (even if renamed or recompressed), plus matching sizes and filenames.
                    </div>
                  </div>
                  <button
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true)
                      try {
                        setCleanup(await api.cleanup())
                      } finally {
                        setBusy(false)
                      }
                    }}
                    className="btn-plain btn-accent shrink-0"
                  >
                    {busy ? 'Scanning…' : 'Rescan'}
                  </button>
                </div>

                {(!cleanup.duplicateGroups || cleanup.duplicateGroups.length === 0) ? (
                  <div className="glass rounded-2xl p-6 text-center" style={{ color: 'var(--text-secondary)' }}>
                    No duplicates or near-duplicates found.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {cleanup.duplicateGroups.map((grp, gi) => (
                      <div key={gi} className="glass rounded-2xl p-3.5 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="px-2 py-0.5 rounded-md text-[11px] font-medium" style={{ background: 'var(--pill-active)' }}>
                              {grp.reason}
                            </span>
                            <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                              {grp.assets.length} copies
                            </span>
                          </div>
                          <button
                            disabled={busy}
                            onClick={() => keepBestTrashRest(grp.assets)}
                            className="btn-plain btn-danger text-[11px]"
                          >
                            Keep Best, Trash Rest
                          </button>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          {grp.assets.map((a, idx) => (
                            <div
                              key={a.id}
                              className="flex items-center gap-3 p-2 rounded-xl"
                              style={{ background: 'var(--pill-active)' }}
                            >
                              {a.kind === 'image' || a.kind === 'video' ? (
                                <img
                                  src={`/api/assets/${a.id}/thumb?size=sm`}
                                  alt={a.origName}
                                  className="w-14 h-14 rounded-lg object-cover shrink-0 bg-black/20"
                                />
                              ) : (
                                <div className="w-14 h-14 rounded-lg shrink-0 flex items-center justify-center text-[10px] font-mono bg-black/20">
                                  FILE
                                </div>
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-medium truncate">{a.origName}</span>
                                  {idx === 0 && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/20 text-emerald-400 shrink-0">
                                      Best
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                                  {formatBytes(a.sizeBytes)}
                                  {a.width > 0 ? ` · ${a.width}×${a.height}` : ''} · {a.dateGroup}
                                </div>
                              </div>
                              <button onClick={() => trashFromCleanup(a.id)} className="btn-plain btn-danger shrink-0">
                                Trash
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          )}
      </div>
    </div>
  )
}
