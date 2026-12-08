// Strictly bounded 4-item LRU in-memory cache for viewed Lightbox items
// plus a 2-slot proactive video prebuffer pool so videos don't start at 0% buffer.

const MAX_LIGHTBOX_MEMORY = 4

interface MemEntry {
  id: string
  kind: 'image' | 'video'
  url: string
  blobUrl?: string
  img?: HTMLImageElement
  video?: HTMLVideoElement
  isVault: boolean
}

const memLru = new Map<string, MemEntry>()
const prebufferPool = new Map<string, HTMLVideoElement>()

function releaseEntry(entry: MemEntry) {
  if (entry.img) {
    entry.img.src = ''
  }
  if (entry.video) {
    entry.video.pause()
    entry.video.removeAttribute('src')
    entry.video.load()
  }
  if (entry.blobUrl) {
    URL.revokeObjectURL(entry.blobUrl)
  }
}

/**
 * Keeps the 4 most recently viewed Lightbox items warm in memory.
 * Viewing a 5th item evicts and releases the oldest entry.
 */
export function rememberLightboxItem(id: string, kind: 'image' | 'video', url: string, isVault: boolean): void {
  if (!id || !url) return
  const existing = memLru.get(id)
  if (existing) {
    // Refresh LRU recency
    memLru.delete(id)
    memLru.set(id, existing)
    return
  }

  const entry: MemEntry = { id, kind, url, isVault }
  if (kind === 'image') {
    const im = new Image()
    im.decoding = 'async'
    im.src = url
    im.decode?.().catch(() => {})
    entry.img = im
  }
  // For videos, track recency in the 4-item LRU without spawning a duplicate <video> hardware decoder

  memLru.set(id, entry)
  while (memLru.size > MAX_LIGHTBOX_MEMORY) {
    const oldestKey = memLru.keys().next().value
    if (!oldestKey) break
    const oldest = memLru.get(oldestKey)
    memLru.delete(oldestKey)
    if (oldest) releaseEntry(oldest)
  }
}

export function getLightboxMemoryCount(): number {
  return memLru.size
}

export function clearLightboxMemory(): void {
  for (const entry of memLru.values()) {
    releaseEntry(entry)
  }
  memLru.clear()
  clearVideoPrebuffers()
}

/**
 * Proactively pre-buffers the next upcoming video URL (at most 1 at a time, metadata-only)
 * so the moov atom / headers are cached without competing with the active video decoder.
 */
export function syncVideoPrebuffers(urls: string[]): void {
  const wanted = new Set(urls.slice(0, 1))
  for (const [u, v] of prebufferPool) {
    if (!wanted.has(u)) {
      v.pause()
      v.removeAttribute('src')
      v.load()
      prebufferPool.delete(u)
    }
  }
  for (const u of wanted) {
    if (prebufferPool.has(u)) continue
    const v = document.createElement('video')
    v.muted = true
    v.playsInline = true
    v.preload = 'metadata'
    v.src = u
    prebufferPool.set(u, v)
  }
}

export function clearVideoPrebuffers(): void {
  for (const v of prebufferPool.values()) {
    v.pause()
    v.removeAttribute('src')
    v.load()
  }
  prebufferPool.clear()
}
