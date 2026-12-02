import { useEffect, useState } from 'react'
import { Download, Lock } from 'lucide-react'
import { api, Asset, formatBytes } from '../api'

export function PublicShareView({ token }: { token: string }) {
  const [locked, setLocked] = useState(false)
  const [password, setPassword] = useState('')
  const [title, setTitle] = useState('')
  const [assets, setAssets] = useState<Asset[]>([])
  const [error, setError] = useState('')

  async function load() {
    setError('')
    try {
      const res = await api.getPublicShare(token)
      setLocked(res.locked)
      setTitle(res.title || 'Shared via Luma')
      setAssets(res.assets || [])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Share link not found')
    }
  }

  useEffect(() => {
    load()
  }, [token])

  async function unlock(e: React.FormEvent) {
    e.preventDefault()
    try {
      await api.unlockPublicShare(token, password)
      load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Incorrect password')
    }
  }

  if (locked) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6">
        <form onSubmit={unlock} className="glass-strong rounded-3xl p-7 w-full max-w-xs space-y-4">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Lock className="w-4 h-4" />
            <span>Protected Share Link</span>
          </div>
          <input
            type="password"
            required
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter password"
            className="glass-input w-full px-3.5 py-2.5 rounded-xl text-xs outline-none"
          />
          {error && <div className="text-xs text-rose-400">{error}</div>}
          <button
            type="submit"
            className="w-full py-2.5 rounded-xl text-xs font-medium cursor-pointer"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            View Share
          </button>
        </form>
      </div>
    )
  }

  return (
    <div className="max-w-5xl mx-auto p-5 sm:p-8 space-y-6">
      <div className="glass rounded-2xl px-5 py-3.5 flex items-center justify-between">
        <div>
          <div className="text-sm font-semibold">{title}</div>
          <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Shared from Luma · {assets.length} item{assets.length === 1 ? '' : 's'}
          </div>
        </div>
      </div>

      {error && <div className="glass rounded-2xl p-6 text-sm text-rose-400">{error}</div>}

      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
        {assets.map((a) => (
          <div key={a.id} className="glass rounded-2xl overflow-hidden flex flex-col">
            {a.kind === 'image' && (
              <img src={`/api/public/share/${token}/asset/${a.id}/file`} alt={a.origName} className="w-full aspect-[4/3] object-cover" />
            )}
            {a.kind === 'video' && (
              <video src={`/api/public/share/${token}/asset/${a.id}/file`} controls className="w-full aspect-[4/3] bg-black" />
            )}
            <div className="p-3.5 flex items-center justify-between gap-2 text-xs">
              <div className="min-w-0">
                <div className="font-medium truncate">{a.origName}</div>
                <div style={{ color: 'var(--text-secondary)' }}>{formatBytes(a.sizeBytes)}</div>
              </div>
              <a
                href={`/api/public/share/${token}/asset/${a.id}/file?download=1`}
                className="w-8 h-8 rounded-xl flex items-center justify-center hover:bg-white/10 shrink-0"
              >
                <Download className="w-4 h-4" />
              </a>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
