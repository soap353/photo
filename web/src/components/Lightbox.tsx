import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import Hls from 'hls.js'
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  FolderPlus,
  Globe,
  Heart,
  Info,
  Pause,
  Play,
  Shuffle,
  Tag,
  Trash2,
  X,
} from 'lucide-react'
import { Album, api, Asset, formatBytes, formatDuration, onFirstVideoFrame } from '../api'
import {
  fetchVaultRam,
  getCachedSync,
  getOrFetchCachedMedia,
  getOrFetchSessionFile,
  getVaultRamSync,
  isRemoteConnection,
  MAX_REMOTE_FILE_BYTES,
  useCachedMediaUrl,
  useSessionFileUrl,
  useVaultRamUrl,
} from '../utils/mediaCache'
import { PhotosphereViewer } from './PhotosphereViewer'
import { clearVideoPrebuffers, rememberLightboxItem, syncVideoPrebuffers } from '../utils/lightboxCache'

type SlideshowTransition = 'slide' | 'fade' | 'zoom' | 'none'

export interface OriginRect {
  left: number
  top: number
  width: number
  height: number
}

interface Props {
  assets: Asset[]
  index: number
  albums: Album[]
  originRect?: OriginRect | null
  isVault?: boolean
  onClose: () => void
  onIndexChange: (i: number) => void
  onAssetUpdated: (a: Asset) => void
  onAssetDeleted: (id: string) => void
  onToast: (msg: string) => void
}

