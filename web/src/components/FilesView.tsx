import { useEffect, useState } from 'react'
import { ChevronDown, ChevronUp, Copy, Download, Eye, FileArchive, FileText, Folder, Info, Trash2, Upload, X } from 'lucide-react'
import { api, Asset, formatBytes } from '../api'

interface Props {
  files: Asset[]
  onUploadClick: () => void
  onRefresh: () => void
  onToast: (msg: string) => void
}

type ViewerKind = 'pdf' | 'audio' | 'video' | 'image' | 'csv' | 'text' | 'zip' | null

const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'py', 'go', 'rs', 'c', 'cpp', 'cc', 'h', 'hpp', 'java', 'kt', 'swift', 'rb', 'php',
  'html', 'htm', 'css', 'scss', 'xml', 'svg', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf',
  'log', 'sh', 'bash', 'zsh', 'bat', 'ps1', 'sql', 'env', 'gitignore', 'dockerfile',
])

const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac', 'opus', 'weba'])
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv'])
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp'])

function fileExt(name: string): string {
  const parts = name.toLowerCase().split('.')
  return parts.length > 1 ? parts[parts.length - 1] : ''
}

function getViewerKind(f: Asset): ViewerKind {
  const ext = fileExt(f.origName)
  const mime = (f.mime || '').toLowerCase()
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (mime.startsWith('audio/') || AUDIO_EXTS.has(ext)) return 'audio'
  if (mime.startsWith('video/') || VIDEO_EXTS.has(ext)) return 'video'
  if (mime.startsWith('image/') || IMAGE_EXTS.has(ext)) return 'image'
  if (ext === 'csv' || ext === 'tsv' || mime === 'text/csv') return 'csv'
  if (ext === 'zip' || mime === 'application/zip' || mime === 'application/x-zip-compressed') return 'zip'
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || TEXT_EXTS.has(ext)) return 'text'
  return null
}

