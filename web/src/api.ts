export interface StatusResponse {
  setup: boolean
  authMode: string
  authenticated: boolean
  hasFFmpeg: boolean
  lanUrls: string[]
  stats: {
    total: number
    photos: number
    videos: number
    files: number
    bytes: number
  }
}

export interface Asset {
  id: string
  sha256: string
  kind: 'image' | 'video' | 'file'
  origName: string
  mime: string
  sizeBytes: number
  storagePath: string
  hasThumb: boolean
  liveVideoId?: string
  width: number
  height: number
  durationSec: number
  takenAt: string
  createdAt: string
  dateGroup: string // MM/DD/YYYY
  cameraModel: string
  exif: Record<string, unknown>
  isFavorite: boolean
  is360?: boolean
  externalFolderId?: string
  tags: string[]
}

export interface Album {
  id: string
  name: string
  description: string
  coverAssetId: string
  isLocked: boolean
  unlocked: boolean
  hideFromTimeline: boolean
  assetCount: number
  createdAt: string
}

export interface ExternalFolder {
  id: string
  path: string
  label: string
  lastScannedAt?: string
  assetCount: number
}

export interface ShareItem {
  token: string
  targetType: 'album' | 'asset'
  targetId: string
  hasPassword: boolean
  expiresAt?: string
  createdAt: string
}

export interface TrashItem {
  id: string
  kind: string
  origName: string
  sizeBytes: number
  deletedAt: string
  daysLeft: number
}

export interface AppSettings {
  storageDir: string
  mirrorDir: string
  mirrorOnline: boolean
  folderFormat: 'MM/DD/YYYY' | 'YYYY/MM'
  dedupeEnabled: boolean
  uploadConcurrency: number
  defaultZoom: number
  defaultSort: string
  serverPort: number
  activePort: number
  authMode: string
  cliNoAuth: boolean
  theme?: 'dark' | 'light' | ''
  rowHeight?: number
  sidebarCollapsed?: boolean
  eacLayout?: number
}

