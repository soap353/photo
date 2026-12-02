import { useState } from 'react'
import { ChevronDown, ChevronUp, Download, Eye, FileText, Info, Share2, Trash2, Upload, X } from 'lucide-react'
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
  const [details, setDetails] = useState<Asset | null>(null)
  const [showAllMeta, setShowAllMeta] = useState(false)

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
    if (!confirm(`Move "${f.origName}" to Trash?`)) return
    try {
      await api.deleteAsset(f.id)
      onRefresh()
      onToast('Moved to Trash')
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
            Documents, audio, archives, and any non-media file with full retained metadata.
          </p>
        </div>
        <button onClick={onUploadClick} className="btn-plain btn-accent py-1 text-xs inline-flex items-center gap-1.5">
          <Upload className="w-3.5 h-3.5" />
          Upload Files
        </button>
      </div>

      {files.length === 0 ? (
        <div className="glass p-12 text-center space-y-3">
          <FileText className="w-8 h-8 mx-auto opacity-50" />
          <div className="text-sm font-medium">No general files yet</div>
          <p className="text-xs max-w-xs mx-auto" style={{ color: 'var(--text-secondary)' }}>
            Drop PDFs, ZIPs, audio recordings, or any other files here to access them from every device on your network.
          </p>
        </div>
      ) : (
        <div className="glass overflow-hidden divide-y" style={{ borderColor: 'var(--glass-border)' }}>
          {files.map((f) => {
            const badge = extBadge(f.origName)
            return (
              <div
                key={f.id}
                className="px-4 sm:px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-white/[0.03] transition"
              >
                <div className="flex items-center gap-3.5 min-w-0">
                  <div
                    className="w-10 h-10 flex items-center justify-center text-[11px] font-semibold shrink-0"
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
                  <button
                    onClick={() => {
                      setDetails(f)
                      setShowAllMeta(false)
                    }}
                    title="Details & Metadata"
                    className="btn-plain p-1"
                  >
                    <Info className="w-4 h-4" />
                  </button>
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
                  <button onClick={() => removeFile(f)} title="Move to Trash" className="btn-plain btn-danger p-1">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* File Preview Modal */}
      {preview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--backdrop)', backdropFilter: 'blur(20px)' }}>
          <div className="glass-strong p-5 w-full max-w-3xl max-h-[85vh] flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold truncate">{preview.origName}</span>
              <button onClick={() => setPreview(null)} className="btn-plain p-1">
                <X className="w-4 h-4" />
              </button>
            </div>
            {preview.mime.startsWith('audio/') ? (
              <audio src={`/api/assets/${preview.id}/file`} controls autoPlay className="w-full my-6" />
            ) : (
              <iframe src={`/api/assets/${preview.id}/file`} title={preview.origName} className="w-full h-[65vh] bg-white" />
            )}
          </div>
        </div>
      )}

      {/* General File Details & Full Metadata Modal */}
      {details && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--backdrop)', backdropFilter: 'blur(20px)' }}>
          <div className="glass-strong p-6 w-full max-w-md max-h-[85vh] overflow-y-auto space-y-4 text-xs">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold truncate">{details.origName}</h3>
              <button onClick={() => setDetails(null)} className="btn-plain p-1">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-2">
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Date Created</span>
                <span>{new Date(details.takenAt).toLocaleString()}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Date Added</span>
                <span>{new Date(details.createdAt).toLocaleString()}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Size</span>
                <span>{formatBytes(details.sizeBytes)}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>MIME Type</span>
                <span className="font-mono text-[11px]">{details.mime}</span>
              </div>
              {details.sha256 && (
                <div className="space-y-0.5 pt-1">
                  <div style={{ color: 'var(--text-secondary)' }}>SHA-256</div>
                  <div className="font-mono text-[10px] break-all opacity-80">{details.sha256}</div>
                </div>
              )}
              {details.storagePath && (
                <div className="space-y-0.5 pt-1">
                  <div style={{ color: 'var(--text-secondary)' }}>Storage Path</div>
                  <div className="font-mono text-[10px] break-all opacity-80">{details.storagePath}</div>
                </div>
              )}
            </div>

            {Object.keys(details.exif || {}).length > 0 && (
              <div className="pt-2 border-t space-y-2" style={{ borderColor: 'var(--glass-border)' }}>
                <button
                  onClick={() => setShowAllMeta((v) => !v)}
                  className="btn-plain w-full flex items-center justify-between py-1"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <span className="font-medium">All Metadata ({Object.keys(details.exif).length})</span>
                  {showAllMeta ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>
                {showAllMeta && (
                  <div className="divide-y text-[11px] max-h-56 overflow-y-auto" style={{ borderColor: 'var(--glass-border)' }}>
                    {Object.entries(details.exif)
                      .sort(([a], [b]) => a.localeCompare(b))
                      .map(([k, v]) => (
                        <div key={k} className="py-1.5 flex justify-between gap-3">
                          <span className="font-mono shrink-0" style={{ color: 'var(--text-secondary)' }}>
                            {k}
                          </span>
                          <span className="text-right break-all">{String(v)}</span>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
