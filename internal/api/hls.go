package api

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/soap353/photo/internal/auth"
	"github.com/soap353/photo/internal/media"
)

const hlsSegDuration = 2.0 // 2-second segments for fast ABR reaction & instant seek

type hlsRung struct {
	Name      string
	Height    int
	Bandwidth int
	VideoRate string
	MaxRate   string
	BufSize   string
	AudioRate string
}

var hlsRungs = []hlsRung{
	{Name: "1080p", Height: 1080, Bandwidth: 6200000, VideoRate: "5500k", MaxRate: "6500k", BufSize: "11M", AudioRate: "128k"},
	{Name: "720p", Height: 720, Bandwidth: 2600000, VideoRate: "2200k", MaxRate: "2800k", BufSize: "5M", AudioRate: "128k"},
	{Name: "480p", Height: 480, Bandwidth: 1100000, VideoRate: "900k", MaxRate: "1200k", BufSize: "2400k", AudioRate: "96k"},
	{Name: "360p", Height: 360, Bandwidth: 550000, VideoRate: "450k", MaxRate: "650k", BufSize: "1200k", AudioRate: "64k"},
}

type hlsSegCache struct {
	mu       sync.Mutex
	order    []string
	data     map[string][]byte
	bytes    int
	maxBytes int
}

func newHLSSegCache(maxBytes int) *hlsSegCache {
	return &hlsSegCache{
		data:     make(map[string][]byte),
		maxBytes: maxBytes,
	}
}

func (c *hlsSegCache) Get(key string) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	b, ok := c.data[key]
	return b, ok
}

func (c *hlsSegCache) Put(key string, b []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if old, ok := c.data[key]; ok {
		c.bytes -= len(old)
	} else {
		c.order = append(c.order, key)
	}
	c.data[key] = b
	c.bytes += len(b)
	for c.bytes > c.maxBytes && len(c.order) > 1 {
		evict := c.order[0]
		c.order = c.order[1:]
		if old, ok := c.data[evict]; ok {
			c.bytes -= len(old)
			delete(c.data, evict)
		}
	}
}

func (c *hlsSegCache) Clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.order = nil
	c.data = make(map[string][]byte)
	c.bytes = 0
}

var (
	globalHLSCache = newHLSSegCache(48 * 1024 * 1024) // 48 MB RAM LRU for hot HLS segments

	loopbackOnce   sync.Once
	loopbackAddr   string
	loopbackMu     sync.RWMutex
	loopbackTokens = map[string]loopbackEntry{}
)

type loopbackEntry struct {
	path string
	key  *media.VaultKey
}

// ensureLoopbackBridge starts a 127.0.0.1-only HTTP Range server so FFmpeg can O(1) seek
// directly into PQ-encrypted .lumaenc files via VaultReader without writing plaintext to disk.
func ensureLoopbackBridge() string {
	loopbackOnce.Do(func() {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return
		}
		loopbackAddr = ln.Addr().String()
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			tok := strings.TrimPrefix(r.URL.Path, "/")
			loopbackMu.RLock()
			ent, ok := loopbackTokens[tok]
			loopbackMu.RUnlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			vr, _, err := media.OpenVaultReaderPQ(ent.path, ent.key)
			if err != nil {
				http.NotFound(w, r)
				return
			}
			defer vr.Close()
			http.ServeContent(w, r, "video.mp4", time.Time{}, vr)
		})
		go func() { _ = http.Serve(ln, mux) }()
	})
	return loopbackAddr
}

func registerLoopbackSource(path string, key *media.VaultKey) (string, func()) {
	addr := ensureLoopbackBridge()
	if addr == "" {
		return "", func() {}
	}
	tok := auth.RandomToken(16)
	loopbackMu.Lock()
	loopbackTokens[tok] = loopbackEntry{path: path, key: key}
	loopbackMu.Unlock()
	cleanup := func() {
		loopbackMu.Lock()
		delete(loopbackTokens, tok)
		loopbackMu.Unlock()
	}
	return "http://" + addr + "/" + tok, cleanup
}

