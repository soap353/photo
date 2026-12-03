import { useEffect, useState } from 'react'

const DB_NAME = 'luma-media-cache'
const DB_VERSION = 2
const STORE_NAME = 'thumbs'
const SESSION_STORE_NAME = 'session_files'
const MAX_IDB_BYTES = 50 * 1024 * 1024 // 50 MB persistent IndexedDB cache cap
const MAX_RAM_URLS = 240 // Active in-memory ObjectURL cap before active GC revocation
export const MAX_REMOTE_FILE_BYTES = 15 * 1024 * 1024 // 15 MB per-file threshold for remote pre-caching
const MAX_SESSION_BYTES = 1024 * 1024 * 1024 // 1 GB safety cap for session-only remote cache

interface CacheRecord {
  key: string
  blob: Blob
  size: number
  lastUsed: number
}

// In-memory LRU map: key -> { url, refs }. Oldest unreferenced URLs are actively revoked via URL.revokeObjectURL.
const ramLRU = new Map<string, { url: string; refs: number }>()
const inflight = new Map<string, Promise<string>>()
let dbPromise: Promise<IDBDatabase | null> | null = null
let gcScheduled = false

function openDB(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise
  if (typeof indexedDB === 'undefined') {
    dbPromise = Promise.resolve(null)
    return dbPromise
  }
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' })
          store.createIndex('lastUsed', 'lastUsed', { unique: false })
        }
        if (!db.objectStoreNames.contains(SESSION_STORE_NAME)) {
          const sStore = db.createObjectStore(SESSION_STORE_NAME, { keyPath: 'key' })
          sStore.createIndex('lastUsed', 'lastUsed', { unique: false })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

function evictRamLRU() {
  if (ramLRU.size <= MAX_RAM_URLS) return
  for (const [k, entry] of ramLRU) {
    if (ramLRU.size <= MAX_RAM_URLS) break
    if (entry.refs <= 0) {
      URL.revokeObjectURL(entry.url)
      ramLRU.delete(k)
    }
  }
}

function putRam(key: string, blob: Blob): string {
  const existing = ramLRU.get(key)
  if (existing) {
    ramLRU.delete(key)
    ramLRU.set(key, existing)
    return existing.url
  }
  const url = URL.createObjectURL(blob)
  ramLRU.set(key, { url, refs: 0 })
  evictRamLRU()
  return url
}

function scheduleIDBGC() {
  if (gcScheduled) return
  gcScheduled = true
  window.setTimeout(async () => {
    gcScheduled = false
    const db = await openDB()
    if (!db) return
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const idx = store.index('lastUsed')
      const entries: { key: string; size: number }[] = []
      let total = 0
      await new Promise<void>((resolve) => {
        const curReq = idx.openCursor()
        curReq.onsuccess = () => {
          const cur = curReq.result
          if (!cur) {
            resolve()
            return
          }
          const val = cur.value as CacheRecord
          entries.push({ key: val.key, size: val.size || val.blob?.size || 0 })
          total += val.size || val.blob?.size || 0
          cur.continue()
        }
        curReq.onerror = () => resolve()
      })
      // Active LRU GC: delete oldest records until below 80% of cap
      const target = Math.floor(MAX_IDB_BYTES * 0.8)
      for (const e of entries) {
        if (total <= target) break
        store.delete(e.key)
        total -= e.size
      }
    } catch {
      // ignore quota/IDB errors
    }
  }, 4000)
}

async function idbGet(key: string): Promise<Blob | null> {
  const db = await openDB()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const req = tx.objectStore(STORE_NAME).get(key)
      req.onsuccess = () => {
        const rec = req.result as CacheRecord | undefined
        resolve(rec?.blob || null)
      }
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function idbPut(key: string, blob: Blob) {
  const db = await openDB()
  if (!db) return
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    tx.objectStore(STORE_NAME).put({
      key,
      blob,
      size: blob.size,
      lastUsed: Date.now(),
    } as CacheRecord)
    scheduleIDBGC()
  } catch {
    // ignore quota errors
  }
}

export function getCachedSync(url: string): string | null {
  const hit = ramLRU.get(url)
  if (!hit) return null
  ramLRU.delete(url)
  ramLRU.set(url, hit)
  return hit.url
}