export function Lightbox({
  assets,
  index,
  albums,
  originRect,
  isVault = false,
  onClose,
  onIndexChange,
  onAssetUpdated,
  onAssetDeleted,
  onToast,
}: Props) {
  const asset = assets[index]
  const [showInfo, setShowInfo] = useState(false)
  const [uiHidden, setUiHidden] = useState(false)
  const [showAllMeta, setShowAllMeta] = useState(false)
  const [playLive, setPlayLive] = useState(false)
  const [mode360, setMode360] = useState(() => Boolean(assets[index]?.is360))
  const [slideshow, setSlideshow] = useState(false)
  const [slideshowPaused, setSlideshowPaused] = useState(false)
  const [slideshowSec, setSlideshowSec] = useState<3 | 5 | 10>(5)
  const [slideshowShuffle, setSlideshowShuffle] = useState(false)
  const [slideshowTransition, setSlideshowTransition] = useState<SlideshowTransition>(() => {
    const saved = localStorage.getItem('luma-slideshow-transition')
    return saved === 'fade' || saved === 'zoom' || saved === 'none' ? saved : 'slide'
  })
  const [ssAnimKey, setSsAnimKey] = useState(0)
  const visitedSlidesRef = useRef<Set<number>>(new Set())
  const slideshowQueueRef = useRef<number[]>([])
  const [videoFallback, setVideoFallback] = useState(false)
  const [hlsDisabled, setHlsDisabled] = useState(false)
  const [forceHLS, setForceHLS] = useState(false)
  const resumeTimeRef = useRef<number>(0)
  const directStallTimerRef = useRef<number | null>(null)
  const [videoReady, setVideoReady] = useState(false)
  const [videoPlaying, setVideoPlaying] = useState(false)
  const [videoControlsHidden, setVideoControlsHidden] = useState(false)
  const videoIdleTimerRef = useRef<number | null>(null)
  const lastVideoMoveRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  const videoZoomCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const vidZoomAnimRef = useRef<{
    curZ: number
    curX: number
    curY: number
    startZ: number
    startX: number
    startY: number
    targetZ: number
    targetX: number
    targetY: number
    startT: number
    durMs: number
    raf: number | null
  }>({
    curZ: 1,
    curX: 0,
    curY: 0,
    startZ: 1,
    startX: 0,
    startY: 0,
    targetZ: 1,
    targetX: 0,
    targetY: 0,
    startT: 0,
    durMs: 0,
    raf: null,
  })
  const [imgFallback, setImgFallback] = useState(false)
  const [loadedAssetId, setLoadedAssetId] = useState<string | null>(null)
  const imgLoaded = Boolean(asset && loadedAssetId === asset.id)
  const [tagInput, setTagInput] = useState('')
  const [showAlbums, setShowAlbums] = useState(false)
  const [touchStartX, setTouchStartX] = useState<number | null>(null)

  // Image scroll-to-zoom & drag-pan / physical carousel swipe state
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const zoomRef = useRef(1)
  const panRef = useRef({ x: 0, y: 0 })
  const activeThumbRef = useRef<HTMLImageElement | null>(null)
  const activeImgRef = useRef<HTMLImageElement | null>(null)
  const activeVideoBoxRef = useRef<HTMLDivElement | null>(null)
  const wheelRawZoomRef = useRef(1)
  const wheelSnapTimer = useRef<number | null>(null)
  const wheelSyncTimer = useRef<number | null>(null)
  const springingRef = useRef(false)
  const springClearTimer = useRef<number | null>(null)
  const [swipeDx, setSwipeDx] = useState(0)
  const [dismissDy, setDismissDy] = useState(0)
  const [isDismissing, setIsDismissing] = useState(false)
  const swipeDxRef = useRef(0)
  const dismissDyRef = useRef(0)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const backdropRef = useRef<HTMLDivElement | null>(null)
  const [dismissAnim, setDismissAnim] = useState<{ dy: number; scale: number; closing: boolean; ms: number } | null>(null)
  const [animTarget, setAnimTarget] = useState<{ dx: number; nextIndex: number | null; ms: number } | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const dragOrigin = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  const swipeOrigin = useRef<{ x: number; y: number; axis: 'x' | 'y' | null; active: boolean } | null>(null)
  const touchOrigin = useRef<{ x: number; y: number; axis: 'x' | 'y' | null } | null>(null)
  const velSamples = useRef<{ x: number; y: number; t: number }[]>([])
  const panCoastRaf = useRef<number | null>(null)
  const dismissTimer = useRef<number | null>(null)
  const pinchOrigin = useRef<{
    dist: number
    zoom: number
    midX: number
    midY: number
    panX: number
    panY: number
    cx: number
    cy: number
  } | null>(null)
  const touchPanOrigin = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  const lastTapRef = useRef(0)
  const didDrag = useRef(false)
  const [flyStyle, setFlyStyle] = useState<{ transform: string; opacity: number } | null>(() => {
    if (!originRect) return null
    const dx = originRect.left + originRect.width / 2 - window.innerWidth / 2
    const dy = originRect.top + originRect.height / 2 - window.innerHeight / 2
    const scale = Math.max(0.15, Math.min(0.85, originRect.width / Math.max(1, window.innerWidth * 0.85)))
    return { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`, opacity: 0.45 }
  })
  const [flyingIn, setFlyingIn] = useState(Boolean(originRect))

  useEffect(() => {
    if (!originRect) return
    let r2 = 0
    const r1 = requestAnimationFrame(() => {
      r2 = requestAnimationFrame(() => {
        setFlyStyle({ transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 })
      })
    })
    const t = window.setTimeout(() => {
      setFlyStyle(null)
      setFlyingIn(false)
    }, 230)
    return () => {
      cancelAnimationFrame(r1)
      cancelAnimationFrame(r2)
      window.clearTimeout(t)
    }
  }, [])

  // Preload thumbnails immediately (±6) and decode ±2 bitmaps so ultra-fast swiping never shows a blank placeholder
  useEffect(() => {
    const thumbOffsets = [1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6]
    const decodedThumbs: HTMLImageElement[] = []
    for (const off of thumbOffsets) {
      const a = assets[index + off]
      if (a && (a.kind === 'image' || a.hasThumb)) {
        const tUrl = `/api/assets/${a.id}/thumb?size=md&v=${a.hasThumb ? 1 : 0}`
        if (isVault) {
          void fetchVaultRam(tUrl)
        } else {
          void getOrFetchCachedMedia(tUrl).then((blobUrl) => {
            if (Math.abs(off) <= 2 && blobUrl) {
              const im = new Image()
              im.src = blobUrl
              im.decode?.().catch(() => {})
              decodedThumbs.push(im)
            }
          })
        }
      }
    }
    if (asset?.kind === 'image' && !imgLoaded && !imgFallback) return
    const imgs: HTMLImageElement[] = []
    const timer = window.setTimeout(() => {
      const fullOffsets = [1, -1, 2, -2]
      for (const off of fullOffsets) {
        const a = assets[index + off]
        if (a && a.kind === 'image') {
          const fUrl = `/api/assets/${a.id}/file`
          if (isVault) {
            void fetchVaultRam(fUrl)
          } else if (isRemoteConnection() && a.sizeBytes > 0 && a.sizeBytes < MAX_REMOTE_FILE_BYTES) {
            void getOrFetchSessionFile(fUrl)
          } else {
            const im = new Image()
            im.decoding = 'async'
            im.src = fUrl
            imgs.push(im)
          }
        }
      }
    }, 90)
    return () => {
      window.clearTimeout(timer)
      for (const im of imgs) {
        if (!im.complete) im.src = ''
      }
      imgs.length = 0
      decodedThumbs.length = 0
    }
  }, [index, assets, imgLoaded, imgFallback, asset?.kind, isVault])
  const animTimer = useRef<number | null>(null)
  const wheelSwipeLock = useRef(0)

  const SLIDE_GAP = 24

  function getSlideStep() {
    return (stageRef.current?.clientWidth || window.innerWidth) + SLIDE_GAP
  }

  function recordSample(x: number, y: number) {
    const now = performance.now()
    const list = velSamples.current
    list.push({ x, y, t: now })
    const cutoff = now - 90
    while (list.length > 2 && list[0].t < cutoff) {
      list.shift()
    }
  }

  function getVelocity(): { vx: number; vy: number } {
    const list = velSamples.current
    if (list.length < 2) return { vx: 0, vy: 0 }
    const last = list[list.length - 1]
    const first = list[0]
    const dt = last.t - first.t
    if (dt < 8) return { vx: 0, vy: 0 }
    return {
      vx: (last.x - first.x) / dt,
      vy: (last.y - first.y) / dt,
    }
  }

  function applySwipeDrag(dx: number) {
    swipeDxRef.current = dx
    dismissDyRef.current = 0
    const tr = trackRef.current
    if (tr) {
      tr.style.transition = 'none'
      tr.style.transform = `translate3d(${dx}px, 0, 0)`
    }
  }

  function applyDismissDrag(dy: number) {
    dismissDyRef.current = dy
    swipeDxRef.current = 0
    const h = window.innerHeight || 800
    const progress = Math.min(1, Math.abs(dy) / (h * 0.45))
    const scale = Math.max(0.42, 1 - progress * 0.52)
    const bgOp = Math.max(0, 1 - progress * 1.15)
    const tr = trackRef.current
    if (tr) {
      tr.style.transition = 'none'
      tr.style.transform = `translate3d(0, ${dy}px, 0) scale(${scale})`
    }
    const bg = backdropRef.current
    if (bg) {
      bg.style.transition = 'none'
      bg.style.opacity = String(bgOp)
    }
  }

  const MAX_ZOOM = 12 // 1200%

  function elasticZoom(raw: number): number {
    if (raw < 1) {
      // Progressive rubber-band resistance below 1.0x (0%): harder to pull the farther below 1.0x
      const pull = 1 - raw
      const damped = (0.48 * pull) / (pull + 0.52)
      return Math.max(0.52, 1 - damped)
    }
    if (raw > MAX_ZOOM) {
      // Progressive rubber-band resistance above 12.0x (1200%): harder to pull the farther above 1200%
      const pull = raw - MAX_ZOOM
      const maxOver = 4.5
      const damped = (maxOver * pull) / (pull + maxOver)
      return Math.min(MAX_ZOOM + maxOver, MAX_ZOOM + damped)
    }
    return raw
  }

  function stopVideoZoomLoop() {
    const a = vidZoomAnimRef.current
    if (a.raf !== null) {
      cancelAnimationFrame(a.raf)
      a.raf = null
    }
    a.curZ = 1
    a.curX = 0
    a.curY = 0
    a.targetZ = 1
    a.targetX = 0
    a.targetY = 0
    const canvas = videoZoomCanvasRef.current
    if (canvas) canvas.style.display = 'none'
  }

  function startVideoZoomLoop() {
    const a = vidZoomAnimRef.current
    if (a.raf !== null) return
    const tick = (now: number) => {
      const canvas = videoZoomCanvasRef.current
      const video = activeVideoRef.current
      if (!canvas || !video) {
        a.raf = null
        return
      }
      if (a.durMs > 0) {
        const rawT = Math.min(1, Math.max(0, (now - a.startT) / a.durMs))
        // Smooth critically damped ease-out (zero overshoot)
        const ease = 1 - Math.pow(1 - rawT, 3)
        a.curZ = a.startZ + (a.targetZ - a.startZ) * ease
        a.curX = a.startX + (a.targetX - a.startX) * ease
        a.curY = a.startY + (a.targetY - a.startY) * ease
        if (rawT >= 1) {
          a.curZ = a.targetZ
          a.curX = a.targetX
          a.curY = a.targetY
          a.durMs = 0
        }
      } else {
        a.curZ = a.targetZ
        a.curX = a.targetX
        a.curY = a.targetY
      }

      const settledAtOne = a.durMs === 0 && Math.abs(a.curZ - 1) < 0.001 && Math.abs(a.curX) < 0.5 && Math.abs(a.curY) < 0.5
      if (settledAtOne) {
        canvas.style.display = 'none'
        a.raf = null
        return
      }

      if (canvas.style.display !== 'block') canvas.style.display = 'block'
      const cw = canvas.clientWidth || window.innerWidth
      const ch = canvas.clientHeight || window.innerHeight
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const pw = Math.round(cw * dpr)
      const ph = Math.round(ch * dpr)
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw
        canvas.height = ph
      }
      const ctx = canvas.getContext('2d', { alpha: false })
      if (ctx && video.videoWidth > 0 && video.videoHeight > 0) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.fillStyle = '#000000'
        ctx.fillRect(0, 0, cw, ch)
        const vAR = video.videoWidth / video.videoHeight
        const cAR = cw / ch
        const drawW = vAR > cAR ? cw : ch * vAR
        const drawH = vAR > cAR ? cw / vAR : ch
        ctx.translate(cw / 2 + a.curX, ch / 2 + a.curY)
        ctx.scale(a.curZ, a.curZ)
        ctx.drawImage(video, -drawW / 2, -drawH / 2, drawW, drawH)
      }
      a.raf = requestAnimationFrame(tick)
    }
    a.raf = requestAnimationFrame(tick)
  }

  function applyImgTransform(z: number, x: number, y: number, animate: boolean | 'spring' = false) {
    zoomRef.current = z
    panRef.current = { x, y }
    if (springClearTimer.current !== null) {
      window.clearTimeout(springClearTimer.current)
      springClearTimer.current = null
    }
    springingRef.current = animate === 'spring'
    if (animate === 'spring') {
      springClearTimer.current = window.setTimeout(() => {
        springClearTimer.current = null
        springingRef.current = false
      }, 290)
    }
    const tr = z !== 1 ? `translate(${x}px, ${y}px) scale(${z})` : 'none'
    const trans =
      animate === 'spring'
        ? 'transform 280ms cubic-bezier(0.22, 1, 0.36, 1)'
        : animate
          ? 'transform 140ms ease-out'
          : 'none'
    for (const el of [activeImgRef.current, activeThumbRef.current]) {
      if (el) {
        el.style.transition = trans
        el.style.transform = tr
      }
    }
    // For videos, never CSS-scale the <video> element; drive the viewport-sized GPU canvas overlay instead
    if (videoZoomCanvasRef.current) {
      const a = vidZoomAnimRef.current
      a.startZ = a.curZ
      a.startX = a.curX
      a.startY = a.curY
      a.targetZ = z
      a.targetX = x
      a.targetY = y
      a.startT = performance.now()
      a.durMs = animate === 'spring' ? 260 : animate ? 140 : 0
      if (z !== 1 || a.curZ !== 1 || a.durMs > 0) {
        startVideoZoomLoop()
      } else {
        stopVideoZoomLoop()
      }
    }
  }

  function syncZoomPanState() {
    setZoom(zoomRef.current)
    setPan({ x: panRef.current.x, y: panRef.current.y })
  }

  function stopPanCoast() {
    if (panCoastRaf.current !== null) {
      cancelAnimationFrame(panCoastRaf.current)
      panCoastRaf.current = null
      syncZoomPanState()
    }
  }

  function startPanCoast(vx: number, vy: number) {
    stopPanCoast()
    if (Math.hypot(vx, vy) < 0.18) {
      syncZoomPanState()
      return
    }
    let curVx = vx
    let curVy = vy
    let lastT = performance.now()
    const tick = (now: number) => {
      const dt = Math.min(32, Math.max(1, now - lastT))
      lastT = now
      const decay = Math.pow(0.92, dt / 16.67)
      applyImgTransform(zoomRef.current, panRef.current.x + curVx * dt, panRef.current.y + curVy * dt, false)
      curVx *= decay
      curVy *= decay
      if (Math.hypot(curVx, curVy) > 0.03) {
        panCoastRaf.current = requestAnimationFrame(tick)
      } else {
        panCoastRaf.current = null
        syncZoomPanState()
      }
    }
    panCoastRaf.current = requestAnimationFrame(tick)
  }

  function flushPendingAnimation(): number {
    if (animTimer.current !== null) {
      window.clearTimeout(animTimer.current)
      animTimer.current = null
    }
    if (animTarget) {
      const committed = animTarget.nextIndex
      swipeDxRef.current = 0
      setAnimTarget(null)
      setSwipeDx(0)
      if (committed !== null) {
        onIndexChange(committed)
        return committed
      }
    }
    return index
  }

  function animateTo(nextIndex: number | null, baseIndex = index, vx = 0) {
    if (animTimer.current !== null) {
      window.clearTimeout(animTimer.current)
      animTimer.current = null
    }
    const step = getSlideStep()
    const targetDx = nextIndex === null ? 0 : nextIndex > baseIndex ? -step : step
    const remaining = Math.abs(targetDx - swipeDxRef.current)
    const speed = Math.max(1.1, Math.abs(vx) * 1.15)
    const ms = nextIndex === null ? 210 : Math.round(Math.max(115, Math.min(250, remaining / speed)))
    swipeDxRef.current = targetDx
    const tr = trackRef.current
    if (tr) {
      const ease = nextIndex === null ? 'cubic-bezier(0.22, 1.15, 0.36, 1)' : 'cubic-bezier(0.16, 1, 0.3, 1)'
      tr.style.transition = `transform ${ms}ms ${ease}`
      tr.style.transform = `translate3d(${targetDx}px, 0, 0)`
    }
    setAnimTarget({ dx: targetDx, nextIndex, ms })
    setSwipeDx(targetDx)
    animTimer.current = window.setTimeout(() => {
      animTimer.current = null
      swipeDxRef.current = 0
      if (trackRef.current) {
        trackRef.current.style.transition = 'none'
        trackRef.current.style.transform = 'translate3d(0px, 0, 0)'
      }
      setAnimTarget(null)
      setSwipeDx(0)
      if (nextIndex !== null) {
        onIndexChange(nextIndex)
      }
    }, ms)
  }

  function finishVerticalDismiss(rawDy: number, vy: number) {
    if (dismissTimer.current !== null) {
      window.clearTimeout(dismissTimer.current)
      dismissTimer.current = null
    }
    const vh = window.innerHeight || 800
    const distThreshold = Math.min(165, vh * 0.22)
    const isQuickFlick = Math.abs(vy) > 0.55 && Math.abs(rawDy) > 12
    const shouldClose = Math.abs(rawDy) > distThreshold || isQuickFlick
    if (shouldClose) {
      const dir = Math.abs(vy) > 0.25 ? (vy > 0 ? 1 : -1) : rawDy >= 0 ? 1 : -1
      const targetY = dir * (vh * 0.72)
      const remaining = Math.max(80, Math.abs(targetY - rawDy))
      const ms = Math.round(Math.max(120, Math.min(240, remaining / Math.max(0.9, Math.abs(vy) * 1.1))))
      dismissDyRef.current = targetY
      setDismissAnim({ dy: targetY, scale: 0.3, closing: true, ms })
      setDismissDy(targetY)
      dismissTimer.current = window.setTimeout(() => {
        dismissTimer.current = null
        onClose()
      }, ms)
    } else if (rawDy !== 0) {
      const ms = 220
      dismissDyRef.current = 0
      if (trackRef.current) {
        trackRef.current.style.transition = `transform ${ms}ms cubic-bezier(0.22, 1.18, 0.36, 1)`
        trackRef.current.style.transform = 'translate3d(0, 0, 0) scale(1)'
      }
      if (backdropRef.current) {
        backdropRef.current.style.transition = `opacity ${ms}ms ease-out`
        backdropRef.current.style.opacity = '1'
      }
      setDismissAnim({ dy: 0, scale: 1, closing: false, ms })
      setDismissDy(0)
      dismissTimer.current = window.setTimeout(() => {
        dismissTimer.current = null
        setDismissAnim(null)
        setIsDismissing(false)
      }, ms)
    } else {
      dismissDyRef.current = 0
      setIsDismissing(false)
    }
  }

  const activeVideoRef = useRef<HTMLVideoElement | null>(null)
  const rawThumbForCurrent =
    asset && (asset.kind === 'image' || asset.hasThumb)
      ? `/api/assets/${asset.id}/thumb?size=md&v=${asset.hasThumb ? 1 : 0}`
      : null
  const rawFileForCurrent = asset ? `/api/assets/${asset.id}/file` : null
  const cachedThumbUrl = useCachedMediaUrl(isVault ? null : rawThumbForCurrent)
  const vaultThumbUrl = useVaultRamUrl(isVault ? rawThumbForCurrent : null, isVault)
  const currentThumbUrl = isVault ? vaultThumbUrl : cachedThumbUrl

  const sessionFileUrl = useSessionFileUrl(isVault ? null : rawFileForCurrent, asset?.sizeBytes || 0)
  const vaultFileUrl = useVaultRamUrl(isVault && asset?.kind === 'image' ? rawFileForCurrent : null, isVault)
  const currentFileUrl = isVault ? vaultFileUrl || rawFileForCurrent || undefined : sessionFileUrl

  useEffect(() => {
    if (zoom > 1) {
      setUiHidden(true)
    } else if (!slideshow) {
      setUiHidden(false)
    }
  }, [zoom, slideshow])

  useEffect(() => {
    stopPanCoast()
    if (wheelSnapTimer.current !== null) {
      window.clearTimeout(wheelSnapTimer.current)
      wheelSnapTimer.current = null
    }
    wheelRawZoomRef.current = 1
    setPlayLive(false)
    setMode360(Boolean(assets[index]?.is360))
    stopVideoZoomLoop()
    setHlsDisabled(false)
    setForceHLS(false)
    resumeTimeRef.current = 0
    if (directStallTimerRef.current !== null) {
      window.clearTimeout(directStallTimerRef.current)
      directStallTimerRef.current = null
    }
    setVideoFallback(false)
    setVideoReady(false)
    setVideoPlaying(false)
    setVideoControlsHidden(false)
    setImgFallback(false)
    applyImgTransform(1, 0, 0, false)
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setShowAllMeta(false)
  }, [index])

  useLayoutEffect(() => {
    const im = activeImgRef.current
    if (asset && im && im.complete && im.naturalWidth > 0) {
      setLoadedAssetId(asset.id)
    }
  }, [asset?.id])

  const useHLS = Boolean(
    asset &&
      asset.kind === 'video' &&
      !mode360 &&
      !playLive &&
      !hlsDisabled &&
      asset.durationSec >= 2 &&
      (asset.hlsReady || forceHLS)
  )

  useEffect(() => {
    const v = activeVideoRef.current
    if (!v) return
    return onFirstVideoFrame(v, () => setVideoReady(true))
  }, [index, videoFallback, hlsDisabled, playLive, mode360])

  // Fade away both Lightbox chrome and video player controls after 3s of uninterrupted playback
  const scheduleVideoControlFade = () => {
    if (videoIdleTimerRef.current !== null) {
      window.clearTimeout(videoIdleTimerRef.current)
      videoIdleTimerRef.current = null
    }
    if (!asset || asset.kind !== 'video' || mode360 || !videoPlaying) return
    videoIdleTimerRef.current = window.setTimeout(() => {
      videoIdleTimerRef.current = null
      setVideoControlsHidden(true)
      setUiHidden(true)
    }, 3000)
  }

  const wakeVideoControls = () => {
    if (videoControlsHidden) setVideoControlsHidden(false)
    if (uiHidden && zoom <= 1 && !slideshow) setUiHidden(false)
    scheduleVideoControlFade()
  }

  useEffect(() => {
    if (asset?.kind !== 'video' || mode360 || !videoPlaying) {
      if (videoIdleTimerRef.current !== null) {
        window.clearTimeout(videoIdleTimerRef.current)
        videoIdleTimerRef.current = null
      }
      setVideoControlsHidden(false)
      if (asset?.kind === 'video' && !videoPlaying && zoom <= 1 && !slideshow) {
        setUiHidden(false)
      }
      return
    }
    scheduleVideoControlFade()
    return () => {
      if (videoIdleTimerRef.current !== null) {
        window.clearTimeout(videoIdleTimerRef.current)
        videoIdleTimerRef.current = null
      }
    }
  }, [asset?.id, asset?.kind, mode360, videoPlaying, zoom, slideshow])

  // Adaptive Bitrate HLS playback (2-second segments, seamless 1080p <-> 720p <-> 480p <-> 360p switching)
  useEffect(() => {
    if (!useHLS || !asset) return
    const v = activeVideoRef.current
    if (!v) return
    const hlsUrl = `/api/assets/${asset.id}/hls/master.m3u8`

    let settled = false
    let mediaRecoveries = 0
    let capLiftTimer: number | null = null
    let lastStepDownAt = 0
    const markReady = () => {
      settled = true
      if (watchdog !== null) {
        window.clearTimeout(watchdog)
        watchdog = null
      }
    }
    const onReady = () => markReady()
    v.addEventListener('loadeddata', onReady)
    v.addEventListener('canplay', onReady)
    v.addEventListener('playing', onReady)

    // Fallback to direct /file only if HLS fails to decode a first frame within 8s
    let watchdog: number | null = window.setTimeout(() => {
      watchdog = null
      if (!settled && v.readyState < 2) {
        setHlsDisabled(true)
      }
    }, 8000)

    if (Hls.isSupported()) {
      const startPos = resumeTimeRef.current > 0.25 ? resumeTimeRef.current : -1
      const hls = new Hls({
        startLevel: forceHLS ? 0 : -1,
        startPosition: startPos,
        // Start fast at ~480p for instant first frame, then ramp up to 720p/1080p on segment 1 if bandwidth allows
        abrEwmaDefaultEstimate: forceHLS ? 600_000 : 1_200_000,
        abrEwmaFastVoD: 1.5,
        abrEwmaSlowVoD: 3.0,
        abrBandWidthFactor: 0.85,
        abrBandWidthUpFactor: 0.7,
        maxBufferLength: 14,
        maxMaxBufferLength: 30,
        backBufferLength: 10,
        manifestLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 4000,
            maxLoadTimeMs: 5000,
            timeoutRetry: { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 },
            errorRetry: { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 },
          },
        },
        playlistLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 4000,
            maxLoadTimeMs: 5000,
            timeoutRetry: { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 },
            errorRetry: { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 },
          },
        },
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 6000,
            maxLoadTimeMs: 12000,
            timeoutRetry: { maxNumRetry: 1, retryDelayMs: 250, maxRetryDelayMs: 500 },
            errorRetry: { maxNumRetry: 1, retryDelayMs: 250, maxRetryDelayMs: 500 },
          },
        },
      })

      // Immediately step down resolution/bitrate the second the video starts buffering
      const stepDownOnStall = () => {
        const now = Date.now()
        if (now - lastStepDownAt < 400) return
        const cur = hls.currentLevel >= 0 ? hls.currentLevel : hls.nextLoadLevel >= 0 ? hls.nextLoadLevel : hls.loadLevel
        if (cur > 0) {
          lastStepDownAt = now
          const target = cur - 1
          hls.autoLevelCapping = target
          hls.nextLoadLevel = target
          hls.loadLevel = target
          if (capLiftTimer !== null) window.clearTimeout(capLiftTimer)
          capLiftTimer = window.setTimeout(() => {
            capLiftTimer = null
            hls.autoLevelCapping = -1
          }, 8000)
        }
      }
      const onWaiting = () => {
        if (!v.paused && !v.ended) stepDownOnStall()
      }
      const onTimeUpdate = () => {
        if (!settled || v.paused || v.ended || !v.buffered.length) return
        const ct = v.currentTime
        for (let i = 0; i < v.buffered.length; i++) {
          if (ct >= v.buffered.start(i) - 0.1 && ct <= v.buffered.end(i)) {
            if (v.buffered.end(i) - ct < 1.2) {
              stepDownOnStall()
            }
            break
          }
        }
      }
      v.addEventListener('waiting', onWaiting)
      v.addEventListener('timeupdate', onTimeUpdate)

      hls.loadSource(hlsUrl)
      hls.attachMedia(v)
      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        if (forceHLS && data.levels.length > 1) {
          // Stay at lowest rung initially when switching due to a buffer stall, then lift cap after 6s
          hls.autoLevelCapping = 0
          hls.loadLevel = 0
          if (capLiftTimer !== null) window.clearTimeout(capLiftTimer)
          capLiftTimer = window.setTimeout(() => {
            capLiftTimer = null
            hls.autoLevelCapping = -1
          }, 6000)
        }
        void v.play().catch(() => {})
      })
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR || data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT) {
          stepDownOnStall()
        }
        if (!data.fatal) return
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 1) {
          mediaRecoveries++
          hls.recoverMediaError()
        } else {
          markReady()
          hls.destroy()
          setHlsDisabled(true)
        }
      })
      return () => {
        if (watchdog !== null) window.clearTimeout(watchdog)
        if (capLiftTimer !== null) window.clearTimeout(capLiftTimer)
        v.removeEventListener('loadeddata', onReady)
        v.removeEventListener('canplay', onReady)
        v.removeEventListener('playing', onReady)
        v.removeEventListener('waiting', onWaiting)
        v.removeEventListener('timeupdate', onTimeUpdate)
        hls.destroy()
      }
    }

    if (v.canPlayType('application/vnd.apple.mpegurl')) {
      v.src = hlsUrl
      if (resumeTimeRef.current > 0.25) {
        const t = resumeTimeRef.current
        v.addEventListener('loadedmetadata', () => { v.currentTime = t }, { once: true })
      }
      void v.play().catch(() => {})
      return () => {
        if (watchdog !== null) window.clearTimeout(watchdog)
        v.removeEventListener('loadeddata', onReady)
        v.removeEventListener('canplay', onReady)
        v.removeEventListener('playing', onReady)
        v.removeAttribute('src')
        v.load()
      }
    }

    if (watchdog !== null) window.clearTimeout(watchdog)
    v.removeEventListener('loadeddata', onReady)
    v.removeEventListener('canplay', onReady)
    v.removeEventListener('playing', onReady)
    setHlsDisabled(true)
  }, [useHLS, asset?.id])

  // Keep the 4 most recently viewed Lightbox items warm in memory (LRU = 4)
  useEffect(() => {
    if (!asset) return
    if (asset.kind === 'image' && currentFileUrl) {
      rememberLightboxItem(asset.id, 'image', currentFileUrl, isVault)
    } else if (asset.kind === 'video') {
      rememberLightboxItem(asset.id, 'video', currentFileUrl || `/api/assets/${asset.id}/file`, isVault)
    }
  }, [asset?.id, asset?.kind, currentFileUrl, isVault])

  // Pre-warm the next video's HLS segment 0 in the background so swiping to it starts instantaneously
  useEffect(() => {
    const nextAsset = assets[index + 1]
    if (!nextAsset || nextAsset.kind !== 'video') {
      syncVideoPrebuffers([])
      return
    }
    const ctrl = new AbortController()
    const t = window.setTimeout(() => {
      if (nextAsset.hlsReady && nextAsset.durationSec >= 2 && !nextAsset.is360) {
        void fetch(`/api/assets/${nextAsset.id}/hls/seg/480p/0.ts`, { signal: ctrl.signal }).catch(() => {})
      } else {
        syncVideoPrebuffers([`/api/assets/${nextAsset.id}/file`])
      }
    }, 500)
    return () => {
      window.clearTimeout(t)
      ctrl.abort()
    }
  }, [index, assets])

  function fillSlideshowQueue(currentIdx: number) {
    if (assets.length <= 1) {
      slideshowQueueRef.current = []
      return
    }
    const q = slideshowQueueRef.current.filter((i) => i >= 0 && i < assets.length && i !== currentIdx)
    if (slideshowShuffle) {
      const visited = visitedSlidesRef.current
      visited.add(currentIdx)
      while (q.length < Math.min(2, assets.length - 1)) {
        const pool: number[] = []
        for (let i = 0; i < assets.length; i++) {
          if (!visited.has(i) && !q.includes(i) && i !== currentIdx) pool.push(i)
        }
        if (pool.length === 0) {
          visited.clear()
          visited.add(currentIdx)
          for (let i = 0; i < assets.length; i++) {
            if (!q.includes(i) && i !== currentIdx) pool.push(i)
          }
        }
        if (pool.length === 0) break
        const pick = pool[Math.floor(Math.random() * pool.length)]
        q.push(pick)
      }
    } else {
      let cur = q.length > 0 ? q[q.length - 1] : currentIdx
      while (q.length < Math.min(2, assets.length - 1)) {
        cur = (cur + 1) % assets.length
        if (cur === currentIdx) break
        q.push(cur)
      }
    }
    slideshowQueueRef.current = q
  }

  // Pre-load the next 2 items in the Slideshow sequence (both full-res images and video buffers)
  useEffect(() => {
    if (!slideshow || assets.length <= 1) return
    fillSlideshowQueue(index)
    const upcoming = slideshowQueueRef.current
    const imgs: HTMLImageElement[] = []
    const vidUrls: string[] = []
    for (const idx of upcoming) {
      const a = assets[idx]
      if (!a) continue
      const tUrl = `/api/assets/${a.id}/thumb?size=md&v=${a.hasThumb ? 1 : 0}`
      if (isVault) void fetchVaultRam(tUrl)
      else void getOrFetchCachedMedia(tUrl)
      if (a.kind === 'image') {
        const fUrl = `/api/assets/${a.id}/file`
        if (isVault) {
          void fetchVaultRam(fUrl)
        } else {
          const im = new Image()
          im.decoding = 'async'
          im.src = fUrl
          im.decode?.().catch(() => {})
          imgs.push(im)
        }
      } else if (a.kind === 'video') {
        vidUrls.push(`/api/assets/${a.id}/file`)
      }
    }
    if (vidUrls.length > 0) syncVideoPrebuffers(vidUrls)
    return () => {
      imgs.length = 0
    }
  }, [slideshow, slideshowShuffle, index, assets, isVault])

  function advanceSlideshow() {
    if (assets.length <= 1) {
      setSlideshow(false)
      return
    }
    fillSlideshowQueue(index)
    const nextIdx = slideshowQueueRef.current.shift() ?? (index + 1) % assets.length
    visitedSlidesRef.current.add(index)
    if (slideshowTransition === 'slide' && !slideshowShuffle && nextIdx === index + 1) {
      animateTo(nextIdx, index)
    } else {
      if (slideshowTransition === 'fade' || slideshowTransition === 'zoom') {
        setSsAnimKey((k) => k + 1)
      }
      onIndexChange(nextIdx)
    }
  }

  // Slideshow timer for photos (videos wait for onEnded before advancing)
  useEffect(() => {
    if (!slideshow || slideshowPaused || !asset) return
    if (asset.kind === 'video') return
    const t = window.setTimeout(() => {
      advanceSlideshow()
    }, slideshowSec * 1000)
    return () => window.clearTimeout(t)
  }, [slideshow, slideshowPaused, slideshowSec, slideshowShuffle, index, assets.length, asset?.kind])

  // Lock background gallery scroll while Lightbox is open + prevent wheel scroll leakage
  useEffect(() => {
    const prevBodyOverflow = document.body.style.overflow
    const prevHtmlOverflow = document.documentElement.style.overflow
    const prevOverscroll = document.documentElement.style.overscrollBehavior
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    document.documentElement.style.overscrollBehavior = 'none'
    const stage = stageRef.current
    const blockWheel = (e: WheelEvent) => {
      e.preventDefault()
    }
    stage?.addEventListener('wheel', blockWheel, { passive: false })
    return () => {
      document.body.style.overflow = prevBodyOverflow
      document.documentElement.style.overflow = prevHtmlOverflow
      document.documentElement.style.overscrollBehavior = prevOverscroll
      stage?.removeEventListener('wheel', blockWheel)
    }
  }, [])

  useEffect(() => {
    return () => {
      stopPanCoast()
      stopVideoZoomLoop()
      if (animTimer.current !== null) window.clearTimeout(animTimer.current)
      if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current)
      if (wheelSnapTimer.current !== null) window.clearTimeout(wheelSnapTimer.current)
      if (wheelSyncTimer.current !== null) window.clearTimeout(wheelSyncTimer.current)
      if (springClearTimer.current !== null) window.clearTimeout(springClearTimer.current)
      if (directStallTimerRef.current !== null) window.clearTimeout(directStallTimerRef.current)
      if (videoIdleTimerRef.current !== null) window.clearTimeout(videoIdleTimerRef.current)
      clearVideoPrebuffers()
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === ' ') {
        const v = activeVideoRef.current
        if (v && asset?.kind === 'video' && (e.target as HTMLElement)?.tagName !== 'INPUT') {
          e.preventDefault()
          if (v.paused) void v.play().catch(() => {})
          else v.pause()
        }
      }
      if (e.key === 'Escape') onClose()
      if (e.key === 'ArrowRight') {
        const cur = flushPendingAnimation()
        if (cur < assets.length - 1) animateTo(cur + 1, cur)
      }
      if (e.key === 'ArrowLeft') {
        const cur = flushPendingAnimation()
        if (cur > 0) animateTo(cur - 1, cur)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [index, assets.length, animTarget, onClose, onIndexChange])

  if (!asset) return null

  const canZoom = !mode360 && !playLive && (asset.kind === 'image' || asset.kind === 'video')

  function handleImageWheel(e: React.WheelEvent) {
    // Trackpad horizontal two-finger swipe to move between photos in sequence
    if (zoom <= 1 && Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 28) {
      const now = Date.now()
      if (now - wheelSwipeLock.current > 120) {
        wheelSwipeLock.current = now
        const cur = flushPendingAnimation()
        if (e.deltaX > 0 && cur < assets.length - 1) animateTo(cur + 1, cur)
        if (e.deltaX < 0 && cur > 0) animateTo(cur - 1, cur)
      }
      return
    }
    if (!canZoom) return
    if (wheelSnapTimer.current !== null) {
      window.clearTimeout(wheelSnapTimer.current)
      wheelSnapTimer.current = null
    }
    if (zoomRef.current >= 1 && zoomRef.current <= MAX_ZOOM && wheelRawZoomRef.current >= 1 && wheelRawZoomRef.current <= MAX_ZOOM) {
      wheelRawZoomRef.current = zoomRef.current
    }
    const step = zoomRef.current >= 5 ? 0.75 : zoomRef.current >= 2 ? 0.4 : 0.25
    const delta = e.deltaY < 0 ? step : -step
    const prevZoom = zoomRef.current
    wheelRawZoomRef.current = Math.min(28, Math.max(-4, Number((wheelRawZoomRef.current + delta).toFixed(3))))
    const next = Number(elasticZoom(wheelRawZoomRef.current).toFixed(3))
    const scaleRatio = prevZoom > 0 ? next / prevZoom : 1
    // Anchor zoom directly to the mouse cursor position instead of screen center
    const rect = stageRef.current?.getBoundingClientRect()
    const cx = rect ? rect.left + rect.width / 2 : window.innerWidth / 2
    const cy = rect ? rect.top + rect.height / 2 : window.innerHeight / 2
    const relX = e.clientX - cx
    const relY = e.clientY - cy
    const scaledPanX = panRef.current.x * scaleRatio + relX * (1 - scaleRatio)
    const scaledPanY = panRef.current.y * scaleRatio + relY * (1 - scaleRatio)
    if (next < 1) {
      // Keep the current off-center pan smoothly proportional while pulling below 1.0x;
      // only glide back to centered (0, 0) during the release spring-back.
      applyImgTransform(next, panRef.current.x * scaleRatio, panRef.current.y * scaleRatio, false)
      wheelSnapTimer.current = window.setTimeout(() => {
        wheelSnapTimer.current = null
        wheelRawZoomRef.current = 1
        applyImgTransform(1, 0, 0, 'spring')
        syncZoomPanState()
      }, 160)
    } else if (next > MAX_ZOOM) {
      applyImgTransform(next, scaledPanX, scaledPanY, false)
      wheelSnapTimer.current = window.setTimeout(() => {
        wheelSnapTimer.current = null
        wheelRawZoomRef.current = MAX_ZOOM
        const ratio = MAX_ZOOM / Math.max(MAX_ZOOM, zoomRef.current)
        applyImgTransform(MAX_ZOOM, panRef.current.x * ratio + relX * (1 - ratio), panRef.current.y * ratio + relY * (1 - ratio), 'spring')
        syncZoomPanState()
      }, 160)
    } else if (next <= 1.01) {
      wheelRawZoomRef.current = 1
      applyImgTransform(1, 0, 0, asset.kind !== 'video')
      if (wheelSyncTimer.current !== null) window.clearTimeout(wheelSyncTimer.current)
      wheelSyncTimer.current = window.setTimeout(() => {
        wheelSyncTimer.current = null
        syncZoomPanState()
      }, 110)
    } else {
      // Direct-DOM GPU zoom anchored to cursor
      applyImgTransform(next, scaledPanX, scaledPanY, asset.kind !== 'video')
      if (wheelSyncTimer.current !== null) window.clearTimeout(wheelSyncTimer.current)
      wheelSyncTimer.current = window.setTimeout(() => {
        wheelSyncTimer.current = null
        syncZoomPanState()
      }, 110)
    }
  }

  function applyDragResistance(rawDx: number): number {
    if ((rawDx > 0 && index === 0) || (rawDx < 0 && index === assets.length - 1)) {
      return rawDx * 0.25
    }
    return rawDx
  }

  function handleMouseDown(e: React.MouseEvent) {
    if (dismissAnim?.closing) return
    stopPanCoast()
    if (animTarget) flushPendingAnimation()
    didDrag.current = false
    velSamples.current = []
    recordSample(e.clientX, e.clientY)
    if (zoomRef.current > 1) {
      e.preventDefault()
      dragOrigin.current = { x: e.clientX, y: e.clientY, panX: panRef.current.x, panY: panRef.current.y }
      return
    }
    const targetEl = e.target as HTMLElement
    if (targetEl.tagName === 'VIDEO') {
      // Keep native video controls bar (bottom 56px) interactive, while allowing swiping anywhere else on the video
      const vRect = targetEl.getBoundingClientRect()
      if (e.clientY >= vRect.bottom - 56) return
    }
    swipeOrigin.current = { x: e.clientX, y: e.clientY, axis: null, active: true }
  }

  function handleMouseMove(e: React.MouseEvent) {
    if (dragOrigin.current) {
      didDrag.current = true
      recordSample(e.clientX, e.clientY)
      applyImgTransform(
        zoomRef.current,
        dragOrigin.current.panX + (e.clientX - dragOrigin.current.x),
        dragOrigin.current.panY + (e.clientY - dragOrigin.current.y),
        false,
      )
      return
    }
    if (swipeOrigin.current?.active) {
      recordSample(e.clientX, e.clientY)
      const rawDx = e.clientX - swipeOrigin.current.x
      const rawDy = e.clientY - swipeOrigin.current.y
      if (!swipeOrigin.current.axis && Math.hypot(rawDx, rawDy) > 7) {
        swipeOrigin.current.axis = Math.abs(rawDy) > Math.abs(rawDx) * 1.15 ? 'y' : 'x'
      }
      if (Math.abs(rawDx) > 5 || Math.abs(rawDy) > 5) didDrag.current = true
      if (swipeOrigin.current.axis === 'y') {
        if (dismissAnim && !dismissAnim.closing) {
          if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current)
          setDismissAnim(null)
        }
        if (!isDismissing) setIsDismissing(true)
        applyDismissDrag(rawDy)
      } else if (swipeOrigin.current.axis === 'x') {
        applySwipeDrag(applyDragResistance(rawDx))
      }
    }
  }

  function finishSwipe(rawDx: number, vx: number) {
    const step = getSlideStep()
    const threshold = Math.min(120, step * 0.22)
    const isQuickFlick = Math.abs(vx) > 0.35 && Math.abs(rawDx) > 16
    const shouldAdvance = Math.abs(rawDx) > threshold || isQuickFlick
    const dirLeft = Math.abs(vx) > 0.2 ? vx < 0 : rawDx < 0
    if (shouldAdvance && dirLeft && index < assets.length - 1) {
      animateTo(index + 1, index, vx)
    } else if (shouldAdvance && !dirLeft && index > 0) {
      animateTo(index - 1, index, vx)
    } else if (swipeDxRef.current !== 0) {
      animateTo(null, index, vx)
    }
  }

  function handleMouseUp(e: React.MouseEvent) {
    if (dragOrigin.current) {
      dragOrigin.current = null
      const { vx, vy } = getVelocity()
      startPanCoast(vx, vy)
      return
    }
    if (swipeOrigin.current?.active) {
      const origin = swipeOrigin.current
      swipeOrigin.current = null
      const { vx, vy } = getVelocity()
      if (origin.axis === 'y') {
        finishVerticalDismiss(e.clientY - origin.y, vy)
      } else {
        finishSwipe(e.clientX - origin.x, vx)
      }
    }
  }

  async function toggleFavorite() {
    try {
      const updated = await api.patchAsset(asset.id, { isFavorite: !asset.isFavorite })
      onAssetUpdated(updated)
    } catch (e) {
      onToast(e instanceof Error ? e.message : 'Failed to update favorite')
    }
  }

  async function addTag(e: React.FormEvent) {
    e.preventDefault()
    const clean = tagInput.trim()
    if (!clean) return
    const next = Array.from(new Set([...(asset.tags || []), clean]))
    try {
      const updated = await api.patchAsset(asset.id, { tags: next })
      onAssetUpdated(updated)
      setTagInput('')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to add tag')
    }
  }

  async function removeTag(t: string) {
    const next = (asset.tags || []).filter((x) => x !== t)
    try {
      const updated = await api.patchAsset(asset.id, { tags: next })
      onAssetUpdated(updated)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to remove tag')
    }
  }

  async function addToAlbum(albumId: string, albumName: string) {
    try {
      await api.addAlbumAssets(albumId, [asset.id])
      setShowAlbums(false)
      onToast(`Added to "${albumName}"`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to add to album')
    }
  }

  async function deleteAsset() {
    if (!confirm(`Move "${asset.origName}" to Trash?`)) return
    try {
      await api.deleteAsset(asset.id)
      onAssetDeleted(asset.id)
      onToast('Moved to Trash')
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Delete failed')
    }
  }

  const metaEntries = Object.entries(asset.exif || {}).sort(([a], [b]) => a.localeCompare(b))

  // Returns true if a click on an object-contain <img>/<video> landed in the empty letterbox area outside the rendered media
  function isClickOutsideRenderedMedia(
    e: React.MouseEvent<HTMLElement>,
    mediaW: number,
    mediaH: number,
    ignoreBottomPx = 0
  ): boolean {
    if (!mediaW || !mediaH) return true
    const rect = e.currentTarget.getBoundingClientRect()
    const y = e.clientY - rect.top
    if (ignoreBottomPx > 0 && y >= rect.height - ignoreBottomPx) return false
    const natAR = mediaW / mediaH
    const boxAR = rect.width / rect.height
    let drawW = rect.width
    let drawH = rect.height
    if (natAR > boxAR) {
      drawH = rect.width / natAR
    } else {
      drawW = rect.height * natAR
    }
    const padX = (rect.width - drawW) / 2
    const padY = (rect.height - drawH) / 2
    const x = e.clientX - rect.left
    return x < padX || x > rect.width - padX || y < padY || y > rect.height - padY
  }

  const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800
  const dismissProgress = Math.min(1, Math.abs(dismissDy) / (vh * 0.45))
  const dismissScale = dismissAnim ? dismissAnim.scale : Math.max(0.42, 1 - dismissProgress * 0.52)
  const stageBackdropOpacity = dismissAnim?.closing ? 0 : Math.max(0, 1 - dismissProgress * 1.15)
  const uiFadeOpacity = uiHidden ? 0 : stageBackdropOpacity

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col select-none"
      style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }}
      onContextMenu={(e) => e.preventDefault()}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onTouchStart={(e) => {
        if (dismissAnim?.closing) return
        stopPanCoast()
        if (animTarget) flushPendingAnimation()
        if (e.touches.length === 2 && canZoom) {
          const t0 = e.touches[0]
          const t1 = e.touches[1]
          const dist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY)
          const rect = stageRef.current?.getBoundingClientRect()
          const cx = rect ? rect.left + rect.width / 2 : window.innerWidth / 2
          const cy = rect ? rect.top + rect.height / 2 : window.innerHeight / 2
          pinchOrigin.current = {
            dist: Math.max(1, dist),
            zoom: zoomRef.current,
            midX: (t0.clientX + t1.clientX) / 2,
            midY: (t0.clientY + t1.clientY) / 2,
            panX: panRef.current.x,
            panY: panRef.current.y,
            cx,
            cy,
          }
          touchPanOrigin.current = null
          touchOrigin.current = null
          setTouchStartX(null)
          setSwipeDx(0)
          setDismissDy(0)
          return
        }
        if (e.touches.length === 1) {
          const t = e.touches[0]
          didDrag.current = false
          velSamples.current = []
          recordSample(t.clientX, t.clientY)
          if (zoomRef.current > 1) {
            touchPanOrigin.current = {
              x: t.clientX,
              y: t.clientY,
              panX: panRef.current.x,
              panY: panRef.current.y,
            }
            touchOrigin.current = null
          } else {
            setTouchStartX(t.clientX)
            touchOrigin.current = { x: t.clientX, y: t.clientY, axis: null }
          }
        }
      }}
      onTouchMove={(e) => {
        if (e.touches.length === 2 && pinchOrigin.current && canZoom) {
          const t0 = e.touches[0]
          const t1 = e.touches[1]
          const dist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY)
          const midX = (t0.clientX + t1.clientX) / 2
          const midY = (t0.clientY + t1.clientY) / 2
          const orig = pinchOrigin.current
          const rawZoom = orig.zoom * (dist / orig.dist)
          const nextZoom = elasticZoom(rawZoom)
          const scaleFactor = nextZoom / orig.zoom
          const relX = orig.midX - orig.cx
          const relY = orig.midY - orig.cy
          const nextPanX = orig.panX * scaleFactor + relX * (1 - scaleFactor) + (midX - orig.midX)
          const nextPanY = orig.panY * scaleFactor + relY * (1 - scaleFactor) + (midY - orig.midY)
          applyImgTransform(nextZoom, nextPanX, nextPanY, false)
          if (nextZoom > 1.02 && !uiHidden) setUiHidden(true)
          return
        }
        if (e.touches.length === 1 && zoomRef.current > 1 && touchPanOrigin.current) {
          const t = e.touches[0]
          recordSample(t.clientX, t.clientY)
          const dx = t.clientX - touchPanOrigin.current.x
          const dy = t.clientY - touchPanOrigin.current.y
          if (Math.abs(dx) > 4 || Math.abs(dy) > 4) didDrag.current = true
          applyImgTransform(
            zoomRef.current,
            touchPanOrigin.current.panX + dx,
            touchPanOrigin.current.panY + dy,
            false,
          )
          return
        }
        if (touchOrigin.current && e.touches.length === 1 && zoomRef.current <= 1) {
          const t = e.touches[0]
          recordSample(t.clientX, t.clientY)
          const rawDx = t.clientX - touchOrigin.current.x
          const rawDy = t.clientY - touchOrigin.current.y
          if (!touchOrigin.current.axis && Math.hypot(rawDx, rawDy) > 7) {
            touchOrigin.current.axis = Math.abs(rawDy) > Math.abs(rawDx) * 1.15 ? 'y' : 'x'
          }
          if (Math.abs(rawDx) > 5 || Math.abs(rawDy) > 5) didDrag.current = true
          if (touchOrigin.current.axis === 'y') {
            if (dismissAnim && !dismissAnim.closing) {
              if (dismissTimer.current !== null) window.clearTimeout(dismissTimer.current)
              setDismissAnim(null)
            }
            if (!isDismissing) setIsDismissing(true)
            applyDismissDrag(rawDy)
          } else if (touchOrigin.current.axis === 'x') {
            applySwipeDrag(applyDragResistance(rawDx))
          }
        }
      }}
      onTouchEnd={(e) => {
        if (pinchOrigin.current) {
          if (e.touches.length < 2) {
            pinchOrigin.current = null
            if (zoomRef.current <= 1.01) {
              wheelRawZoomRef.current = 1
              applyImgTransform(1, 0, 0, 'spring')
            } else if (zoomRef.current > MAX_ZOOM) {
              wheelRawZoomRef.current = MAX_ZOOM
              const ratio = MAX_ZOOM / Math.max(MAX_ZOOM, zoomRef.current)
              applyImgTransform(MAX_ZOOM, panRef.current.x * ratio, panRef.current.y * ratio, 'spring')
            }
            syncZoomPanState()
          }
          return
        }
        if (touchPanOrigin.current) {
          touchPanOrigin.current = null
          const { vx, vy } = getVelocity()
          startPanCoast(vx, vy)
          return
        }
        if (!didDrag.current && e.changedTouches.length === 1 && canZoom) {
          const now = Date.now()
          if (now - lastTapRef.current < 280) {
            lastTapRef.current = 0
            if (zoomRef.current > 1) {
              applyImgTransform(1, 0, 0, true)
            } else {
              applyImgTransform(2.5, 0, 0, true)
            }
            syncZoomPanState()
            touchOrigin.current = null
            setTouchStartX(null)
            return
          }
          lastTapRef.current = now
        }
        if (!touchOrigin.current || zoomRef.current > 1) {
          touchOrigin.current = null
          setTouchStartX(null)
          if (swipeDxRef.current !== 0) animateTo(null)
          if (dismissDyRef.current !== 0) finishVerticalDismiss(dismissDyRef.current, 0)
          return
        }
        const origin = touchOrigin.current
        touchOrigin.current = null
        setTouchStartX(null)
        const t = e.changedTouches[0]
        const { vx, vy } = getVelocity()
        if (origin.axis === 'y') {
          finishVerticalDismiss(t.clientY - origin.y, vy)
        } else {
          finishSwipe(t.clientX - origin.x, vx)
        }
      }}
    >
      {/* Smooth-fading backdrop behind everything (no GPU blur on mobile via .luma-backdrop) */}
      <div
        ref={backdropRef}
        className="fixed inset-0 pointer-events-none luma-backdrop"
        style={{
          opacity: stageBackdropOpacity,
          transition: dismissAnim ? `opacity ${dismissAnim.ms}ms ease-out` : 'none',
        }}
      />

      {/* Top Controls (Floating over edge-to-edge stage; fades out when item is clicked or during vertical dismiss) */}
      <div
        className="absolute top-0 inset-x-0 flex items-center justify-between gap-2 px-3 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:p-4 z-20 pointer-events-none"
        style={{
          opacity: uiFadeOpacity,
          transition: dismissAnim ? `opacity ${dismissAnim.ms}ms ease-out` : 'opacity 200ms ease',
        }}
      >
        <div
          className="glass-strong px-3 py-2 flex items-center gap-2.5 min-w-0"
          style={{ pointerEvents: uiHidden || dismissAnim?.closing ? 'none' : 'auto' }}
        >
          <span className="text-xs font-medium truncate max-w-[170px] sm:max-w-xs">{asset.origName}</span>
          <span className="text-[11px] hidden sm:inline" style={{ color: 'var(--text-secondary)' }}>
            {asset.dateGroup}
          </span>
          {zoom > 1 && (
            <button
              onClick={() => {
                applyImgTransform(1, 0, 0, true)
                syncZoomPanState()
              }}
              className="btn-plain btn-accent text-[11px] font-mono shrink-0"
            >
              {Math.round(zoom * 100)}%
            </button>
          )}
        </div>

        {/* Desktop full toolbar */}
        <div
          className="hidden sm:flex glass-strong px-3 py-2 items-center gap-3.5"
          style={{ pointerEvents: uiHidden || dismissAnim?.closing ? 'none' : 'auto' }}
        >
          <button
            onClick={() => {
              if (slideshow) {
                setSlideshow(false)
                setSlideshowPaused(false)
              } else {
                visitedSlidesRef.current = new Set([index])
                setSlideshow(true)
                setSlideshowPaused(false)
                setUiHidden(true)
              }
            }}
            title={slideshow ? 'Stop Slideshow' : 'Start Slideshow'}
            className={`btn-plain p-1 inline-flex items-center gap-1 text-xs ${slideshow ? 'btn-accent' : ''}`}
          >
            {slideshow && !slideshowPaused ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
          </button>
          <button
            onClick={() => {
              stopVideoZoomLoop()
              applyImgTransform(1, 0, 0, false)
              syncZoomPanState()
              setPlayLive(false)
              setVideoReady(false)
              setMode360((v) => !v)
            }}
            title="Toggle 360° Photosphere"
            className={`btn-plain p-1 inline-flex items-center gap-1 text-xs ${mode360 ? 'btn-accent' : ''}`}
          >
            <Globe className="w-4 h-4" />
            <span>{mode360 ? '2D' : '360°'}</span>
          </button>
          <button onClick={toggleFavorite} title="Favorite" className="btn-plain p-1">
            <Heart
              className="w-4 h-4"
              fill={asset.isFavorite ? '#fb7185' : 'none'}
              color={asset.isFavorite ? '#fb7185' : 'currentColor'}
            />
          </button>
          <button onClick={() => setShowAlbums((v) => !v)} title="Add to Album" className="btn-plain p-1">
            <FolderPlus className="w-4 h-4" />
          </button>
          <a href={`/api/assets/${asset.id}/file?download=1`} title="Download Original" className="btn-plain p-1 inline-flex">
            <Download className="w-4 h-4" />
          </a>
          <button
            onClick={() => setShowInfo((v) => !v)}
            title="Details & Metadata"
            className={`btn-plain p-1 ${showInfo ? 'btn-accent' : ''}`}
          >
            <Info className="w-4 h-4" />
          </button>
          <button onClick={deleteAsset} title="Move to Trash" className="btn-plain btn-danger p-1">
            <Trash2 className="w-4 h-4" />
          </button>
          <button onClick={onClose} title="Close (Esc)" className="btn-plain p-1">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mobile minimal top controls */}
        <div
          className="flex sm:hidden glass-strong px-3 py-2 items-center gap-4 shrink-0"
          style={{ pointerEvents: uiHidden || dismissAnim?.closing ? 'none' : 'auto' }}
        >
          <button
            onClick={() => setShowInfo((v) => !v)}
            title="Details & Metadata"
            className={`btn-plain p-1 ${showInfo ? 'btn-accent' : ''}`}
          >
            <Info className="w-4 h-4" />
          </button>
          <button onClick={onClose} title="Close" className="btn-plain p-1">
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Floating Slideshow Controls (visible when UI is shown) */}
      {slideshow && (
        <div
          className="absolute top-16 sm:top-4 left-1/2 -translate-x-1/2 z-30 glass-strong px-3 py-1.5 flex items-center gap-3 text-xs"
          style={{
            opacity: uiFadeOpacity,
            pointerEvents: uiHidden || dismissAnim?.closing ? 'none' : 'auto',
            transition: 'opacity 200ms ease',
          }}
        >
          <button
            onClick={() => setSlideshowPaused((p) => !p)}
            title={slideshowPaused ? 'Resume Slideshow' : 'Pause Slideshow'}
            className="btn-plain p-1"
          >
            {slideshowPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
          </button>
          <button
            onClick={() => setSlideshowSec((s) => (s === 3 ? 5 : s === 5 ? 10 : 3))}
            title="Slideshow interval"
            className="btn-plain font-mono text-[11px] px-1"
          >
            {slideshowSec}s
          </button>
          <button
            onClick={() => {
              const order: SlideshowTransition[] = ['slide', 'fade', 'zoom', 'none']
              const next = order[(order.indexOf(slideshowTransition) + 1) % order.length]
              setSlideshowTransition(next)
              localStorage.setItem('luma-slideshow-transition', next)
            }}
            title="Slideshow transition style"
            className="btn-plain text-[11px] px-1 capitalize"
          >
            {slideshowTransition === 'none' ? 'Cut' : slideshowTransition}
          </button>
          <button
            onClick={() => {
              slideshowQueueRef.current = []
              setSlideshowShuffle((v) => !v)
            }}
            title="Shuffle"
            className={`btn-plain p-1 ${slideshowShuffle ? 'btn-accent' : ''}`}
          >
            <Shuffle className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => {
              setSlideshow(false)
              setSlideshowPaused(false)
            }}
            title="Stop Slideshow"
            className="btn-plain p-1"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Add-to-Album Popover */}
      {showAlbums && (
        <div className="absolute right-4 top-20 z-30 glass-strong p-3 w-64 space-y-1.5">
          <div className="text-xs font-semibold px-2 py-1">Add to Album</div>
          {albums.length === 0 ? (
            <div className="text-xs px-2 py-2" style={{ color: 'var(--text-secondary)' }}>
              No albums yet. Create one in the Albums tab.
            </div>
          ) : (
            albums.map((al) => (
              <button
                key={al.id}
                onClick={() => addToAlbum(al.id, al.name)}
                className="btn-plain w-full text-left px-2 py-1.5 text-xs flex items-center justify-between"
              >
                <span className="truncate">{al.name}</span>
                {al.isLocked && <span className="text-[10px] opacity-70">🔒</span>}
              </button>
            ))
          )}
        </div>
      )}

      {/* Main Media Stage (edge-to-edge, zero side padding, sits at z-10 under top/bottom bars) + Details Drawer */}
      <div
        className="flex-1 flex min-h-0 relative p-0 z-10"
        onClick={(e) => {
          if (e.target === e.currentTarget && zoom <= 1) onClose()
        }}
      >
        <div
          ref={stageRef}
          className="flex-1 relative flex items-center justify-center min-w-0 min-h-0 overflow-hidden touch-none"
          onClick={(e) => {
            if (e.target === e.currentTarget && zoom <= 1 && !didDrag.current) onClose()
          }}
          onWheel={handleImageWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
          onDoubleClick={(e) => {
            if (!canZoom) return
            wheelRawZoomRef.current = zoomRef.current > 1 ? 1 : 2.5
            if (zoomRef.current > 1) {
              applyImgTransform(1, 0, 0, true)
            } else {
              const rect = stageRef.current?.getBoundingClientRect()
              const cx = rect ? rect.left + rect.width / 2 : window.innerWidth / 2
              const cy = rect ? rect.top + rect.height / 2 : window.innerHeight / 2
              const relX = e.clientX - cx
              const relY = e.clientY - cy
              applyImgTransform(2.5, relX * (1 - 2.5), relY * (1 - 2.5), true)
            }
            syncZoomPanState()
          }}
        >
          {index > 0 && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                const cur = flushPendingAnimation()
                if (cur > 0) animateTo(cur - 1, cur)
              }}
              className="btn-plain hidden sm:flex absolute left-2 z-10 p-2"
              style={{
                opacity: uiFadeOpacity,
                pointerEvents: uiHidden || dismissAnim?.closing ? 'none' : 'auto',
                transition: dismissAnim ? `opacity ${dismissAnim.ms}ms ease-out` : 'opacity 200ms ease',
              }}
            >
              <ChevronLeft className="w-6 h-6" />
            </button>
          )}

          <div
            ref={trackRef}
            className="relative w-full h-full"
            style={{
              transform: flyStyle
                ? flyStyle.transform
                : zoom > 1
                  ? 'translate3d(0px, 0px, 0)'
                  : dismissDy !== 0 || dismissAnim
                    ? `translate3d(0, ${dismissDy}px, 0) scale(${dismissScale})`
                    : `translate3d(${swipeDx}px, 0, 0)`,
              opacity: flyStyle ? flyStyle.opacity : dismissAnim?.closing ? 0 : 1,
              transition: flyingIn
                ? 'transform 200ms cubic-bezier(0.2, 0.9, 0.2, 1), opacity 180ms ease-out'
                : dismissAnim
                  ? dismissAnim.closing
                    ? `transform ${dismissAnim.ms}ms cubic-bezier(0.16, 1, 0.3, 1), opacity ${dismissAnim.ms}ms ease-out`
                    : `transform ${dismissAnim.ms}ms cubic-bezier(0.22, 1.18, 0.36, 1)`
                  : animTarget
                    ? `transform ${animTarget.ms}ms ${
                        animTarget.nextIndex === null ? 'cubic-bezier(0.22, 1.15, 0.36, 1)' : 'cubic-bezier(0.16, 1, 0.3, 1)'
                      }`
                    : 'none',
              willChange: flyingIn || animTarget || swipeDx !== 0 || isDismissing || dismissAnim ? 'transform' : undefined,
            }}
          >
            {([-2, -1, 0, 1, 2] as const).map((offset) => {
              const slideAsset = assets[index + offset]
              if (!slideAsset) return null
              const isCurrent = offset === 0
              if (!isCurrent && (isDismissing || dismissDy !== 0 || dismissAnim !== null)) return null
              return (
                <div
                  key={isCurrent && slideshow && (slideshowTransition === 'fade' || slideshowTransition === 'zoom') ? `${slideAsset.id}-ss-${ssAnimKey}` : slideAsset.id}
                  className={`absolute inset-0 flex items-center justify-center ${
                    isCurrent && slideshow && slideshowTransition === 'fade'
                      ? 'luma-ss-fade'
                      : isCurrent && slideshow && slideshowTransition === 'zoom'
                        ? 'luma-ss-zoom'
                        : ''
                  }`}
                  style={{
                    transform:
                      offset === 0
                        ? 'translate3d(0, 0, 0)'
                        : `translate3d(calc(${offset * 100}% + ${offset * SLIDE_GAP}px), 0, 0)`,
                  }}
                  onClick={(e) => {
                    if (isCurrent && e.target === e.currentTarget && zoom <= 1 && !didDrag.current) onClose()
                  }}
                >
                  {isCurrent && mode360 ? (
                    <PhotosphereViewer
                      src={currentFileUrl || `/api/assets/${slideAsset.id}/file`}
                      posterSrc={currentThumbUrl}
                      fallbackSrc={
                        slideAsset.kind === 'video'
                          ? `/api/assets/${slideAsset.id}/stream`
                          : `/api/assets/${slideAsset.id}/thumb?size=md`
                      }
                      isDualTrackEAC={slideAsset.origName.toLowerCase().endsWith('.360')}
                      track1Src={
                        slideAsset.origName.toLowerCase().endsWith('.360')
                          ? `/api/assets/${slideAsset.id}/track/1`
                          : undefined
                      }
                      track1FallbackSrc={
                        slideAsset.origName.toLowerCase().endsWith('.360')
                          ? `/api/assets/${slideAsset.id}/stream?track=1`
                          : undefined
                      }
                      kind={slideAsset.kind === 'video' || slideAsset.origName.toLowerCase().endsWith('.360') ? 'video' : 'image'}
                      loopVideo={!(slideshow && !slideshowPaused)}
                      onVideoEnded={() => {
                        if (slideshow && !slideshowPaused) advanceSlideshow()
                      }}
                      uiHidden={uiHidden}
                      onToggleUi={() => setUiHidden((v) => !v)}
                    />
                  ) : slideAsset.kind === 'video' ? (
                    isCurrent ? (
                      <div
                        ref={activeVideoBoxRef}
                        className="relative w-full h-full flex items-center justify-center"
                        style={{ cursor: videoControlsHidden ? 'none' : zoom > 1 ? 'grab' : undefined }}
                        onMouseMove={(e) => {
                          if (Math.hypot(e.clientX - lastVideoMoveRef.current.x, e.clientY - lastVideoMoveRef.current.y) > 4) {
                            lastVideoMoveRef.current = { x: e.clientX, y: e.clientY }
                            wakeVideoControls()
                          }
                        }}
                        onTouchStart={() => wakeVideoControls()}
                        onClick={(e) => {
                          if (e.target === e.currentTarget && zoom <= 1 && !didDrag.current) onClose()
                        }}
                      >
                        {slideAsset.hasThumb && (
                          <img
                            src={currentThumbUrl || `/api/assets/${slideAsset.id}/thumb?size=md`}
                            alt={slideAsset.origName}
                            draggable={false}
                            className="w-full h-full object-contain select-none pointer-events-none"
                            style={{ display: videoReady ? 'none' : undefined }}
                          />
                        )}
                        <video
                          ref={activeVideoRef}
                          key={`${slideAsset.id}-${useHLS ? 'hls' : videoFallback ? 'fb' : 'raw'}-${mode360 ? '360' : '2d'}`}
                          src={
                            useHLS
                              ? undefined
                              : videoFallback
                                ? `/api/assets/${slideAsset.id}/stream`
                                : currentFileUrl || `/api/assets/${slideAsset.id}/file`
                          }
                          preload="auto"
                          controls={!videoControlsHidden}
                          autoPlay
                          playsInline
                          onLoadedData={() => setVideoReady(true)}
                          onCanPlay={() => setVideoReady(true)}
                          onPlay={() => setVideoPlaying(true)}
                          onPlaying={() => {
                            setVideoPlaying(true)
                            if (directStallTimerRef.current !== null) {
                              window.clearTimeout(directStallTimerRef.current)
                              directStallTimerRef.current = null
                            }
                          }}
                          onWaiting={(e) => {
                            // The second direct /file playback starts buffering, switch immediately to lower-bitrate HLS ABR.
                            if (!useHLS && !hlsDisabled && !mode360 && !playLive && slideAsset.durationSec >= 2) {
                              const v = e.currentTarget
                              if (v.paused || v.ended) return
                              if (directStallTimerRef.current !== null) {
                                window.clearTimeout(directStallTimerRef.current)
                                directStallTimerRef.current = null
                              }
                              if (v.currentTime > 0.15) {
                                resumeTimeRef.current = v.currentTime || 0
                                setForceHLS(true)
                              } else {
                                directStallTimerRef.current = window.setTimeout(() => {
                                  directStallTimerRef.current = null
                                  if (!v.paused && !v.ended && v.readyState < 3) {
                                    resumeTimeRef.current = v.currentTime || 0
                                    setForceHLS(true)
                                  }
                                }, 800)
                              }
                            }
                          }}
                          onPause={() => {
                            setVideoPlaying(false)
                            setVideoControlsHidden(false)
                          }}
                          onClick={(e) => {
                            if (didDrag.current) return
                            const rect = e.currentTarget.getBoundingClientRect()
                            const y = e.clientY - rect.top
                            if (!videoControlsHidden && y >= rect.height - 56) return
                            if (
                              zoom <= 1 &&
                              isClickOutsideRenderedMedia(e, e.currentTarget.videoWidth || slideAsset.width, e.currentTarget.videoHeight || slideAsset.height, videoControlsHidden ? 0 : 56)
                            ) {
                              e.preventDefault()
                              onClose()
                            } else if (videoControlsHidden) {
                              wakeVideoControls()
                            } else {
                              setUiHidden((v) => !v)
                            }
                          }}
                          onEnded={() => {
                            setVideoPlaying(false)
                            setVideoControlsHidden(false)
                            if (slideshow && !slideshowPaused) advanceSlideshow()
                          }}
                          onError={() => {
                            if (useHLS) setHlsDisabled(true)
                            else if (!videoFallback) setVideoFallback(true)
                          }}
                          className="absolute inset-0 w-full h-full object-contain outline-none"
                          style={{
                            opacity: videoReady || !slideAsset.hasThumb ? 1 : 0,
                          }}
                        />
                        <canvas
                          ref={videoZoomCanvasRef}
                          className="absolute inset-0 w-full h-full pointer-events-none z-[5]"
                          style={{ display: 'none' }}
                        />
                      </div>
                    ) : slideAsset.hasThumb ? (
                      <img
                        src={
                          (isVault
                            ? getVaultRamSync(`/api/assets/${slideAsset.id}/thumb?size=md&v=1`)
                            : getCachedSync(`/api/assets/${slideAsset.id}/thumb?size=md&v=1`)) ||
                          `/api/assets/${slideAsset.id}/thumb?size=md&v=1`
                        }
                        alt={slideAsset.origName}
                        decoding={Math.abs(offset) <= 1 ? 'sync' : 'async'}
                        className="w-full h-full object-contain select-none pointer-events-none"
                      />
                    ) : (
                      <video
                        src={`/api/assets/${slideAsset.id}/file`}
                        preload="metadata"
                        muted
                        playsInline
                        className="w-full h-full object-contain outline-none pointer-events-none"
                      />
                    )
                  ) : isCurrent && playLive && slideAsset.liveVideoId ? (
                    <div
                      className="relative w-full h-full flex items-center justify-center"
                      onClick={(e) => {
                        if (e.target === e.currentTarget && zoom <= 1 && !didDrag.current) onClose()
                      }}
                    >
                      <img
                        src={`/api/assets/${slideAsset.id}/file`}
                        alt={slideAsset.origName}
                        className="w-full h-full object-contain select-none pointer-events-none"
                        style={{ display: videoReady ? 'none' : undefined }}
                      />
                      <video
                        ref={activeVideoRef}
                        key={slideAsset.liveVideoId}
                        src={`/api/assets/${slideAsset.liveVideoId}/file`}
                        preload="auto"
                        autoPlay
                        loop
                        playsInline
                        onClick={(e) => {
                          if (
                            zoom <= 1 &&
                            !didDrag.current &&
                            isClickOutsideRenderedMedia(e, e.currentTarget.videoWidth || slideAsset.width, e.currentTarget.videoHeight || slideAsset.height)
                          ) {
                            onClose()
                          } else {
                            setPlayLive(false)
                          }
                        }}
                        className="absolute inset-0 w-full h-full object-contain outline-none cursor-pointer"
                        style={{
                          opacity: videoReady ? 1 : 0,
                        }}
                      />
                    </div>
                  ) : (
                    <div
                      className="relative w-full h-full flex items-center justify-center"
                      onClick={(e) => {
                        if (isCurrent && e.target === e.currentTarget && zoom <= 1 && !didDrag.current) onClose()
                      }}
                    >
                      {isCurrent && !imgLoaded && !imgFallback && currentThumbUrl && (
                        <img
                          ref={activeThumbRef}
                          key={`thumb-${slideAsset.id}`}
                          src={currentThumbUrl}
                          alt={slideAsset.origName}
                          draggable={false}
                          className="absolute inset-0 w-full h-full object-contain select-none pointer-events-none"
                          style={{
                            transform: zoom !== 1 ? `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` : 'none',
                            transition:
                              dragOrigin.current || pinchOrigin.current || touchPanOrigin.current || panCoastRaf.current !== null
                                ? 'none'
                                : springingRef.current
                                  ? 'transform 280ms cubic-bezier(0.22, 1, 0.36, 1)'
                                  : 'transform 140ms ease-out',
                          }}
                        />
                      )}
                      <img
                        ref={isCurrent ? activeImgRef : undefined}
                        key={isCurrent ? `${slideAsset.id}-${imgFallback ? 'fb' : 'raw'}` : `adj-${slideAsset.id}`}
                        src={
                          isCurrent
                            ? imgFallback
                              ? currentThumbUrl || `/api/assets/${slideAsset.id}/thumb?size=md`
                              : currentFileUrl || `/api/assets/${slideAsset.id}/file`
                            : (isVault
                                ? getVaultRamSync(`/api/assets/${slideAsset.id}/thumb?size=md&v=${slideAsset.hasThumb ? 1 : 0}`)
                                : getCachedSync(`/api/assets/${slideAsset.id}/thumb?size=md&v=${slideAsset.hasThumb ? 1 : 0}`)) ||
                              `/api/assets/${slideAsset.id}/thumb?size=md&v=${slideAsset.hasThumb ? 1 : 0}`
                        }
                        alt={slideAsset.origName}
                        draggable={false}
                        onDragStart={(e) => e.preventDefault()}
                        onContextMenu={(e) => e.preventDefault()}
                        decoding={Math.abs(offset) <= 1 ? 'sync' : 'async'}
                        fetchPriority={isCurrent ? 'high' : Math.abs(offset) === 1 ? 'high' : 'low'}
                        onLoad={() => {
                          if (isCurrent) setLoadedAssetId(slideAsset.id)
                        }}
                        onClick={(e) => {
                          if (didDrag.current) return
                          if (
                            isCurrent &&
                            zoom <= 1 &&
                            isClickOutsideRenderedMedia(e, e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)
                          ) {
                            onClose()
                          } else if (isCurrent) {
                            setUiHidden((v) => !v)
                          }
                        }}
                        onError={() => {
                          if (isCurrent && !imgFallback) setImgFallback(true)
                        }}
                        className="w-full h-full object-contain select-none"
                        style={
                          isCurrent
                            ? {
                                transform: zoom !== 1 ? `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` : 'none',
                                cursor: zoom > 1 ? 'grab' : 'pointer',
                                opacity: imgLoaded || imgFallback || !currentThumbUrl ? 1 : 0,
                                WebkitTouchCallout: 'none',
                                WebkitUserSelect: 'none',
                                touchAction: 'none',
                                transition:
                                  dragOrigin.current || pinchOrigin.current || touchPanOrigin.current || panCoastRaf.current !== null
                                    ? 'none'
                                    : springingRef.current
                                      ? 'transform 280ms cubic-bezier(0.22, 1, 0.36, 1)'
                                      : 'transform 140ms ease-out',
                              }
                            : { cursor: 'pointer', WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }
                        }
                      />
                      {isCurrent && slideAsset.liveVideoId && (
                        <button
                          onClick={() => setPlayLive(true)}
                          className="btn-plain btn-accent absolute top-3 left-3 text-xs tracking-wider"
                        >
                          ▶ LIVE
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {index < assets.length - 1 && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                const cur = flushPendingAnimation()
                if (cur < assets.length - 1) animateTo(cur + 1, cur)
              }}
              className="btn-plain hidden sm:flex absolute right-2 z-10 p-2"
              style={{
                opacity: uiFadeOpacity,
                pointerEvents: uiHidden || dismissAnim?.closing ? 'none' : 'auto',
                transition: dismissAnim ? `opacity ${dismissAnim.ms}ms ease-out` : 'opacity 200ms ease',
              }}
            >
              <ChevronRight className="w-6 h-6" />
            </button>
          )}
        </div>

        {/* Full Metadata & Tags Drawer (full-screen sheet on mobile, side panel on desktop) */}
        {showInfo && (
          <aside
            onTouchStart={(e) => e.stopPropagation()}
            onTouchMove={(e) => e.stopPropagation()}
            onTouchEnd={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className="glass-strong px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1rem,env(safe-area-inset-top))] sm:p-5 w-full sm:w-88 shrink-0 overflow-y-auto space-y-5 fixed inset-0 sm:static z-[60] sm:z-20"
            style={{ background: 'var(--canvas-bg)' }}
          >
            <div
              className="sticky top-0 z-10 flex items-center justify-between py-2 border-b sm:border-b-0 sm:py-0"
              style={{ borderColor: 'var(--glass-border)', background: 'var(--canvas-bg)' }}
            >
              <h3 className="text-sm font-semibold">Details</h3>
              <button
                type="button"
                onClick={() => setShowInfo(false)}
                className="btn-plain sm:hidden px-2 py-1.5 inline-flex items-center gap-1 text-xs min-h-[40px]"
                aria-label="Close details"
              >
                <span>Done</span>
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Clean Summary */}
            <div className="space-y-2 text-xs">
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Date Created</span>
                <span>{new Date(asset.takenAt).toLocaleString()}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Date Added</span>
                <span>{new Date(asset.createdAt).toLocaleString()}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>Size</span>
                <span>{formatBytes(asset.sizeBytes)}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: 'var(--text-secondary)' }}>MIME Type</span>
                <span className="font-mono text-[11px]">{asset.mime}</span>
              </div>
              {asset.width > 0 && (
                <div className="flex justify-between gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Resolution</span>
                  <span>
                    {asset.width} × {asset.height}
                  </span>
                </div>
              )}
              {asset.durationSec > 0 && (
                <div className="flex justify-between gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Duration</span>
                  <span>{formatDuration(asset.durationSec)}</span>
                </div>
              )}
              {asset.cameraModel && (
                <div className="flex justify-between gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Camera</span>
                  <span className="text-right truncate">{asset.cameraModel}</span>
                </div>
              )}
              {Boolean(asset.exif?.videoCodec) && (
                <div className="flex justify-between gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Codec</span>
                  <span className="font-mono text-[11px]">
                    {String(asset.exif.videoCodec)}
                    {asset.exif.audioCodec ? ` / ${String(asset.exif.audioCodec)}` : ''}
                  </span>
                </div>
              )}
              {Boolean(asset.exif?.aperture || asset.exif?.iso || asset.exif?.shutter) && (
                <div className="glass px-3 py-2 flex flex-wrap gap-2 text-[11px]">
                  {Boolean(asset.exif.focalLength) && <span>{String(asset.exif.focalLength)}</span>}
                  {Boolean(asset.exif.aperture) && <span>{String(asset.exif.aperture)}</span>}
                  {Boolean(asset.exif.shutter) && <span>{String(asset.exif.shutter)}</span>}
                  {Boolean(asset.exif.iso) && <span>ISO {String(asset.exif.iso)}</span>}
                </div>
              )}
              {asset.sha256 && (
                <div className="space-y-0.5 pt-1">
                  <div style={{ color: 'var(--text-secondary)' }}>SHA-256</div>
                  <div className="font-mono text-[10px] break-all opacity-80">{asset.sha256}</div>
                </div>
              )}
              {asset.storagePath && (
                <div className="space-y-0.5 pt-1">
                  <div style={{ color: 'var(--text-secondary)' }}>Storage Path</div>
                  <div className="font-mono text-[10px] break-all opacity-80">{asset.storagePath}</div>
                </div>
              )}
            </div>

            {/* Expandable All Metadata Table */}
            {metaEntries.length > 0 && (
              <div className="pt-2 border-t space-y-2" style={{ borderColor: 'var(--glass-border)' }}>
                <button
                  onClick={() => setShowAllMeta((v) => !v)}
                  className="btn-plain w-full flex items-center justify-between text-xs py-1"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <span className="font-medium">All Metadata ({metaEntries.length})</span>
                  {showAllMeta ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>
                {showAllMeta && (
                  <div className="divide-y text-[11px] max-h-56 overflow-y-auto" style={{ borderColor: 'var(--glass-border)' }}>
                    {metaEntries.map(([k, v]) => (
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

            {/* Tags Editor */}
            <div className="space-y-2.5 pt-2 border-t" style={{ borderColor: 'var(--glass-border)' }}>
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Tag className="w-3.5 h-3.5" />
                <span>Tags</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {(asset.tags || []).map((t) => (
                  <span key={t} className="inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    #{t}
                    <button onClick={() => removeTag(t)} className="btn-plain text-xs">
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <form onSubmit={addTag} className="flex items-center gap-2.5">
                <input
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  placeholder="Add tag..."
                  className="glass-input flex-1 px-3 py-1.5 text-xs outline-none"
                />
                <button type="submit" className="btn-plain btn-accent py-1 text-xs">
                  Add
                </button>
              </form>
            </div>
          </aside>
        )}
      </div>

      {/* Mobile Bottom Action Bar (fades out/in with UI toggle or vertical dismiss) */}
      <div
        className="flex sm:hidden glass-strong absolute bottom-0 inset-x-0 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] items-center justify-around z-20"
        style={{
          opacity: uiFadeOpacity,
          pointerEvents: uiHidden || dismissAnim?.closing ? 'none' : 'auto',
          transition: dismissAnim ? `opacity ${dismissAnim.ms}ms ease-out` : 'opacity 200ms ease',
        }}
      >
        <button
          onClick={() => {
            if (slideshow) {
              setSlideshow(false)
              setSlideshowPaused(false)
            } else {
              visitedSlidesRef.current = new Set([index])
              setSlideshow(true)
              setSlideshowPaused(false)
              setUiHidden(true)
            }
          }}
          title={slideshow ? 'Stop Slideshow' : 'Start Slideshow'}
          className={`btn-plain p-1 ${slideshow ? 'btn-accent' : ''}`}
        >
          {slideshow && !slideshowPaused ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5" />}
        </button>
        <button
          onClick={() => {
            applyImgTransform(1, 0, 0, false)
            syncZoomPanState()
            setPlayLive(false)
            setMode360((v) => !v)
          }}
          title="Toggle 360° Photosphere"
          className={`btn-plain p-1 inline-flex items-center gap-1 text-xs ${mode360 ? 'btn-accent' : ''}`}
        >
          <Globe className="w-5 h-5" />
          <span className="text-[11px] font-medium">{mode360 ? '2D' : '360°'}</span>
        </button>
        <button onClick={toggleFavorite} title="Favorite" className="btn-plain p-1">
          <Heart className="w-5 h-5" fill={asset.isFavorite ? '#fb7185' : 'none'} color={asset.isFavorite ? '#fb7185' : 'currentColor'} />
        </button>
        <button onClick={() => setShowAlbums((v) => !v)} title="Add to Album" className="btn-plain p-1">
          <FolderPlus className="w-5 h-5" />
        </button>
        <a href={`/api/assets/${asset.id}/file?download=1`} title="Download" className="btn-plain p-1 inline-flex">
          <Download className="w-5 h-5" />
        </a>
        <button onClick={deleteAsset} title="Trash" className="btn-plain btn-danger p-1">
          <Trash2 className="w-5 h-5" />
        </button>
      </div>
    </div>
  )
}
