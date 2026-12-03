import { useState } from 'react'
import { Lock, ShieldOff, Sparkles } from 'lucide-react'
import { api } from '../api'

interface Props {
  isSetup: boolean
  onSuccess: () => void
}

export function AuthGate({ isSetup, onSuccess }: Props) {
  const [mode, setMode] = useState<'password' | 'none'>('password')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    if (!isSetup && mode === 'password') {
      if (password.length < 4) {
        setError('Passcode must be at least 4 characters.')
        return
      }
      if (password !== confirm) {
        setError('Passcodes do not match.')
        return
      }
    }
    setBusy(true)
    try {
      if (isSetup) {
        await api.login(password)
      } else {
        await api.setup(mode, password)
      }
      onSuccess()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center p-6">
      <div className="glass-strong rounded-3xl p-7 sm:p-8 w-full max-w-md space-y-6">
        <div className="flex items-center gap-3">
          <img src="/icon.svg" alt="Luma" className="w-10 h-10 rounded-2xl shrink-0" />
          <div>
            <h1 className="text-lg font-semibold tracking-tight">Luma</h1>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              {isSetup ? 'Enter your passcode to open your local cloud.' : 'First-time setup for your personal local cloud.'}
            </p>
          </div>
        </div>

        <form onSubmit={submit} className="space-y-4">
          {!isSetup && (
            <div className="flex items-center gap-6 text-xs">
              <button
                type="button"
                onClick={() => setMode('password')}
                className={`btn-plain py-1 inline-flex items-center gap-1.5 ${mode === 'password' ? 'btn-tab-active' : ''}`}
              >
                <Lock className="w-3.5 h-3.5" />
                <span>Passcode Login</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('none')}
                className={`btn-plain py-1 inline-flex items-center gap-1.5 ${mode === 'none' ? 'btn-tab-active' : ''}`}
              >
                <ShieldOff className="w-3.5 h-3.5" />
                <span>Trusted LAN</span>
              </button>
            </div>
          )}

          {(isSetup || mode === 'password') && (
            <div className="space-y-3">
              <input
                type="password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={isSetup ? 'Passcode' : 'Choose a passcode (4+ chars)'}
                className="glass-input w-full px-4 py-3 rounded-2xl text-base sm:text-sm outline-none"
              />
              {!isSetup && (
                <input
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder="Confirm passcode"
                  className="glass-input w-full px-4 py-3 rounded-2xl text-base sm:text-sm outline-none"
                />
              )}
            </div>
          )}

          {!isSetup && mode === 'none' && (
            <div className="glass rounded-2xl p-3.5 flex items-start gap-2.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
              <Sparkles className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--accent)' }} />
              <span>
                Anyone on your local Wi-Fi can open Luma without a login. You can still protect private albums individually with passwords.
              </span>
            </div>
          )}

          {error && <div className="text-xs text-rose-400 px-1">{error}</div>}

          <div className="flex justify-end pt-1">
            <button type="submit" disabled={busy} className="btn-plain btn-accent py-1.5 text-sm">
              {busy ? 'Please wait...' : isSetup ? 'Unlock Luma' : 'Start Luma'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