export interface DiskStats {
  photosBytes: number
  videosBytes: number
  filesBytes: number
  trashBytes: number
  thumbsBytes: number
  diskTotalBytes: number
  diskFreeBytes: number
  diskUsedBytes: number
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(init?.headers || {}),
    },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`)
  }
  return data as T
}

export const api = {
  status: () => req<StatusResponse>('/api/status'),
  setup: (mode: 'password' | 'none', password: string) =>
    req<{ ok: boolean }>('/api/setup', { method: 'POST', body: JSON.stringify({ mode, password }) }),
  login: (password: string) =>
    req<{ ok: boolean }>('/api/login', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: () => req<{ ok: boolean }>('/api/logout', { method: 'POST' }),

  listAssets: (params: { kind?: string; q?: string; favorite?: boolean; tag?: string; sort?: string; limit?: number; offset?: number } = {}) => {
    const sp = new URLSearchParams()
    if (params.kind) sp.set('kind', params.kind)
    if (params.q) sp.set('q', params.q)
    if (params.favorite) sp.set('favorite', '1')
    if (params.tag) sp.set('tag', params.tag)
    if (params.sort) sp.set('sort', params.sort)
    if (params.limit) sp.set('limit', String(params.limit))
    if (params.offset) sp.set('offset', String(params.offset))
    return req<{ assets: Asset[]; hasMore: boolean }>(`/api/assets?${sp.toString()}`)
  },
  patchAsset: (id: string, body: { isFavorite?: boolean; tags?: string[] }) =>
    req<Asset>(`/api/assets/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteAsset: (id: string) => req<{ ok: boolean }>(`/api/assets/${id}`, { method: 'DELETE' }),

  batchAssets: (body: {
    action: string
    assetIds: string[]
    albumId?: string
    tag?: string
    offsetMinutes?: number
    setDate?: string
    pattern?: string
  }) => req<{ affected: number }>('/api/assets/batch', { method: 'POST', body: JSON.stringify(body) }),

  downloadBatchZip: async (assetIds: string[]) => {
    const res = await fetch('/api/assets/batch/zip', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assetIds }),
    })
    if (!res.ok) throw new Error('ZIP download failed')
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `luma-selection.zip`
    a.click()
    URL.revokeObjectURL(url)
  },

  uploadFiles: (
    files: File[],
    albumId: string | undefined,
    onProgress: (pct: number) => void,
    batchMeta?: { batchTs: number; batchSeq: number }
  ): Promise<{ uploaded: { id: string; duplicate: boolean; kind: string; origName: string }[] }> => {
    return new Promise((resolve, reject) => {
      const fd = new FormData()
      for (const f of files) {
        if (f.lastModified) fd.append('lastModified', String(f.lastModified))
        fd.append('files', f)
      }
      const xhr = new XMLHttpRequest()
      const qp = new URLSearchParams()
      if (albumId) qp.set('album_id', albumId)
      if (batchMeta) {
        qp.set('batch_ts', String(batchMeta.batchTs))
        qp.set('batch_seq', String(batchMeta.batchSeq))
      }
      const qs = qp.toString()
      const url = qs ? `/api/assets/upload?${qs}` : '/api/assets/upload'
      xhr.open('POST', url)
      xhr.withCredentials = true
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100))
      }
      xhr.onload = () => {
        try {
          const data = JSON.parse(xhr.responseText)
          if (xhr.status >= 200 && xhr.status < 300) resolve(data)
          else reject(new Error(data.error || `Upload failed (${xhr.status})`))
        } catch {
          reject(new Error(`Upload failed (${xhr.status})`))
        }
      }
      xhr.onerror = () => reject(new Error('Network error during upload'))
      xhr.send(fd)
    })
  },

  memories: () => req<{ date: string; count: number; assets: Asset[] }>('/api/memories'),
  cleanup: () =>
    req<{
      largest: Asset[]
      nearDuplicates: Asset[]
      duplicateGroups: { reason: string; assets: Asset[] }[]
    }>('/api/cleanup'),

  listTrash: () => req<{ items: TrashItem[] }>('/api/trash'),
  restoreTrash: (id: string) => req<{ ok: boolean }>(`/api/trash/${id}/restore`, { method: 'POST' }),
  deleteTrashPermanent: (id: string) => req<{ ok: boolean }>(`/api/trash/${id}`, { method: 'DELETE' }),
  emptyTrash: () => req<{ deleted: number }>('/api/trash/empty', { method: 'POST' }),

  getSettings: () => req<AppSettings>('/api/settings'),
  patchSettings: (body: Partial<AppSettings>) =>
    req<AppSettings>('/api/settings', { method: 'PATCH', body: JSON.stringify(body) }),
  changeAuth: (mode: 'password' | 'none', newPassword: string) =>
    req<{ ok: boolean }>('/api/settings/auth', { method: 'POST', body: JSON.stringify({ mode, newPassword }) }),
  syncMirror: () =>
    req<{ mirrorDir: string; online: boolean; synced: number; alreadyPresent: number; failed: number }>(
      '/api/settings/mirror/sync',
      { method: 'POST' }
    ),
  regenerateThumbs: () => req<{ queued: number }>('/api/settings/thumbs/regenerate', { method: 'POST' }),
  clearThumbs: () => req<{ removed: number }>('/api/settings/thumbs/clear', { method: 'POST' }),
  diskStats: () => req<DiskStats>('/api/settings/disk'),
  pickFolder: (title?: string) =>
    req<{ path: string; cancelled: boolean }>('/api/system/pick-folder', {
      method: 'POST',
      body: JSON.stringify({ title: title || 'Select Folder' }),
    }),
  checkUpdate: () =>
    req<{
      currentCommit: string
      latestCommit: string
      latestMessage: string
      commitUrl: string
      updateAvailable: boolean
      binaryName: string
      downloadUrl: string
      platform: string
    }>('/api/system/update/check'),
  applyUpdate: () =>
    req<{ ok: boolean; bytes: number; restartRequired: boolean; message: string }>('/api/system/update/apply', {
      method: 'POST',
    }),
  restartServer: () => req<{ ok: boolean; targetPort: number }>('/api/system/restart', { method: 'POST' }),
  shutdownServer: () => req<{ ok: boolean }>('/api/system/shutdown', { method: 'POST' }),

  listAlbums: () => req<{ albums: Album[] }>('/api/albums'),
  createAlbum: (body: { name: string; description?: string; password?: string; hideFromTimeline?: boolean }) =>
    req<{ id: string }>('/api/albums', { method: 'POST', body: JSON.stringify(body) }),
  updateAlbum: (id: string, body: { name?: string; description?: string; password?: string; hideFromTimeline?: boolean }) =>
    req<{ ok: boolean }>(`/api/albums/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteAlbum: (id: string, deleteAssets = false) =>
    req<{ ok: boolean }>(`/api/albums/${id}${deleteAssets ? '?delete_assets=1' : ''}`, { method: 'DELETE' }),
  unlockAlbum: (id: string, password: string) =>
    req<{ unlocked: boolean }>(`/api/albums/${id}/unlock`, { method: 'POST', body: JSON.stringify({ password }) }),
  lockAlbum: (id: string) => req<{ locked: boolean }>(`/api/albums/${id}/lock`, { method: 'POST' }),
  getAlbumAssets: (
    id: string,
    params?: { kind?: string; favorite?: boolean; q?: string; tag?: string; sort?: string }
  ) => {
    const sp = new URLSearchParams()
    if (params?.kind && params.kind !== 'all' && params.kind !== 'favorites') sp.set('kind', params.kind)
    if (params?.favorite) sp.set('favorite', '1')
    if (params?.q) sp.set('q', params.q)
    if (params?.tag) sp.set('tag', params.tag)
    if (params?.sort) sp.set('sort', params.sort)
    const qs = sp.toString()
    return req<{ album: Album; assets: Asset[] }>(`/api/albums/${id}/assets${qs ? `?${qs}` : ''}`)
  },
  addAlbumAssets: (id: string, assetIds: string[]) =>
    req<{ ok: boolean }>(`/api/albums/${id}/assets`, { method: 'POST', body: JSON.stringify({ assetIds }) }),
  removeAlbumAsset: (id: string, assetId: string) =>
    req<{ ok: boolean }>(`/api/albums/${id}/assets/${assetId}`, { method: 'DELETE' }),
  reorderAssets: (body: { assetId: string; beforeId?: string; afterId?: string; dir: 'asc' | 'desc' }) =>
    req<{ ok: boolean }>('/api/assets/reorder', { method: 'POST', body: JSON.stringify(body) }),
  reorderAlbumAssets: (albumId: string, body: { assetId: string; beforeId?: string; afterId?: string; dir: 'asc' | 'desc' }) =>
    req<{ ok: boolean }>(`/api/albums/${albumId}/reorder`, { method: 'POST', body: JSON.stringify(body) }),
  listZipEntries: (id: string) =>
    req<{ entries: { name: string; size: number; compressedSize: number; isDir: boolean; modified: string }[]; total: number }>(
      `/api/assets/${id}/zip-list`
    ),

  listTags: () => req<{ tags: { name: string; count: number }[] }>('/api/tags'),

  listShares: () => req<{ shares: ShareItem[] }>('/api/shares'),
  createShare: (body: { targetType: 'album' | 'asset'; targetId: string; password?: string; expiresInHours?: number }) =>
    req<{ token: string; url: string }>('/api/shares', { method: 'POST', body: JSON.stringify(body) }),
  deleteShare: (token: string) => req<{ ok: boolean }>(`/api/shares/${token}`, { method: 'DELETE' }),

  getPublicShare: (token: string) =>
    req<{ locked: boolean; title?: string; targetType: string; assets?: Asset[] }>(`/api/public/share/${token}`),
  unlockPublicShare: (token: string, password: string) =>
    req<{ ok: boolean }>(`/api/public/share/${token}/unlock`, { method: 'POST', body: JSON.stringify({ password }) }),

  listExternal: () => req<{ folders: ExternalFolder[] }>('/api/external-folders'),
  addExternal: (path: string, label: string) =>
    req<{ id: string; added: number }>('/api/external-folders', { method: 'POST', body: JSON.stringify({ path, label }) }),
  scanExternal: (id: string) => req<{ added: number }>(`/api/external-folders/${id}/scan`, { method: 'POST' }),
  deleteExternal: (id: string) => req<{ ok: boolean }>(`/api/external-folders/${id}`, { method: 'DELETE' }),
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

export function formatDuration(sec: number): string {
  if (!sec || sec <= 0) return '0:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

// Fires as soon as a video has a decoded frame ready (handling cached, paused, and tab-switched videos safely).
export function onFirstVideoFrame(video: HTMLVideoElement, onReady: () => void): () => void {
  let done = false
  let rafId = 0
  let rvfcId = 0
  const ext = video as HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: () => void) => number
    cancelVideoFrameCallback?: (id: number) => void
  }
  const cleanup = () => {
    cancelAnimationFrame(rafId)
    if (rvfcId) ext.cancelVideoFrameCallback?.(rvfcId)
    video.removeEventListener('loadeddata', fire)
    video.removeEventListener('canplay', fire)
    video.removeEventListener('playing', fire)
    video.removeEventListener('timeupdate', fire)
    document.removeEventListener('visibilitychange', onVis)
  }
  const fire = () => {
    if (done) return
    done = true
    cleanup()
    rafId = requestAnimationFrame(() => onReady())
  }
  const onVis = () => {
    if (!document.hidden && video.readyState >= 2) fire()
  }
  if (video.readyState >= 2) {
    fire()
    return () => {
      done = true
      cleanup()
    }
  }
  if (typeof ext.requestVideoFrameCallback === 'function') {
    rvfcId = ext.requestVideoFrameCallback(fire)
  }
  video.addEventListener('loadeddata', fire, { once: true })
  video.addEventListener('canplay', fire, { once: true })
  video.addEventListener('playing', fire, { once: true })
  video.addEventListener('timeupdate', fire, { once: true })
  document.addEventListener('visibilitychange', onVis)
  return () => {
    done = true
    cleanup()
  }
}
