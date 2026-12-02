import { useState } from 'react'
import { Download, Eye, FileText, Share2, Trash2, Upload, X } from 'lucide-react'
import { api, Asset, formatBytes } from '../api'

interface Props {
  files: Asset[]
  onUploadClick: () => void
  onRefresh: () => void
  onToast: (msg: string) => void
}

function extBadge(name: string): { label: string; bg: string; fg: string } {
  const ext = (name.split('.').pop() || 'FILE').toUpperCase().slice(0, 4)
  if (ext === 'PDF') return { label: 'PDF', bg: 'rgba(239,68,68,0.18)', fg: '#f87171' }
  if (['ZIP', 'RAR', '7Z', 'TAR', 'GZ'].includes(ext)) return { label: ext, bg: 'rgba(59,130,246,0.18)', fg: '#60a5fa' }
  if (['MP3', 'WAV', 'M4A', 'FLAC', 'OGG'].includes(ext)) return { label: ext, bg: 'rgba(16,185,129,0.18)', fg: '#34d399' }
  return { label: ext, bg: 'rgba(168,85,247,0.18)', fg: '#c084fc' }
}

export function FilesView({ files, onUploadClick, onRefresh, onToast }: Props) {
  const [preview, setPreview] = useState<Asset | null>(null)

  async function shareFile(f: Asset) {
    try {
      const res = await api.createShare({ targetType: 'asset', targetId: f.id })
      const url = `${window.location.origin}${res.url}`
      await navigator.clipboard?.writeText(url).catch(() => {})
      onToast(`Share link copied: ${url}`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Share failed')
    }
  }

  async function removeFile(f: Asset) {
    if (!confirm(`Delete "${f.origName}"?`)) return
    try {
      await api.deleteAsset(f.id)
      onRefresh()
      onToast('File deleted')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Delete failed')
    }
  }

  const canPreview = (f: Asset) =>
    f.mime === 'application/pdf' || f.mime.startsWith('audio/') || f.mime.startsWith('text/')

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">All Files</h2>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Documents, audio, archives, and any non-media file stored in MM/DD/YYYY folders.
          </p>
        </div>
        <button onClick={onUploadClick} className="btn-plain btn-accent py-1 text-xs inline-flex items-center gap-1.5">
          <Upload className="w-3.5 h-3.5" />
          Upload Files
        </button>
      </div>

      {files.length === 0 ? (
        <div className="glass rounded-3xl p-12 text-center space-y-3">
          <FileText className="w-8 h-8 mx-auto opacity-50" />
          <div className="text-sm font-medium">No general files yet</div>
          <p className="text-xs max-w-xs mx-auto" style={{ color: 'var(--text-secondary)' }}>
            Drop PDFs, ZIPs, audio recordings, or any other files here to access them from every device on your network.
          </p>
        </div>
      ) : (
        <div className="glass rounded-3xl overflow-hidden divide-y" style={{ borderColor: 'var(--glass-border)' }}>
          {files.map((f) => {
            const badge = extBadge(f.origName)
            return (
              <div
                key={f.id}
                className="px-4 sm:px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-white/[0.03] transition"
                style={{ borderColor: 'var(--glass-border)' }}
              >
                <div className="flex items-center gap-3.5 min-w-0">
                  <div
                    className="w-10 h-10 rounded-xl flex items-center justify-center text-[11px] font-semibold shrink-0"
                    style={{ background: badge.bg, color: badge.fg }}
                  >
                    {badge.label}
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-medium truncate">{f.origName}</div>
                    <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      {f.dateGroup} · {formatBytes(f.sizeBytes)}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-3 shrink-0">
                  {canPreview(f) && (
                    <button onClick={() => setPreview(f)} title="Preview" className="btn-plain p-1">
                      <Eye className="w-4 h-4" />
                    </button>
                  )}
                  <button onClick={() => shareFile(f)} title="Share link" className="btn-plain p-1">
                    <Share2 className="w-4 h-4" />
                  </button>
                  <a href={`/api/assets/${f.id}/file?download=1`} title="Download" className="btn-plain p-1 inline-flex">
                    <Download className="w-4 h-4" />
                  </a>
                  <button onClick={() => removeFile(f)} title="Delete" className="btn-plain btn-danger p-1">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {preview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--backdrop)', backdropFilter: 'blur(20px)' }}>
          <div className="glass-strong rounded-3xl p-5 w-full max-w-3xl max-h-[85vh] flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold truncate">{preview.origName}</span>
              <button onClick={() => setPreview(null)} className="btn-plain p-1">
                <X className="w-4 h-4" />
              </button>
            </div>
            {preview.mime.startsWith('audio/') ? (
              <audio src={`/api/assets/${preview.id}/file`} controls autoPlay className="w-full my-6" />
            ) : (
              <iframe src={`/api/assets/${preview.id}/file`} title={preview.origName} className="w-full h-[65vh] rounded-2xl bg-white" />
            )}
          </div>
        </div>
      )}
    </div>
  )
}
