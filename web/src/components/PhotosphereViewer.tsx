import { useEffect, useRef, useState } from 'react'
import { Pause, Play, Volume2, VolumeX } from 'lucide-react'
import { formatDuration } from '../api'

interface Props {
  src: string
  fallbackSrc?: string
  kind: 'image' | 'video'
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
uniform float uYaw;
uniform float uPitch;
uniform float uFov;
uniform float uAspect;
const float PI = 3.14159265359;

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

export function PhotosphereViewer({ src, fallbackSrc, kind, uiHidden, onToggleUi }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(true)
  const [muted, setMuted] = useState(false)
  const [curTime, setCurTime] = useState(0)
  const [duration, setDuration] = useState(0)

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

    const tex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([18, 18, 20, 255]))

    const uYaw = gl.getUniformLocation(prog, 'uYaw')
    const uPitch = gl.getUniformLocation(prog, 'uPitch')
    const uFov = gl.getUniformLocation(prog, 'uFov')
    const uAspect = gl.getUniformLocation(prog, 'uAspect')

    let alive = true
    let textureLoaded = false
    let videoEl: HTMLVideoElement | null = null
    let triedFallback = false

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
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => {
        if (!alive) return
        gl.bindTexture(gl.TEXTURE_2D, tex)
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
      v.loop = true
      v.muted = false
      v.preload = 'auto'
      v.src = src
      videoEl = v
      videoRef.current = v

      const onMeta = () => {
        if (!alive) return
        setDuration(Number.isFinite(v.duration) ? v.duration : 0)
      }
      const onTime = () => {
        if (!alive) return
        setCurTime(v.currentTime)
      }
      const onPlay = () => alive && setPlaying(true)
      const onPause = () => alive && setPlaying(false)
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
      v.addEventListener('error', onErr)
      v.play().catch(() => {
        v.muted = true
        setMuted(true)
        v.play().catch(() => setPlaying(false))
      })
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
        if (!textureLoaded) {
          textureLoaded = true
          setReady(true)
        }
        if (!videoEl.paused || needsDrawRef.current) {
          gl.bindTexture(gl.TEXTURE_2D, tex)
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoEl)
          needsDrawRef.current = true
        }
      }

      if (needsDrawRef.current && textureLoaded) {
        resize()
        needsDrawRef.current = false
        gl.uniform1f(uYaw, cam.yaw)
        gl.uniform1f(uPitch, cam.pitch)
        gl.uniform1f(uFov, cam.fov)
        gl.uniform1f(uAspect, canvas.width / Math.max(1, canvas.height))
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      }

      rafId = requestAnimationFrame(loop)
    }
    rafId = requestAnimationFrame(loop)

    return () => {
      alive = false
      cancelAnimationFrame(rafId)
      window.removeEventListener('resize', resize)
      if (videoEl) {
        videoEl.pause()
        videoEl.removeAttribute('src')
        videoEl.load()
        videoRef.current = null
      }
      gl.deleteTexture(tex)
      gl.deleteBuffer(buf)
      gl.deleteProgram(prog)
      gl.deleteShader(vs)
      gl.deleteShader(fs)
    }
  }, [src, fallbackSrc, kind])

  const MAX_PITCH = (85 * Math.PI) / 180

  function applyDelta(dx: number, dy: number, dt: number) {
    const cam = camRef.current
    const scale = ((cam.fov / 75) * Math.PI) / Math.max(320, window.innerWidth)
    const dYaw = -dx * scale * 1.35
    const dPitch = -dy * scale * 1.35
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
          Loading 360° view…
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
        </div>
      )}
    </div>
  )
}