function parseDelimited(raw: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (inQuotes) {
      if (ch === '"' && raw[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cell += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(cell)
      cell = ''
    } else if (ch === '\r' && raw[i + 1] === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i++
      if (rows.length >= 500) break
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      if (rows.length >= 500) break
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

function extBadge(name: string): { label: string; bg: string; fg: string } {
  const ext = (name.split('.').pop() || 'FILE').toUpperCase().slice(0, 4)
  if (ext === 'PDF') return { label: 'PDF', bg: 'rgba(239,68,68,0.18)', fg: '#f87171' }
  if (['ZIP', 'RAR', '7Z', 'TAR', 'GZ'].includes(ext)) return { label: ext, bg: 'rgba(59,130,246,0.18)', fg: '#60a5fa' }
  if (['MP3', 'WAV', 'M4A', 'FLAC', 'OGG'].includes(ext)) return { label: ext, bg: 'rgba(16,185,129,0.18)', fg: '#34d399' }
  if (['CSV', 'TSV'].includes(ext)) return { label: ext, bg: 'rgba(34,197,94,0.18)', fg: '#4ade80' }
  if (['TXT', 'MD', 'JSON', 'LOG'].includes(ext)) return { label: ext, bg: 'rgba(245,158,11,0.18)', fg: '#fbbf24' }
  return { label: ext, bg: 'rgba(168,85,247,0.18)', fg: '#c084fc' }
}

export function FilesView({ files, onUploadClick, onRefresh, onToast }: Props) {
  const [preview, setPreview] = useState<Asset | null>(null)
  const [textContent, setTextContent] = useState<string | null>(null)
  const [zipEntries, setZipEntries] = useState<{ name: string; size: number; isDir: boolean }[] | null>(null)
  const [zipTotal, setZipTotal] = useState(0)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewErr, setPreviewErr] = useState('')
  const [details, setDetails] = useState<Asset | null>(null)
  const [showAllMeta, setShowAllMeta] = useState(false)

  const previewKind = preview ? getViewerKind(preview) : null

  useEffect(() => {
    setTextContent(null)
    setZipEntries(null)
    setZipTotal(0)
    setPreviewErr('')
    if (!preview) return
    const kind = getViewerKind(preview)
    let cancelled = false

    if (kind === 'text' || kind === 'csv') {
      if (preview.sizeBytes > 4 * 1024 * 1024) {
        setPreviewErr('File is larger than 4 MB — download to view full contents.')
        return
      }
      setPreviewLoading(true)
      fetch(`/api/assets/${preview.id}/file`)
        .then((r) => {
          if (!r.ok) throw new Error('Failed to load file')
          return r.text()
        })
        .then((txt) => {
          if (cancelled) return
          if (kind === 'text' && (fileExt(preview.origName) === 'json' || preview.mime === 'application/json')) {
            try {
              setTextContent(JSON.stringify(JSON.parse(txt), null, 2))
            } catch {
              setTextContent(txt)
            }
          } else {
            setTextContent(txt)
          }
        })
        .catch((err) => {
          if (!cancelled) setPreviewErr(err instanceof Error ? err.message : 'Preview failed')
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false)
        })
    } else if (kind === 'zip') {
      setPreviewLoading(true)
      api
        .listZipEntries(preview.id)
        .then((res) => {
          if (cancelled) return
          setZipEntries(res.entries)
          setZipTotal(res.total)
        })
        .catch((err) => {
          if (!cancelled) setPreviewErr(err instanceof Error ? err.message : 'Could not read ZIP archive')
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false)
        })
    }
    return () => {
      cancelled = true
    }
  }, [preview])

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

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">All Files</h2>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Documents, audio, code, CSV, PDFs, and archives with built-in viewers.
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
            Drop PDFs, ZIPs, CSVs, text/code files, or audio recordings here to view and access them from any device.
          </p>
        </div>
      ) : (
        <div className="glass overflow-hidden divide-y" style={{ borderColor: 'var(--glass-border)' }}>
          {files.map((f) => {
            const badge = extBadge(f.origName)
            const viewable = getViewerKind(f) !== null
            return (
              <div
                key={f.id}
                onClick={() => {
                  if (viewable) setPreview(f)
                }}
                className={`px-4 sm:px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-white/[0.03] transition ${viewable ? 'cursor-pointer' : ''}`}
              >
                <div className="flex items-center gap-3.5 min-w-0">
                  <div
                    className="w-10 h-10 rounded-lg flex items-center justify-center text-[11px] font-semibold shrink-0"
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

                <div className="flex items-center gap-3 shrink-0" onClick={(e) => e.stopPropagation()}>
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
                  {viewable && (
                    <button onClick={() => setPreview(f)} title="Open Viewer" className="btn-plain p-1">
                      <Eye className="w-4 h-4" />
                    </button>
                  )}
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

      {/* Built-In Multi-Format File Viewer Modal */}
      {preview && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreview(null)
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--backdrop)', backdropFilter: 'blur(20px)' }}
        >
          <div className="glass-strong rounded-2xl p-5 w-full max-w-4xl max-h-[88vh] flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-semibold truncate">{preview.origName}</div>
                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  {formatBytes(preview.sizeBytes)} · {preview.mime || 'file'}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {textContent !== null && (
                  <button
                    onClick={() => {
                      navigator.clipboard?.writeText(textContent).then(() => onToast('Copied to clipboard')).catch(() => {})
                    }}
                    title="Copy text"
                    className="btn-plain p-1.5"
                  >
                    <Copy className="w-4 h-4" />
                  </button>
                )}
                <a href={`/api/assets/${preview.id}/file?download=1`} title="Download" className="btn-plain p-1.5 inline-flex">
                  <Download className="w-4 h-4" />
                </a>
                <button onClick={() => setPreview(null)} title="Close" className="btn-plain p-1.5">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {previewLoading ? (
              <div className="py-16 text-center text-xs" style={{ color: 'var(--text-secondary)' }}>
                Loading preview...
              </div>
            ) : previewErr ? (
              <div className="py-12 text-center text-xs text-rose-400">{previewErr}</div>
            ) : previewKind === 'audio' ? (
              <div className="py-8 px-4 flex flex-col items-center gap-4">
                <audio src={`/api/assets/${preview.id}/file`} controls autoPlay className="w-full max-w-xl" />
              </div>
            ) : previewKind === 'video' ? (
              <video src={`/api/assets/${preview.id}/file`} controls autoPlay playsInline className="w-full max-h-[72vh] rounded-lg bg-black" />
            ) : previewKind === 'image' ? (
              <div className="flex-1 min-h-0 flex items-center justify-center overflow-auto">
                <img src={`/api/assets/${preview.id}/file`} alt={preview.origName} className="max-w-full max-h-[72vh] object-contain rounded-lg" />
              </div>
            ) : previewKind === 'pdf' ? (
              <iframe src={`/api/assets/${preview.id}/file`} title={preview.origName} className="w-full h-[72vh] rounded-lg bg-white" />
            ) : previewKind === 'csv' && textContent !== null ? (() => {
              const delim = fileExt(preview.origName) === 'tsv' ? '\t' : ','
              const rows = parseDelimited(textContent, delim)
              const header = rows[0] || []
              const body = rows.slice(1)
              return (
                <div className="overflow-auto max-h-[72vh] rounded-lg border" style={{ borderColor: 'var(--line-color)' }}>
                  <table className="w-full text-left text-xs border-collapse">
                    {header.length > 0 && (
                      <thead className="sticky top-0" style={{ background: 'var(--canvas-bg)' }}>
                        <tr>
                          {header.map((col, ci) => (
                            <th key={ci} className="px-3 py-2 font-semibold border-b whitespace-nowrap" style={{ borderColor: 'var(--line-color)' }}>
                              {col}
                            </th>
                          ))}
                        </tr>
                      </thead>
                    )}
                    <tbody className="divide-y" style={{ borderColor: 'var(--line-color)' }}>
                      {body.map((r, ri) => (
                        <tr key={ri} className="hover:bg-white/[0.03]">
                          {r.map((cell, ci) => (
                            <td key={ci} className="px-3 py-1.5 whitespace-nowrap">
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            })() : previewKind === 'text' && textContent !== null ? (
              <pre
                className="overflow-auto max-h-[72vh] p-4 rounded-lg text-xs font-mono leading-relaxed whitespace-pre-wrap break-words"
                style={{ background: 'rgba(0, 0, 0, 0.25)', border: '1px solid var(--line-color)' }}
              >
                {textContent}
              </pre>
            ) : previewKind === 'zip' && zipEntries !== null ? (
              <div className="overflow-auto max-h-[72vh] rounded-lg border divide-y text-xs" style={{ borderColor: 'var(--line-color)' }}>
                <div className="px-3.5 py-2 font-medium flex items-center gap-2" style={{ color: 'var(--text-secondary)' }}>
                  <FileArchive className="w-3.5 h-3.5" />
                  <span>{zipTotal} item{zipTotal === 1 ? '' : 's'} in archive</span>
                </div>
                {zipEntries.map((entry, idx) => (
                  <div key={idx} className="px-3.5 py-2 flex items-center justify-between gap-3">
                    <span className="inline-flex items-center gap-2 min-w-0 truncate font-mono text-[11px]">
                      {entry.isDir ? <Folder className="w-3.5 h-3.5 shrink-0 opacity-70" /> : <FileText className="w-3.5 h-3.5 shrink-0 opacity-70" />}
                      <span className="truncate">{entry.name}</span>
                    </span>
                    {!entry.isDir && (
                      <span className="font-mono text-[11px] shrink-0" style={{ color: 'var(--text-secondary)' }}>
                        {formatBytes(entry.size)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* General File Details & Full Metadata Modal */}
      {details && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setDetails(null)
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'var(--backdrop)', backdropFilter: 'blur(20px)' }}
        >
          <div className="glass-strong rounded-2xl p-6 w-full max-w-md max-h-[85vh] overflow-y-auto space-y-4 text-xs">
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
                <span style={{ color: 'var(--text-secondary)' }}>Size</span>
                <span>{formatBytes(details.sizeBytes)}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>MIME Type</span>
                <span className="font-mono text-[11px]">{details.mime}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>SHA-256</span>
                <span className="font-mono text-[11px] truncate max-w-[180px]" title={details.sha256}>
                  {details.sha256.slice(0, 16)}…
                </span>
              </div>
            </div>

            {Object.keys(details.exif || {}).length > 0 && (
              <div className="pt-3 border-t space-y-2" style={{ borderColor: 'var(--line-color)' }}>
                <button
                  onClick={() => setShowAllMeta((v) => !v)}
                  className="btn-plain w-full flex items-center justify-between text-xs font-medium"
                >
                  <span>Full Metadata ({Object.keys(details.exif || {}).length})</span>
                  {showAllMeta ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>
                {showAllMeta && (
                  <div className="space-y-1.5 pt-1 max-h-56 overflow-y-auto">
                    {Object.entries(details.exif || {})
                      .sort(([a], [b]) => a.localeCompare(b))
                      .map(([k, v]) => (
                        <div key={k} className="flex justify-between gap-3 text-[11px]">
                          <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
                            {k}
                          </span>
                          <span className="font-mono truncate text-right">{String(v)}</span>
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
