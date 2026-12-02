import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { FolderPlus, Link2, RefreshCw, Smartphone, Trash2, X } from 'lucide-react'
import { api, ExternalFolder, formatBytes, ShareItem, StatusResponse } from '../api'

interface Props {
  status: StatusResponse
  onClose: () => void
  onLibraryChanged: () => void
  onToast: (msg: string) => void
}

export function SettingsModal({ status, onClose, onLibraryChanged, onToast }: Props) {
  const [qrDataUrl, setQrDataUrl] = useState('')
  const [folders, setFolders] = useState<ExternalFolder[]>([])
  const [shares, setShares] = useState<ShareItem[]>([])
  const [extPath, setExtPath] = useState('')
  const [extLabel, setExtLabel] = useState('')
  const [busy, setBusy] = useState(false)

  const primaryLan = status.lanUrls[0] || window.location.origin

  useEffect(() => {
    QRCode.toDataURL(primaryLan, { width: 180, margin: 1 }).then(setQrDataUrl).catch(() => {})
    loadData()
  }, [primaryLan])

  async function loadData() {
    const [fRes, sRes] = await Promise.all([api.listExternal(), api.listShares()])
    setFolders(fRes.folders)
    setShares(sRes.shares)
  }

  async function addFolder(e: React.FormEvent) {
    e.preventDefault()
    if (!extPath.trim()) return
    setBusy(true)
    try {
      const res = await api.addExternal(extPath.trim(), extLabel.trim())
      setExtPath('')
      setExtLabel('')
      await loadData()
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
      await loadData()
      onLibraryChanged()
      onToast(`Rescan complete — ${res.added} new file(s)`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Scan failed')
    } finally {
      setBusy(false)
    }
  }

  async function removeFolder(id: string) {
    if (!confirm('Remove external folder from Luma? (Original files on disk are never deleted.)')) return
    await api.deleteExternal(id)
    await loadData()
    onLibraryChanged()
    onToast('External folder removed')
  }

  async function revokeShare(token: string) {
    await api.deleteShare(token)
    await loadData()
    onToast('Share link revoked')
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--backdrop)', backdropFilter: 'blur(20px)' }}>
      <div className="glass-strong rounded-3xl p-6 w-full max-w-xl max-h-[86vh] overflow-y-auto space-y-6">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold tracking-tight">Connect & Settings</h2>
          <button onClick={onClose} className="w-8 h-8 rounded-xl flex items-center justify-center hover:bg-white/10 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mobile / LAN Connect */}
        <section className="glass rounded-2xl p-4 flex flex-col sm:flex-row items-center gap-4">
          {qrDataUrl && <img src={qrDataUrl} alt="LAN QR Code" className="w-32 h-32 rounded-2xl bg-white p-1.5 shrink-0" />}
          <div className="space-y-1.5 text-center sm:text-left min-w-0">
            <div className="flex items-center justify-center sm:justify-start gap-1.5 text-sm font-semibold">
              <Smartphone className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              <span>Connect on Local Network</span>
            </div>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Scan from your phone on the same Wi-Fi to view and upload photos directly, then tap "Add to Home Screen" for the mobile app feel.
            </p>
            <div className="flex flex-wrap gap-1.5 pt-1 justify-center sm:justify-start">
              {(status.lanUrls.length ? status.lanUrls : [window.location.origin]).map((u) => (
                <code key={u} className="text-[11px] px-2.5 py-1 rounded-lg font-mono" style={{ background: 'var(--pill-active)' }}>
                  {u}
                </code>
              ))}
            </div>
          </div>
        </section>

        {/* Watched External Folders */}
        <section className="space-y-3">
          <div className="flex items-center gap-1.5 text-sm font-semibold">
            <FolderPlus className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <span>Watched External Folders (Read-Only)</span>
          </div>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Index existing folders on your PC or drive in-place without copying files.
          </p>
          <form onSubmit={addFolder} className="flex flex-col sm:flex-row gap-2">
            <input
              value={extPath}
              onChange={(e) => setExtPath(e.target.value)}
              placeholder="Full folder path (e.g. D:\Photos or /mnt/photos)"
              className="glass-input flex-1 px-3 py-2 rounded-xl text-xs outline-none"
            />
            <input
              value={extLabel}
              onChange={(e) => setExtLabel(e.target.value)}
              placeholder="Label (optional)"
              className="glass-input sm:w-32 px-3 py-2 rounded-xl text-xs outline-none"
            />
            <button
              type="submit"
              disabled={busy}
              className="px-3.5 py-2 rounded-xl text-xs font-medium cursor-pointer disabled:opacity-50"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              Add
            </button>
          </form>

          {folders.length > 0 && (
            <div className="glass rounded-2xl divide-y" style={{ borderColor: 'var(--glass-border)' }}>
              {folders.map((f) => (
                <div key={f.id} className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="font-medium truncate">{f.label} ({f.assetCount})</div>
                    <div className="text-[11px] truncate" style={{ color: 'var(--text-secondary)' }}>{f.path}</div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button onClick={() => rescan(f.id)} title="Rescan" className="w-7 h-7 rounded-lg flex items-center justify-center hover:bg-white/10 cursor-pointer">
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>
                    <button onClick={() => removeFolder(f.id)} title="Remove" className="w-7 h-7 rounded-lg flex items-center justify-center text-rose-400 hover:bg-rose-500/20 cursor-pointer">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Active Share Links */}
        {shares.length > 0 && (
          <section className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-sm font-semibold">
              <Link2 className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              <span>Active Share Links ({shares.length})</span>
            </div>
            <div className="glass rounded-2xl divide-y" style={{ borderColor: 'var(--glass-border)' }}>
              {shares.map((s) => (
                <div key={s.token} className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
                  <code className="truncate font-mono text-[11px]">{window.location.origin}/s/{s.token}</code>
                  <button onClick={() => revokeShare(s.token)} className="text-rose-400 hover:underline shrink-0 cursor-pointer">
                    Revoke
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Library Stats */}
        <section className="glass rounded-2xl p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
          <span>
            {status.stats.photos} photos · {status.stats.videos} videos · {status.stats.files} files ({formatBytes(status.stats.bytes)})
          </span>
          <span>FFmpeg: {status.hasFFmpeg ? 'Active' : 'Not detected'}</span>
        </section>
      </div>
    </div>
  )
}