export function warmThumbCache(url: string) {
  if (ramLRU.has(url) || inflight.has(url)) return
  const work = (async () => {
    const fromIDB = await idbGet(url)
    if (fromIDB) {
      return putRam(url, fromIDB)
    }
    const res = await fetch(url, { credentials: 'same-origin', cache: 'force-cache' })
    if (!res.ok) return url
    const blob = await res.blob()
    if (blob.size > 0 && blob.size < 2 * 1024 * 1024) {
      void idbPut(url, blob)
      return putRam(url, blob)
    }
    return url
  })()
    .catch(() => url)
    .finally(() => {
      inflight.delete(url)
    })
  inflight.set(url, work)
}

export async function getOrFetchCachedMedia(url: string): Promise<string> {
  const ram = getCachedSync(url)
  if (ram) return ram

  const pending = inflight.get(url)
  if (pending) return pending

  const work = (async () => {
    const fromIDB = await idbGet(url)
    if (fromIDB) {
      return putRam(url, fromIDB)
    }
    const res = await fetch(url, { credentials: 'same-origin' })
    if (!res.ok) return url
    const blob = await res.blob()
    if (blob.size > 0 && blob.size < 2 * 1024 * 1024) {
      void idbPut(url, blob)
      return putRam(url, blob)
    }
    return url
  })()
    .catch(() => url)
    .finally(() => {
      inflight.delete(url)
    })

  inflight.set(url, work)
  return work
}

export function useCachedMediaUrl(url: string | null, enabled = true): string | undefined {
  const [resolved, setResolved] = useState<{ forUrl: string; src: string } | null>(() => {
    if (!url) return null
    const hit = getCachedSync(url)
    return hit ? { forUrl: url, src: hit } : null
  })

  useEffect(() => {
    if (!url || !enabled) {
      if (!url) setResolved(null)
      return
    }
    let alive = true
    let acquired = false
    const syncHit = ramLRU.get(url)
    if (syncHit) {
      syncHit.refs++
      acquired = true
      setResolved({ forUrl: url, src: syncHit.url })
    } else {
      void getOrFetchCachedMedia(url).then((resUrl) => {
        if (!alive) return
        const entry = ramLRU.get(url)
        if (entry) {
          entry.refs++
          acquired = true
        }
        setResolved({ forUrl: url, src: resUrl })
      })
    }
    return () => {
      alive = false
      if (acquired) {
        const entry = ramLRU.get(url)
        if (entry) {
          entry.refs = Math.max(0, entry.refs - 1)
          evictRamLRU()
        }
      }
    }
  }, [url, enabled])

  if (!url) return undefined
  const syncHit = getCachedSync(url)
  if (syncHit) return syncHit
  return resolved?.forUrl === url ? resolved.src : undefined
}

// --- Session-only remote <15MB full-file cache (1 GB cap, wiped on leave & startup) ---

export function isRemoteConnection(): boolean {
  if (typeof window === 'undefined') return false
  const h = window.location.hostname
  return h !== 'localhost' && h !== '127.0.0.1' && h !== '[::1]'
}

const sessionRam = new Map<string, { url: string; size: number }>()
const sessionInflight = new Map<string, Promise<string>>()
let sessionTotalBytes = 0
let sessionGcScheduled = false

function evictSessionToCap() {
  while (sessionTotalBytes > MAX_SESSION_BYTES && sessionRam.size > 1) {
    const oldest = sessionRam.entries().next().value as [string, { url: string; size: number }] | undefined
    if (!oldest) break
    URL.revokeObjectURL(oldest[1].url)
    sessionTotalBytes = Math.max(0, sessionTotalBytes - oldest[1].size)
    sessionRam.delete(oldest[0])
    void openDB().then((db) => {
      if (!db) return
      try {
        db.transaction(SESSION_STORE_NAME, 'readwrite').objectStore(SESSION_STORE_NAME).delete(oldest[0])
      } catch {
        // ignore
      }
    })
  }
}