func (s *Server) registerHLSRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/assets/{id}/hls/master.m3u8", s.requireAuth(s.handleHLSMaster))
	mux.HandleFunc("GET /api/assets/{id}/hls/variant/{q}", s.requireAuth(s.handleHLSVariant))
	mux.HandleFunc("GET /api/assets/{id}/hls/seg/{q}/{seg}", s.requireAuth(s.handleHLSSegment))
}

func (s *Server) loadVideoMeta(id string) (storagePath string, width, height int, dur float64, err error) {
	var kind string
	err = s.db.QueryRow(`SELECT storage_path, kind, width, height, duration_sec FROM assets WHERE id = ? AND deleted_at IS NULL`, id).
		Scan(&storagePath, &kind, &width, &height, &dur)
	if err != nil || kind != "video" {
		return "", 0, 0, 0, fmt.Errorf("video not found")
	}
	return storagePath, width, height, dur, nil
}

func (s *Server) handleHLSMaster(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canAccessAsset(r, id) {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	if s.thumbs == nil || s.thumbs.FFmpegPath() == "" {
		writeErr(w, http.StatusNotImplemented, "ffmpeg unavailable")
		return
	}
	_, width, height, dur, err := s.loadVideoMeta(id)
	if err != nil || dur < 1.5 {
		writeErr(w, http.StatusNotFound, "hls unavailable")
		return
	}

	var b strings.Builder
	b.WriteString("#EXTM3U\n#EXT-X-VERSION:3\n")
	added := 0
	for _, rung := range applicableHLSRungs(height) {
		rw, rh := rung.Height*16/9, rung.Height
		if width > 0 && height > 0 {
			rh = rung.Height
			if height < rh {
				rh = height
			}
			rw = int(math.Round(float64(width)*float64(rh)/float64(height))) &^ 1
			if rw < 2 {
				rw = 2
			}
		}
		fmt.Fprintf(&b, "#EXT-X-STREAM-INF:BANDWIDTH=%d,RESOLUTION=%dx%d\n", rung.Bandwidth, rw, rh)
		fmt.Fprintf(&b, "variant/%s.m3u8\n", rung.Name)
		added++
	}
	if added == 0 {
		rung := hlsRungs[len(hlsRungs)-1]
		fmt.Fprintf(&b, "#EXT-X-STREAM-INF:BANDWIDTH=%d\n", rung.Bandwidth)
		fmt.Fprintf(&b, "variant/%s.m3u8\n", rung.Name)
	}
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.WriteString(w, b.String())
}

func (s *Server) handleHLSVariant(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canAccessAsset(r, id) {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	q := strings.TrimSuffix(r.PathValue("q"), ".m3u8")
	if _, ok := findHLSRung(q); !ok {
		writeErr(w, http.StatusBadRequest, "invalid quality")
		return
	}
	if cachedPl, hit := s.readCachedHLSFile(id, filepath.Join(q, "index.m3u8")); hit {
		w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(cachedPl)
		return
	}
	_, _, _, dur, err := s.loadVideoMeta(id)
	if err != nil || dur <= 0 {
		writeErr(w, http.StatusNotFound, "video not found")
		return
	}

	numSegs := int(math.Ceil(dur / hlsSegDuration))
	if numSegs < 1 {
		numSegs = 1
	}
	var b strings.Builder
	b.WriteString("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n")
	fmt.Fprintf(&b, "#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:0\n", int(math.Ceil(hlsSegDuration))+1)
	for i := 0; i < numSegs; i++ {
		segDur := hlsSegDuration
		rem := dur - float64(i)*hlsSegDuration
		if rem < segDur {
			segDur = math.Max(0.2, rem)
		}
		fmt.Fprintf(&b, "#EXTINF:%.3f,\n../seg/%s/%d.ts\n", segDur, q, i)
	}
	b.WriteString("#EXT-X-ENDLIST\n")
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.WriteString(w, b.String())
}

func (s *Server) handleHLSSegment(w http.ResponseWriter, r *http.Request) {
	s.markVideoActivity()
	id := r.PathValue("id")
	if !s.canAccessAsset(r, id) {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	q := r.PathValue("q")
	rung, ok := findHLSRung(q)
	if !ok {
		writeErr(w, http.StatusBadRequest, "invalid quality")
		return
	}
	segStr := strings.TrimSuffix(r.PathValue("seg"), ".ts")
	segIdx, err := strconv.Atoi(segStr)
	if err != nil || segIdx < 0 {
		writeErr(w, http.StatusBadRequest, "invalid segment")
		return
	}

	cacheKey := fmt.Sprintf("%s:%s:%d", id, q, segIdx)
	if cached, hit := globalHLSCache.Get(cacheKey); hit {
		w.Header().Set("Content-Type", "video/mp2t")
		w.Header().Set("Cache-Control", "private, max-age=3600")
		_, _ = w.Write(cached)
		return
	}
	if diskSeg, hit := s.readCachedHLSFile(id, filepath.Join(q, fmt.Sprintf("%d.ts", segIdx))); hit {
		isLocked := s.assetInLockedAlbum(id)
		if !isLocked {
			globalHLSCache.Put(cacheKey, diskSeg)
		}
		w.Header().Set("Content-Type", "video/mp2t")
		if isLocked {
			w.Header().Set("Cache-Control", "no-store")
		} else {
			w.Header().Set("Cache-Control", "private, max-age=3600")
		}
		_, _ = w.Write(diskSeg)
		return
	}

	storagePath, _, _, dur, err := s.loadVideoMeta(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "video not found")
		return
	}
	ffmpeg := s.thumbs.FFmpegPath()
	if ffmpeg == "" {
		writeErr(w, http.StatusNotImplemented, "ffmpeg unavailable")
		return
	}

	inputArg := storagePath
	var cleanup func()
	isLocked := false
	if media.IsVaultFile(storagePath) {
		var key *media.VaultKey
		key, isLocked = s.resolveAssetKey(id)
		if !key.Valid() {
			writeErr(w, http.StatusForbidden, "album_locked")
			return
		}
		inputArg, cleanup = registerLoopbackSource(storagePath, key)
		if inputArg == "" {
			writeErr(w, http.StatusInternalServerError, "loopback bridge failed")
			return
		}
		defer cleanup()
	} else if _, err := os.Stat(storagePath); err != nil {
		writeErr(w, http.StatusNotFound, "video missing")
		return
	}

	startSec := float64(segIdx) * hlsSegDuration
	if dur > 0 && startSec >= dur {
		writeErr(w, http.StatusNotFound, "segment out of range")
		return
	}

	enc := s.thumbs.HWEncoder()
	segBytes, err := encodeHLSSegment(r.Context(), ffmpeg, enc, inputArg, startSec, rung)
	if err != nil && enc != "libx264" {
		log.Printf("hls segment %s (%s) with %s failed (%v), retrying with libx264", id, q, enc, err)
		segBytes, err = encodeHLSSegment(r.Context(), ffmpeg, "libx264", inputArg, startSec, rung)
	}
	if err != nil || len(segBytes) == 0 {
		log.Printf("hls segment %s (%s #%d) encode failed: %v", id, q, segIdx, err)
		writeErr(w, http.StatusInternalServerError, "hls segment encode failed")
		return
	}
	if !isLocked {
		globalHLSCache.Put(cacheKey, segBytes)
	}
	w.Header().Set("Content-Type", "video/mp2t")
	if isLocked {
		w.Header().Set("Cache-Control", "no-store")
	} else {
		w.Header().Set("Cache-Control", "private, max-age=3600")
	}
	_, _ = w.Write(segBytes)
}

func encodeHLSSegment(parentCtx context.Context, ffmpeg, enc, inputArg string, startSec float64, rung hlsRung) ([]byte, error) {
	args := []string{"-loglevel", "error", "-threads", "2"}
	if enc == "h264_vaapi" {
		args = append(args, "-vaapi_device", "/dev/dri/renderD128")
	}
	// Fast input seek (-ss before -i) jumps directly via HTTP Range / file seek in <2ms;
	// -t after -i caps exact output segment duration.
	args = append(args,
		"-ss", fmt.Sprintf("%.3f", startSec),
		"-i", inputArg,
		"-t", fmt.Sprintf("%.3f", hlsSegDuration),
	)

	scaleFilter := fmt.Sprintf("scale=-2:trunc(min(%d\\,ih)/2)*2", rung.Height)
	switch enc {
	case "h264_nvenc":
		args = append(args, "-vf", scaleFilter, "-c:v", "h264_nvenc", "-preset", "p1", "-rc", "vbr", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate, "-bufsize", rung.BufSize, "-pix_fmt", "yuv420p")
	case "h264_qsv":
		args = append(args, "-vf", scaleFilter, "-c:v", "h264_qsv", "-preset", "veryfast", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate, "-bufsize", rung.BufSize, "-pix_fmt", "nv12")
	case "h264_amf":
		args = append(args, "-vf", scaleFilter, "-c:v", "h264_amf", "-quality", "speed", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate, "-bufsize", rung.BufSize, "-pix_fmt", "yuv420p")
	case "h264_videotoolbox":
		args = append(args, "-vf", scaleFilter, "-c:v", "h264_videotoolbox", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate, "-pix_fmt", "yuv420p")
	case "h264_vaapi":
		args = append(args, "-vf", scaleFilter+",format=nv12,hwupload", "-c:v", "h264_vaapi", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate)
	default:
		args = append(args, "-vf", scaleFilter, "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate, "-bufsize", rung.BufSize, "-pix_fmt", "yuv420p")
	}
	args = append(args,
		"-g", "48",
		"-c:a", "aac", "-b:a", rung.AudioRate, "-ac", "2",
		"-output_ts_offset", fmt.Sprintf("%.3f", startSec),
		"-muxdelay", "0",
		"-f", "mpegts",
		"pipe:1",
	)

	ctx, cancel := context.WithTimeout(parentCtx, 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffmpeg, args...)
	// Strip proxy env vars so FFmpeg never routes the 127.0.0.1 loopback bridge through an external HTTP proxy
	env := make([]string, 0, len(os.Environ())+1)
	for _, kv := range os.Environ() {
		k := strings.ToLower(strings.SplitN(kv, "=", 2)[0])
		if k == "http_proxy" || k == "https_proxy" || k == "all_proxy" {
			continue
		}
		env = append(env, kv)
	}
	env = append(env, "NO_PROXY=127.0.0.1,localhost")
	cmd.Env = env

	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("%w: %s", err, strings.TrimSpace(errBuf.String()))
	}
	if outBuf.Len() == 0 {
		return nil, fmt.Errorf("empty mpegts output: %s", strings.TrimSpace(errBuf.String()))
	}
	return outBuf.Bytes(), nil
}

func findHLSRung(name string) (hlsRung, bool) {
	for _, r := range hlsRungs {
		if r.Name == name {
			return r, true
		}
	}
	return hlsRung{}, false
}

func applicableHLSRungs(height int) []hlsRung {
	var out []hlsRung
	for _, rung := range hlsRungs {
		if height > 0 && rung.Height > height+64 && rung.Name != "360p" {
			continue
		}
		out = append(out, rung)
	}
	if len(out) == 0 {
		out = append(out, hlsRungs[len(hlsRungs)-1])
	}
	return out
}

func ffmpegCleanEnv() []string {
	env := make([]string, 0, len(os.Environ())+1)
	for _, kv := range os.Environ() {
		k := strings.ToLower(strings.SplitN(kv, "=", 2)[0])
		if k == "http_proxy" || k == "https_proxy" || k == "all_proxy" {
			continue
		}
		env = append(env, kv)
	}
	env = append(env, "NO_PROXY=127.0.0.1,localhost")
	return env
}

func (s *Server) hlsCacheDir(assetID string) string {
	if s.ingestor == nil {
		return ""
	}
	return filepath.Join(s.ingestor.DataDir(), "hls-cache", assetID)
}

func (s *Server) removeHLSCache(assetID string) {
	s.hlsMu.Lock()
	delete(s.hlsDone, assetID)
	s.hlsMu.Unlock()
	if d := s.hlsCacheDir(assetID); d != "" {
		_ = os.RemoveAll(d)
	}
}

func (s *Server) loadHLSDoneCache() {
	if s.ingestor == nil {
		return
	}
	root := filepath.Join(s.ingestor.DataDir(), "hls-cache")
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	s.hlsMu.Lock()
	defer s.hlsMu.Unlock()
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if _, err := os.Stat(filepath.Join(root, e.Name(), ".done")); err == nil {
			s.hlsDone[e.Name()] = true
		}
	}
}

func (s *Server) isHLSReady(assetID string) bool {
	s.hlsMu.Lock()
	ok := s.hlsDone[assetID]
	s.hlsMu.Unlock()
	return ok
}

func (s *Server) markVideoActivity() {
	atomic.StoreInt64(&s.lastVideoActivity, time.Now().Unix())
}

// waitForIdlePlayback pauses background pre-transcoding while any client is actively streaming video
// so FFmpeg never competes with live video playback or GPU decoding.
func (s *Server) waitForIdlePlayback() {
	for {
		last := atomic.LoadInt64(&s.lastVideoActivity)
		if last == 0 || time.Now().Unix()-last >= 12 {
			return
		}
		time.Sleep(1 * time.Second)
	}
}

func (s *Server) readCachedHLSFile(assetID, relPath string) ([]byte, bool) {
	dir := s.hlsCacheDir(assetID)
	if dir == "" {
		return nil, false
	}
	encPath := filepath.Join(dir, relPath+".lumaenc")
	if _, err := os.Stat(encPath); err != nil {
		return nil, false
	}
	key, _ := s.resolveAssetKey(assetID)
	if !key.Valid() {
		return nil, false
	}
	vr, _, err := media.OpenVaultReaderPQ(encPath, key)
	if err != nil {
		return nil, false
	}
	defer vr.Close()
	b, err := io.ReadAll(vr)
	if err != nil || len(b) == 0 {
		return nil, false
	}
	return b, true
}

// StartHLSPrecacher starts the single low-priority background worker and scans existing videos
// that do not yet have PQ-encrypted HLS segments cached on disk.
func (s *Server) StartHLSPrecacher() {
	if s.thumbs == nil || s.thumbs.FFmpegPath() == "" || s.ingestor == nil {
		return
	}
	// Let server boot and initial gallery browsing settle before using background CPU/GPU
	time.Sleep(15 * time.Second)
	s.startHLSWorker()
	rows, err := s.db.Query(`SELECT id FROM assets WHERE deleted_at IS NULL AND kind = 'video' AND duration_sec >= 1.5 ORDER BY created_at DESC`)
	if err != nil {
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	for _, id := range ids {
		if _, err := os.Stat(filepath.Join(s.hlsCacheDir(id), ".done")); err == nil {
			continue
		}
		s.EnqueueHLSPrecache(id)
	}
}

func (s *Server) startHLSWorker() {
	s.hlsOnce.Do(func() {
		go func() {
			for id := range s.hlsQueue {
				s.precacheVideoHLS(id)
				s.hlsMu.Lock()
				delete(s.hlsQueued, id)
				s.hlsMu.Unlock()
			}
		}()
	})
}

// EnqueueHLSPrecache schedules a video asset for background PQ-encrypted HLS pre-transcoding.
func (s *Server) EnqueueHLSPrecache(assetID string) {
	if assetID == "" || s.thumbs == nil || s.thumbs.FFmpegPath() == "" || s.ingestor == nil {
		return
	}
	var kind string
	var dur float64
	if err := s.db.QueryRow(`SELECT kind, duration_sec FROM assets WHERE id = ? AND deleted_at IS NULL`, assetID).Scan(&kind, &dur); err != nil || kind != "video" || dur < 1.5 {
		return
	}
	if _, err := os.Stat(filepath.Join(s.hlsCacheDir(assetID), ".done")); err == nil {
		return
	}
	s.startHLSWorker()
	s.hlsMu.Lock()
	if s.hlsQueued[assetID] {
		s.hlsMu.Unlock()
		return
	}
	s.hlsQueued[assetID] = true
	s.hlsMu.Unlock()
	select {
	case s.hlsQueue <- assetID:
	default:
		s.hlsMu.Lock()
		delete(s.hlsQueued, assetID)
		s.hlsMu.Unlock()
	}
}

func (s *Server) precacheVideoHLS(assetID string) {
	cacheRoot := s.hlsCacheDir(assetID)
	if cacheRoot == "" {
		return
	}
	doneMarker := filepath.Join(cacheRoot, ".done")
	if _, err := os.Stat(doneMarker); err == nil {
		return
	}
	storagePath, _, height, dur, err := s.loadVideoMeta(assetID)
	if err != nil || dur < 1.5 {
		return
	}
	ffmpeg := s.thumbs.FFmpegPath()
	if ffmpeg == "" {
		return
	}
	key, _ := s.resolveAssetKey(assetID)
	if !key.Valid() {
		return
	}

	inputArg := storagePath
	var cleanup func()
	if media.IsVaultFile(storagePath) {
		inputArg, cleanup = registerLoopbackSource(storagePath, key)
		if inputArg == "" {
			return
		}
		defer cleanup()
	} else if _, err := os.Stat(storagePath); err != nil {
		return
	}

	// Pre-transcode fastest/lowest rungs first (360p -> 480p -> 720p -> 1080p) so fast-start is ready immediately
	rungs := applicableHLSRungs(height)
	enc := s.thumbs.HWEncoder()
	tmpBase := filepath.Join(s.ingestor.DataDir(), "tmp")
	_ = os.MkdirAll(tmpBase, 0o700)

	allOK := true
	for i := len(rungs) - 1; i >= 0; i-- {
		s.waitForIdlePlayback()
		rung := rungs[i]
		rungDir := filepath.Join(cacheRoot, rung.Name)
		if _, err := os.Stat(filepath.Join(rungDir, "index.m3u8.lumaenc")); err == nil {
			continue
		}
		tmpDir, err := os.MkdirTemp(tmpBase, "hls-*")
		if err != nil {
			allOK = false
			continue
		}
		err = encodeHLSRungToDir(ffmpeg, enc, inputArg, tmpDir, rung)
		if err != nil && enc != "libx264" {
			_ = os.RemoveAll(tmpDir)
			tmpDir, err = os.MkdirTemp(tmpBase, "hls-*")
			if err == nil {
				err = encodeHLSRungToDir(ffmpeg, "libx264", inputArg, tmpDir, rung)
			}
		}
		if err != nil {
			log.Printf("hls precache %s (%s) failed: %v", assetID, rung.Name, err)
			_ = os.RemoveAll(tmpDir)
			allOK = false
			continue
		}

		// Rewrite playlist segment paths to ../seg/<rung>/<idx>.ts and PQ-encrypt all files into hls-cache
		plPath := filepath.Join(tmpDir, "index.m3u8")
		plBytes, readErr := os.ReadFile(plPath)
		if readErr != nil || len(plBytes) == 0 {
			_ = os.RemoveAll(tmpDir)
			allOK = false
			continue
		}
		lines := strings.Split(strings.ReplaceAll(string(plBytes), "\r\n", "\n"), "\n")
		for li, line := range lines {
			trim := strings.TrimSpace(line)
			if strings.HasSuffix(trim, ".ts") && !strings.HasPrefix(trim, "#") {
				lines[li] = "../seg/" + rung.Name + "/" + trim
			}
		}
		_ = os.WriteFile(plPath, []byte(strings.Join(lines, "\n")), 0o600)

		_ = os.MkdirAll(rungDir, 0o700)
		entries, _ := os.ReadDir(tmpDir)
		rungOK := true
		for _, ent := range entries {
			if ent.IsDir() {
				continue
			}
			src := filepath.Join(tmpDir, ent.Name())
			dst := filepath.Join(rungDir, ent.Name()+".lumaenc")
			if encErr := media.EncryptFileToVaultPQ(src, dst, key); encErr != nil {
				rungOK = false
				break
			}
		}
		_ = os.RemoveAll(tmpDir)
		if !rungOK {
			_ = os.RemoveAll(rungDir)
			allOK = false
		}
	}
	if allOK {
		_ = os.WriteFile(doneMarker, []byte("ok"), 0o600)
		s.hlsMu.Lock()
		s.hlsDone[assetID] = true
		s.hlsMu.Unlock()
		log.Printf("HLS PQ pre-transcode complete for video %s (%d rungs)", assetID, len(rungs))
	}
}

func encodeHLSRungToDir(ffmpeg, enc, inputArg, outDir string, rung hlsRung) error {
	args := []string{"-loglevel", "error", "-threads", "2"}
	if enc == "h264_vaapi" {
		args = append(args, "-vaapi_device", "/dev/dri/renderD128")
	}
	args = append(args, "-i", inputArg)
	scaleFilter := fmt.Sprintf("scale=-2:trunc(min(%d\\,ih)/2)*2", rung.Height)
	switch enc {
	case "h264_nvenc":
		args = append(args, "-vf", scaleFilter, "-c:v", "h264_nvenc", "-preset", "p1", "-rc", "vbr", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate, "-bufsize", rung.BufSize, "-pix_fmt", "yuv420p")
	case "h264_qsv":
		args = append(args, "-vf", scaleFilter, "-c:v", "h264_qsv", "-preset", "veryfast", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate, "-bufsize", rung.BufSize, "-pix_fmt", "nv12")
	case "h264_amf":
		args = append(args, "-vf", scaleFilter, "-c:v", "h264_amf", "-quality", "speed", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate, "-bufsize", rung.BufSize, "-pix_fmt", "yuv420p")
	case "h264_videotoolbox":
		args = append(args, "-vf", scaleFilter, "-c:v", "h264_videotoolbox", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate, "-pix_fmt", "yuv420p")
	case "h264_vaapi":
		args = append(args, "-vf", scaleFilter+",format=nv12,hwupload", "-c:v", "h264_vaapi", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate)
	default:
		args = append(args, "-vf", scaleFilter, "-c:v", "libx264", "-preset", "veryfast", "-b:v", rung.VideoRate, "-maxrate", rung.MaxRate, "-bufsize", rung.BufSize, "-pix_fmt", "yuv420p")
	}
	args = append(args,
		"-g", "48", "-keyint_min", "48", "-sc_threshold", "0",
		"-c:a", "aac", "-b:a", rung.AudioRate, "-ac", "2",
		"-f", "hls",
		"-hls_time", fmt.Sprintf("%.0f", hlsSegDuration),
		"-hls_playlist_type", "vod",
		"-hls_flags", "independent_segments",
		"-hls_segment_filename", filepath.Join(outDir, "%d.ts"),
		filepath.Join(outDir, "index.m3u8"),
	)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffmpeg, args...)
	cmd.Env = ffmpegCleanEnv()
	var errBuf bytes.Buffer
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(errBuf.String()))
	}
	return nil
}
