import { useEffect, useRef, useState } from 'react'
import { Pause, Play, RotateCw, Volume2, VolumeX } from 'lucide-react'
import { api, formatDuration } from '../api'

interface Props {
  src: string
  posterSrc?: string
  fallbackSrc?: string
  track1Src?: string
  track1FallbackSrc?: string
  isDualTrackEAC?: boolean
  kind: 'image' | 'video'
  loopVideo?: boolean
  onVideoEnded?: () => void
  uiHidden?: boolean
  onToggleUi?: () => void
}

const VERT_SRC = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`

const FRAG_SRC = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform sampler2D uTex1;
uniform float uYaw;
uniform float uPitch;
uniform float uFov;
uniform float uAspect;
uniform int uMode;       // 0 = equirectangular, 1 = GoPro MAX dual-track EAC
uniform int uEacLayout;  // 0 = 000313 (strip 90 CW), 1 = 000111 (Bottom/Top 180 flip), 2 = 000131 (strip 90 CCW), 3 = 000000 (upright)
uniform float uTexAspect;
const float PI = 3.14159265359;

float eac(float t) {
  return clamp(0.5 + (2.0 / PI) * atan(t), 0.0005, 0.9995);
}

void main() {
  vec2 ndc = vUv * 2.0 - 1.0;
  float tanHalf = tan(radians(uFov) * 0.5);
  vec3 d = normalize(vec3(ndc.x * uAspect * tanHalf, ndc.y * tanHalf, -1.0));

  float cp = cos(uPitch);
  float sp = sin(uPitch);
  d = vec3(d.x, d.y * cp - d.z * sp, d.y * sp + d.z * cp);

  float cy = cos(uYaw);
  float sy = sin(uYaw);
  d = vec3(d.x * cy + d.z * sy, d.y, -d.x * sy + d.z * cy);

  if (uMode == 1) {
    // GoPro MAX Dual-Track EAC:
    // Track 0 (uTex):  [Left (-X), Front (-Z), Right (+X)] upright
    // Track 1 (uTex1): [Bottom (-Y), Back (+Z), Top (+Y)] rotated 90 deg CW
    // Dynamic overlap margin: W = 3*H + 2*overlap => f = H/W, gap = (1 - 3*f)/2
    float f = clamp(1.0 / max(uTexAspect, 3.0), 0.25, 0.3333333);
    float gap = max(0.0, (1.0 - 3.0 * f) * 0.5);
    vec3 a = abs(d);

    if (a.z >= a.x && a.z >= a.y) {
      if (d.z < 0.0) {
        // Front (-Z) on Track 0, face 1
        float u = (f + gap) + eac(d.x / (-d.z)) * f;
        float v = eac(-d.y / (-d.z));
        gl_FragColor = texture2D(uTex, vec2(u, v));
      } else {
        // Back (+Z) on Track 1, face 1
        float u;
        float v;
        if (uEacLayout == 2) {
          // 90 deg CCW
          u = (f + gap) + eac(-d.y / d.z) * f;
          v = eac(d.x / d.z);
        } else if (uEacLayout == 3) {
          // Upright (0 deg)
          u = (f + gap) + eac(-d.x / d.z) * f;
          v = eac(-d.y / d.z);
        } else {
          // 90 deg CW (modes 0 & 1)
          u = (f + gap) + eac(d.y / d.z) * f;
          v = eac(-d.x / d.z);
        }
        gl_FragColor = texture2D(uTex1, vec2(u, v));
      }
    } else if (a.x >= a.y) {
      if (d.x < 0.0) {
        // Left (-X) on Track 0, face 0
        float u = eac(-d.z / (-d.x)) * f;
        float v = eac(-d.y / (-d.x));
        gl_FragColor = texture2D(uTex, vec2(u, v));
      } else {
        // Right (+X) on Track 0, face 2
        float u = (1.0 - f) + eac(d.z / d.x) * f;
        float v = eac(-d.y / d.x);
        gl_FragColor = texture2D(uTex, vec2(u, v));
      }
    } else {
      if (d.y < 0.0) {
        // Bottom (-Y) on Track 1, face 0
        float u;
        float v;
        if (uEacLayout == 1) {
          // 90 CW from Front-at-top (180 deg flip from mode 0)
          u = eac(-d.z / (-d.y)) * f;
          v = eac(d.x / (-d.y));
        } else if (uEacLayout == 2) {
          // 90 CCW strip (Top/Bottom swapped or rotated 180)
          u = eac(-d.z / (-d.y)) * f;
          v = eac(d.x / (-d.y));
        } else if (uEacLayout == 3) {
          // Upright
          u = eac(d.x / (-d.y)) * f;
          v = eac(d.z / (-d.y));
        } else {
          // Mode 0: strip 90 CW
          u = eac(d.z / (-d.y)) * f;
          v = eac(-d.x / (-d.y));
        }
        gl_FragColor = texture2D(uTex1, vec2(u, v));
      } else {
        // Top (+Y) on Track 1, face 2
        float u;
        float v;
        if (uEacLayout == 1 || uEacLayout == 2) {
          u = (1.0 - f) + eac(d.z / d.y) * f;
          v = eac(d.x / d.y);
        } else if (uEacLayout == 3) {
          // Upright
          u = (1.0 - f) + eac(d.x / d.y) * f;
          v = eac(-d.z / d.y);
        } else {
          // Mode 0: strip 90 CW
          u = (1.0 - f) + eac(-d.z / d.y) * f;
          v = eac(-d.x / d.y);
        }
        gl_FragColor = texture2D(uTex1, vec2(u, v));
      }
    }
    return;
  }

  float lon = atan(d.x, -d.z);
  float lat = asin(clamp(d.y, -1.0, 1.0));
  vec2 uv = vec2(fract(lon / (2.0 * PI) + 0.5), clamp(0.5 - lat / PI, 0.001, 0.999));
  gl_FragColor = texture2D(uTex, uv);
}
`

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const s = gl.createShader(type)
  if (!s) return null
  gl.shaderSource(s, src)
  gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    gl.deleteShader(s)
    return null
  }
  return s
}