function scheduleSessionIDBGC() {
  if (sessionGcScheduled) return
  sessionGcScheduled = true
  window.setTimeout(async () => {
    sessionGcScheduled = false
    const db = await openDB()
    if (!db) return
    try {
      const tx = db.transaction(SESSION_STORE_NAME, 'readwrite')
      const store = tx.objectStore(SESSION_STORE_NAME)
      const idx = store.index('lastUsed')
      const entries: { key: string; size: number }[] = []
      let total = 0
      await new Promise<void>((resolve) => {
        const curReq = idx.openCursor()
        curReq.onsuccess = () => {
          const cur = curReq.result
          if (!cur) {
            resolve()
            return
          }
          const val = cur.value as CacheRecord
          const sz = val.size || val.blob?.size || 0
          entries.push({ key: val.key, size: sz })
          total += sz
          cur.continue()
        }
        curReq.onerror = () => resolve()
      })
      for (const e of entries) {
        if (total <= MAX_SESSION_BYTES) break
        store.delete(e.key)
        total -= e.size
      }
    } catch {
      // ignore
    }
  }, 5000)
}

export function clearSessionFileCache() {
  for (const entry of sessionRam.values()) {
    URL.revokeObjectURL(entry.url)
  }
  sessionRam.clear()
  sessionTotalBytes = 0
  void openDB().then((db) => {
    if (!db) return
    try {
      db.transaction(SESSION_STORE_NAME, 'readwrite').objectStore(SESSION_STORE_NAME).clear()
    } catch {
      // ignore
    }
  })
}

if (typeof window !== 'undefined') {
  // Startup sweep in case mobile OS killed the tab without firing pagehide
  clearSessionFileCache()
  window.addEventListener('pagehide', () => {
    clearSessionFileCache()
    clearVaultRamCache()
  })
  window.addEventListener('beforeunload', () => {
    clearSessionFileCache()
    clearVaultRamCache()
  })
}

// --- RAM-only vault cache for unlocked locked albums (NEVER written to IndexedDB or browser disk cache; erased on any auto-lock) ---

const vaultRam = new Map<string, string>()
const vaultInflight = new Map<string, Promise<string>>()
let vaultEpoch = 0

export function clearVaultRamCache() {
  vaultEpoch++
  for (const objUrl of vaultRam.values()) {
    URL.revokeObjectURL(objUrl)
  }
  vaultRam.clear()
  vaultInflight.clear()
}

export function getVaultRamSync(url: string): string | null {
  return vaultRam.get(url) || null
}

export function fetchVaultRam(url: string): Promise<string> {
  const hit = vaultRam.get(url)
  if (hit) return Promise.resolve(hit)
  const pending = vaultInflight.get(url)
  if (pending) return pending

  const myEpoch = vaultEpoch
  const work = fetch(url, { credentials: 'same-origin', cache: 'no-store' })
    .then((res) => (res.ok ? res.blob() : null))
    .then((blob) => {
      if (!blob || myEpoch !== vaultEpoch) return ''
      const objUrl = URL.createObjectURL(blob)
      vaultRam.set(url, objUrl)
      return objUrl
    })
    .catch(() => '')
    .finally(() => {
      vaultInflight.delete(url)
    })

  vaultInflight.set(url, work)
  return work
}

export function useVaultRamUrl(url: string | null, enabled = true): string | undefined {
  const [resolved, setResolved] = useState<{ forUrl: string; src: string } | null>(() => {
    if (!url || !enabled) return null
    const hit = vaultRam.get(url)
    return hit ? { forUrl: url, src: hit } : null
  })

  useEffect(() => {
    if (!url || !enabled) return
    const hit = vaultRam.get(url)
    if (hit) {
      setResolved({ forUrl: url, src: hit })
      return
    }
    let alive = true
    void fetchVaultRam(url).then((src) => {
      if (alive && src) setResolved({ forUrl: url, src })
    })
    return () => {
      alive = false
    }
  }, [url, enabled])

  if (!url || !enabled) return undefined
  const hit = vaultRam.get(url)
  if (hit) return hit
  return resolved?.forUrl === url ? resolved.src : undefined
}

export function getSessionFileSync(url: string): string | null {
  const hit = sessionRam.get(url)
  if (!hit) return null
  sessionRam.delete(url)
  sessionRam.set(url, hit)
  return hit.url
}

