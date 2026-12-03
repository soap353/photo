import { useEffect, useState } from 'react'

const DB_NAME = 'luma-media-cache'
const STORE_NAME = 'thumbs'
const MAX_IDB_BYTES = 50 * 1024 * 1024 // 50 MB persistent IndexedDB cache cap
const MAX_RAM_URLS = 140 // Active in-memory ObjectURL cap before active GC revocation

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
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' })
          store.createIndex('lastUsed', 'lastUsed', { unique: false })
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