function makeTexture(gl: WebGLRenderingContext): WebGLTexture | null {
  const tex = gl.createTexture()
  if (!tex) return null
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([18, 18, 20, 255]))
  return tex
}

export function PhotosphereViewer({
  src,
  posterSrc,
  fallbackSrc,
  track1Src,
  track1FallbackSrc,
  isDualTrackEAC,
  kind,
  loopVideo = true,
  onVideoEnded,
  uiHidden,
  onToggleUi,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const video1Ref = useRef<HTMLVideoElement | null>(null)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(true)
  const [muted, setMuted] = useState(false)
  const [curTime, setCurTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [eacLayout, setEacLayout] = useState<number>(() => {
    const saved = Number(localStorage.getItem('luma_eac_layout') || '0')
    return Number.isFinite(saved) && saved >= 0 && saved <= 3 ? saved : 0
  })
  const eacLayoutRef = useRef(eacLayout)
  eacLayoutRef.current = eacLayout

  // Camera state in refs for zero-React-render 60/120Hz panning
  const camRef = useRef({ yaw: 0, pitch: 0, fov: 75, vYaw: 0, vPitch: 0 })
  const dragRef = useRef<{ x: number; y: number; lastX: number; lastY: number; lastT: number; moved: boolean } | null>(null)
  const pinchRef = useRef<{ dist: number; fov: number } | null>(null)
  const needsDrawRef = useRef(true)

  useEffect(() => {
    setReady(false)
    setError(null)
    camRef.current = { yaw: 0, pitch: 0, fov: 75, vYaw: 0, vPitch: 0 }
    needsDrawRef.current = true

    const canvas = canvasRef.current
    if (!canvas) return
    const gl = canvas.getContext('webgl', { antialias: true, alpha: false })
    if (!gl) {
      setError('WebGL is not supported on this device.')
      return
    }

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC)
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC)
    const prog = gl.createProgram()
    if (!vs || !fs || !prog) {
      setError('Failed to initialize 360° renderer.')
      return
    }
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    gl.useProgram(prog)

    const buf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    const aPos = gl.getAttribLocation(prog, 'aPos')
    gl.enableVertexAttribArray(aPos)
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)

    const tex0 = makeTexture(gl)
    const tex1 = makeTexture(gl)

    const uTex = gl.getUniformLocation(prog, 'uTex')
    const uTex1 = gl.getUniformLocation(prog, 'uTex1')
    const uYaw = gl.getUniformLocation(prog, 'uYaw')
    const uPitch = gl.getUniformLocation(prog, 'uPitch')
    const uFov = gl.getUniformLocation(prog, 'uFov')
    const uAspect = gl.getUniformLocation(prog, 'uAspect')
    const uMode = gl.getUniformLocation(prog, 'uMode')
    const uEacLayout = gl.getUniformLocation(prog, 'uEacLayout')
    const uTexAspect = gl.getUniformLocation(prog, 'uTexAspect')

    gl.uniform1i(uTex, 0)
    gl.uniform1i(uTex1, 1)

    let alive = true
    let textureLoaded = false
    let dualActive = Boolean(isDualTrackEAC && kind === 'video' && track1Src)
    let videoEl: HTMLVideoElement | null = null
    let video1El: HTMLVideoElement | null = null
    let triedFallback = false
    let triedTrack1Fallback = false

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const w = Math.max(1, Math.floor(canvas.clientWidth * dpr))
      const h = Math.max(1, Math.floor(canvas.clientHeight * dpr))
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
        gl.viewport(0, 0, w, h)
        needsDrawRef.current = true
      }
    }
    resize()
    window.addEventListener('resize', resize)

    if (kind === 'image') {
      let fullLoaded = false
      if (posterSrc) {
        const poster = new Image()
        poster.crossOrigin = 'anonymous'
        poster.onload = () => {
          if (!alive || fullLoaded) return
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, tex0)
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, poster)
          textureLoaded = true
          needsDrawRef.current = true
          setReady(true)
        }
        poster.src = posterSrc
      }
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => {
        if (!alive) return
        fullLoaded = true
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, tex0)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
        textureLoaded = true
        needsDrawRef.current = true
        setReady(true)
      }
      img.onerror = () => {
        if (!alive) return
        if (!triedFallback && fallbackSrc) {
          triedFallback = true
          img.src = fallbackSrc
        } else {
          setError('Failed to load 360° image.')
        }
      }
      img.src = src
    } else {
      const v = document.createElement('video')
      v.crossOrigin = 'anonymous'
      v.playsInline = true
      v.loop = loopVideo
      v.muted = false
      v.preload = 'auto'
      v.src = src
      videoEl = v
      videoRef.current = v

      if (dualActive && track1Src) {
        const v1 = document.createElement('video')
        v1.crossOrigin = 'anonymous'
        v1.playsInline = true
        v1.loop = true
        v1.muted = true
        v1.preload = 'auto'
        v1.src = track1Src
        video1El = v1
        video1Ref.current = v1

        v1.addEventListener('error', () => {
          if (!alive) return
          if (!triedTrack1Fallback && track1FallbackSrc) {
            triedTrack1Fallback = true
            v1.src = track1FallbackSrc
            v1.load()
            if (!v.paused) v1.play().catch(() => {})
          } else {
            // Fall back to single-track equirectangular if second track does not exist
            dualActive = false
          }
        })
      }

      const onMeta = () => {
        if (!alive) return
        setDuration(Number.isFinite(v.duration) ? v.duration : 0)
      }
      const onTime = () => {
        if (!alive) return
        setCurTime(v.currentTime)
      }
      const onPlay = () => {
        if (!alive) return
        setPlaying(true)
        if (video1El) {
          if (Math.abs(video1El.currentTime - v.currentTime) > 0.12) {
            video1El.currentTime = v.currentTime
          }
          video1El.play().catch(() => {})
        }
      }
      const onPause = () => {
        if (!alive) return
        setPlaying(false)
        video1El?.pause()
      }
      const onSeeked = () => {
        if (video1El) {
          video1El.currentTime = v.currentTime
        }
        needsDrawRef.current = true
      }
      const onErr = () => {
        if (!alive) return
        if (!triedFallback && fallbackSrc) {
          triedFallback = true
          v.src = fallbackSrc
          v.load()
          v.play().catch(() => {})
        } else {
          setError('Failed to load 360° video.')
        }
      }
      v.addEventListener('loadedmetadata', onMeta)
      v.addEventListener('timeupdate', onTime)
      v.addEventListener('play', onPlay)
      v.addEventListener('pause', onPause)
      v.addEventListener('seeked', onSeeked)
      v.addEventListener('ended', () => {
        if (alive && !loopVideo) onVideoEnded?.()
      })
      v.addEventListener('error', onErr)

      v.play().catch(() => {
        v.muted = true
        setMuted(true)
        v.play().catch(() => setPlaying(false))
      })
      if (video1El) {
        video1El.play().catch(() => {})
      }
    }

    let rafId = 0
    let lastT = performance.now()
    const MAX_PITCH = (85 * Math.PI) / 180

    const loop = (now: number) => {
      if (!alive) return
      const dt = Math.min(32, Math.max(1, now - lastT))
      lastT = now
      const cam = camRef.current

      if (!dragRef.current && (Math.abs(cam.vYaw) > 0.00005 || Math.abs(cam.vPitch) > 0.00005)) {
        cam.yaw += cam.vYaw * dt
        cam.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, cam.pitch + cam.vPitch * dt))
        const decay = Math.pow(0.92, dt / 16.67)
        cam.vYaw *= decay
        cam.vPitch *= decay
        needsDrawRef.current = true
      }

      if (videoEl && videoEl.readyState >= 2) {
        // Keep Track 1 synced with Track 0 for GoPro MAX .360 files
        if (dualActive && video1El && video1El.readyState >= 2) {
          if (!videoEl.paused && video1El.paused) {
            video1El.play().catch(() => {})
          }
          if (Math.abs(video1El.currentTime - videoEl.currentTime) > 0.12) {
            video1El.currentTime = videoEl.currentTime
          }
        }
        if (!textureLoaded && (!dualActive || (video1El && video1El.readyState >= 2))) {
          textureLoaded = true
          setReady(true)
        }
        if (!videoEl.paused || needsDrawRef.current) {
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, tex0)
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoEl)
          if (dualActive && video1El && video1El.readyState >= 2) {
            gl.activeTexture(gl.TEXTURE1)
            gl.bindTexture(gl.TEXTURE_2D, tex1)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video1El)
          }
          needsDrawRef.current = true
        }
      }

      if (needsDrawRef.current && textureLoaded) {
        resize()
        needsDrawRef.current = false
        const texAspect =
          videoEl && videoEl.videoWidth > 0 && videoEl.videoHeight > 0
            ? videoEl.videoWidth / videoEl.videoHeight
            : 3.0476
        gl.uniform1f(uYaw, cam.yaw)
        gl.uniform1f(uPitch, cam.pitch)
        gl.uniform1f(uFov, cam.fov)
        gl.uniform1f(uAspect, canvas.width / Math.max(1, canvas.height))
        gl.uniform1i(uMode, dualActive ? 1 : 0)
        gl.uniform1i(uEacLayout, eacLayoutRef.current)
        gl.uniform1f(uTexAspect, texAspect)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      }

      rafId = requestAnimationFrame(loop)
    }
    rafId = requestAnimationFrame(loop)

    return () => {
      alive = false
      cancelAnimationFrame(rafId)
      window.removeEventListener('resize', resize)
      for (const ve of [videoEl, video1El]) {
        if (ve) {
          ve.pause()
          ve.removeAttribute('src')
          ve.load()
        }
      }
      videoRef.current = null
      video1Ref.current = null
      if (tex0) gl.deleteTexture(tex0)
      if (tex1) gl.deleteTexture(tex1)
      gl.deleteBuffer(buf)
      gl.deleteProgram(prog)
      gl.deleteShader(vs)
      gl.deleteShader(fs)
    }
  }, [src, fallbackSrc, track1Src, track1FallbackSrc, isDualTrackEAC, kind])

  const MAX_PITCH = (85 * Math.PI) / 180

  function applyDelta(dx: number, dy: number, dt: number) {
    const cam = camRef.current
    const scale = ((cam.fov / 75) * Math.PI) / Math.max(320, window.innerWidth)
    // Inverted drag controls: dragging moves the view in the opposite direction
    const dYaw = dx * scale * 1.35
    const dPitch = dy * scale * 1.35
    cam.yaw += dYaw
    cam.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, cam.pitch + dPitch))
    if (dt > 0) {
      cam.vYaw = dYaw / dt
      cam.vPitch = dPitch / dt
    }
    needsDrawRef.current = true
  }

  return (
    <div
      className="relative w-full h-full select-none touch-none overflow-hidden"
      onMouseDown={(e) => {
        e.stopPropagation()
        camRef.current.vYaw = 0
        camRef.current.vPitch = 0
        dragRef.current = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, lastT: performance.now(), moved: false }
      }}
      onMouseMove={(e) => {
        if (!dragRef.current) return
        e.stopPropagation()
        const now = performance.now()
        const dx = e.clientX - dragRef.current.lastX
        const dy = e.clientY - dragRef.current.lastY
        if (Math.hypot(e.clientX - dragRef.current.x, e.clientY - dragRef.current.y) > 4) {
          dragRef.current.moved = true
        }
        applyDelta(dx, dy, Math.max(4, now - dragRef.current.lastT))
        dragRef.current.lastX = e.clientX
        dragRef.current.lastY = e.clientY
        dragRef.current.lastT = now
      }}
      onMouseUp={(e) => {
        if (!dragRef.current) return
        e.stopPropagation()
        const wasMoved = dragRef.current.moved
        dragRef.current = null
        if (!wasMoved) onToggleUi?.()
      }}
      onMouseLeave={() => {
        dragRef.current = null
      }}
      onWheel={(e) => {
        e.stopPropagation()
        camRef.current.fov = Math.max(35, Math.min(105, camRef.current.fov + (e.deltaY > 0 ? 4 : -4)))
        needsDrawRef.current = true
      }}
      onTouchStart={(e) => {
        e.stopPropagation()
        camRef.current.vYaw = 0
        camRef.current.vPitch = 0
        if (e.touches.length === 2) {
          const dist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY)
          pinchRef.current = { dist: Math.max(1, dist), fov: camRef.current.fov }
          dragRef.current = null
          return
        }
        if (e.touches.length === 1) {
          const t = e.touches[0]
          dragRef.current = { x: t.clientX, y: t.clientY, lastX: t.clientX, lastY: t.clientY, lastT: performance.now(), moved: false }
        }
      }}
      onTouchMove={(e) => {
        e.stopPropagation()
        if (e.touches.length === 2 && pinchRef.current) {
          const dist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY)
          const ratio = pinchRef.current.dist / Math.max(1, dist)
          camRef.current.fov = Math.max(35, Math.min(105, pinchRef.current.fov * ratio))
          needsDrawRef.current = true
          return
        }
        if (e.touches.length === 1 && dragRef.current) {
          const t = e.touches[0]
          const now = performance.now()
          const dx = t.clientX - dragRef.current.lastX
          const dy = t.clientY - dragRef.current.lastY
          if (Math.hypot(t.clientX - dragRef.current.x, t.clientY - dragRef.current.y) > 4) {
            dragRef.current.moved = true
          }
          applyDelta(dx, dy, Math.max(4, now - dragRef.current.lastT))
          dragRef.current.lastX = t.clientX
          dragRef.current.lastY = t.clientY
          dragRef.current.lastT = now
        }
      }}
      onTouchEnd={(e) => {
        e.stopPropagation()
        if (pinchRef.current && e.touches.length < 2) {
          pinchRef.current = null
          return
        }
        if (dragRef.current && e.touches.length === 0) {
          const wasMoved = dragRef.current.moved
          dragRef.current = null
          if (!wasMoved) onToggleUi?.()
        }
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => {
        e.stopPropagation()
        camRef.current.fov = 75
        camRef.current.pitch = 0
        needsDrawRef.current = true
      }}
    >
      <canvas ref={canvasRef} className="w-full h-full block cursor-grab active:cursor-grabbing" />

      {!ready && !error && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none text-xs text-white/75">
          {isDualTrackEAC ? 'Loading 360° dual-track view…' : 'Loading 360° view…'}
        </div>
      )}

      {error && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none text-xs text-rose-400">
          {error}
        </div>
      )}

      {/* 360° Video Playback Controls */}
      {kind === 'video' && (
        <div
          className="absolute bottom-16 sm:bottom-5 left-1/2 -translate-x-1/2 z-30 glass-strong px-3.5 py-2 flex items-center gap-3 w-[min(92vw,420px)]"
          style={{
            opacity: uiHidden ? 0 : 1,
            pointerEvents: uiHidden ? 'none' : 'auto',
            transition: 'opacity 200ms ease',
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              const v = videoRef.current
              if (!v) return
              if (v.paused) v.play().catch(() => {})
              else v.pause()
            }}
            className="btn-plain p-1 shrink-0"
            title={playing ? 'Pause' : 'Play'}
          >
            {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
          </button>
          <input
            type="range"
            min={0}
            max={duration || 1}
            step={0.1}
            value={Math.min(curTime, duration || 1)}
            onChange={(e) => {
              const v = videoRef.current
              if (!v) return
              const t = Number(e.target.value)
              v.currentTime = t
              if (video1Ref.current) video1Ref.current.currentTime = t
              setCurTime(t)
              needsDrawRef.current = true
            }}
            className="flex-1 accent-white h-1 cursor-pointer"
          />
          <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--text-secondary)' }}>
            {formatDuration(curTime)} / {formatDuration(duration)}
          </span>
          <button
            type="button"
            onClick={() => {
              const v = videoRef.current
              if (!v) return
              v.muted = !v.muted
              setMuted(v.muted)
            }}
            className="btn-plain p-1 shrink-0"
            title={muted ? 'Unmute' : 'Mute'}
          >
            {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          </button>
          {isDualTrackEAC && (
            <button
              type="button"
              onClick={() => {
                const next = (eacLayout + 1) % 4
                setEacLayout(next)
                localStorage.setItem('luma_eac_layout', String(next))
                void api.patchSettings({ eacLayout: next }).catch(() => {})
                needsDrawRef.current = true
              }}
              className="btn-plain px-1.5 py-0.5 text-[11px] font-mono inline-flex items-center gap-1 shrink-0"
              title="Cycle 360° tile orientation"
            >
              <RotateCw className="w-3.5 h-3.5" />
              <span>{eacLayout + 1}/4</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}