export async function getOrFetchSessionFile(url: string): Promise<string> {
  const hit = getSessionFileSync(url)
  if (hit) return hit

  const pending = sessionInflight.get(url)
  if (pending) return pending

  const work = (async () => {
    const db = await openDB()
    if (db) {
      const fromIDB = await new Promise<Blob | null>((resolve) => {
        try {
          const req = db.transaction(SESSION_STORE_NAME, 'readonly').objectStore(SESSION_STORE_NAME).get(url)
          req.onsuccess = () => resolve((req.result as CacheRecord | undefined)?.blob || null)
          req.onerror = () => resolve(null)
        } catch {
          resolve(null)
        }
      })
      if (fromIDB) {
        const objUrl = URL.createObjectURL(fromIDB)
        sessionRam.set(url, { url: objUrl, size: fromIDB.size })
        sessionTotalBytes += fromIDB.size
        evictSessionToCap()
        return objUrl
      }
    }

    const res = await fetch(url, { credentials: 'same-origin' })
    if (!res.ok) return url
    const blob = await res.blob()
    if (blob.size > 0 && blob.size < MAX_REMOTE_FILE_BYTES) {
      const objUrl = URL.createObjectURL(blob)
      sessionRam.set(url, { url: objUrl, size: blob.size })
      sessionTotalBytes += blob.size
      evictSessionToCap()
      if (db) {
        try {
          db.transaction(SESSION_STORE_NAME, 'readwrite').objectStore(SESSION_STORE_NAME).put({
            key: url,
            blob,
            size: blob.size,
            lastUsed: Date.now(),
          } as CacheRecord)
          scheduleSessionIDBGC()
        } catch {
          // ignore quota errors
        }
      }
      return objUrl
    }
    return url
  })()
    .catch(() => url)
    .finally(() => {
      sessionInflight.delete(url)
    })

  sessionInflight.set(url, work)
  return work
}

export function useSessionFileUrl(url: string | null, sizeBytes: number): string | undefined {
  const eligible = Boolean(url && isRemoteConnection() && sizeBytes > 0 && sizeBytes < MAX_REMOTE_FILE_BYTES)
  const [resolved, setResolved] = useState<{ forUrl: string; src: string } | null>(() => {
    if (!eligible || !url) return null
    const hit = getSessionFileSync(url)
    return hit ? { forUrl: url, src: hit } : null
  })

  useEffect(() => {
    if (!eligible || !url) return
    const hit = getSessionFileSync(url)
    if (hit) {
      setResolved({ forUrl: url, src: hit })
      return
    }
    let alive = true
    void getOrFetchSessionFile(url).then((src) => {
      if (alive) setResolved({ forUrl: url, src })
    })
    return () => {
      alive = false
    }
  }, [url, eligible])

  if (!url) return undefined
  if (!eligible) return url
  const sync = getSessionFileSync(url)
  if (sync) return sync
  return resolved?.forUrl === url ? resolved.src : url
}

// Background queue (2 concurrent, low-priority) to pre-cache all <15MB files on remote devices
const preloadQueue: string[] = []
const preloadQueuedSet = new Set<string>()
let preloadActive = 0
let preloadPaused = false

export function setRemotePreloadPaused(paused: boolean) {
  preloadPaused = paused
  if (!paused) pumpRemotePreload()
}

function pumpRemotePreload() {
  if (preloadPaused || !isRemoteConnection()) return
  while (preloadActive < 2 && preloadQueue.length > 0) {
    if (sessionTotalBytes >= MAX_SESSION_BYTES) {
      preloadQueue.length = 0
      preloadQueuedSet.clear()
      break
    }
    const url = preloadQueue.shift()!
    if (sessionRam.has(url)) continue
    preloadActive++
    void getOrFetchSessionFile(url).finally(() => {
      preloadActive--
      pumpRemotePreload()
    })
  }
}

export function enqueueRemoteSmallFiles(items: { id: string; sizeBytes: number }[]) {
  if (!isRemoteConnection()) return
  for (const item of items) {
    if (item.sizeBytes <= 0 || item.sizeBytes >= MAX_REMOTE_FILE_BYTES) continue
    const url = `/api/assets/${item.id}/file`
    if (sessionRam.has(url) || preloadQueuedSet.has(url)) continue
    preloadQueuedSet.add(url)
    preloadQueue.push(url)
  }
  pumpRemotePreload()
}
