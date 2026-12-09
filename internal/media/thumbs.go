package media

import (
	"context"
	"database/sql"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

type ThumbJob struct {
	AssetID     string
	SHA256      string
	Kind        string
	StoragePath string
	Orientation int
}

// ThumbPool runs a bounded number of thumbnail workers so bulk uploads never spike RAM on 4GB machines.
type ThumbPool struct {
	db        *sql.DB
	thumbDir  string
	ffmpeg      string
	ffprobe     string
	hwMu        sync.RWMutex
	hwEncoder   string
	jobs        chan ThumbJob
	wg          sync.WaitGroup
	closeOnce     sync.Once
	onDone        func()
	onAssetDone   func(assetID string)
	decryptHelper func(assetID, storagePath string) (tmpPath string, cleanup func(), err error)
}

func (p *ThumbPool) SetOnDone(fn func()) {
	p.onDone = fn
}

func (p *ThumbPool) SetOnAssetDone(fn func(assetID string)) {
	p.onAssetDone = fn
}

func (p *ThumbPool) SetDecryptHelper(fn func(assetID, storagePath string) (string, func(), error)) {
	p.decryptHelper = fn
}

// ProcessSync synchronously generates thumbnails for a single job (used when ingesting into encrypted vaults).
func (p *ThumbPool) ProcessSync(job ThumbJob) error {
	return p.process(job)
}

func NewThumbPool(db *sql.DB, dataDir string, workers int) *ThumbPool {
	thumbDir := filepath.Join(dataDir, "thumbs")
	_ = os.MkdirAll(thumbDir, 0o755)
	ffmpeg := FindBestTool("ffmpeg")
	ffprobe := FindBestTool("ffprobe")
	if ffmpeg != "" {
		log.Printf("Using ffmpeg: %s", ffmpeg)
	}
	if workers < 1 {
		workers = runtime.NumCPU() / 2
		if workers < 2 {
			workers = 2
		}
		if workers > 4 {
			workers = 4
		}
	}
	p := &ThumbPool{
		db:        db,
		thumbDir:  thumbDir,
		ffmpeg:    ffmpeg,
		ffprobe:   ffprobe,
		hwEncoder: "libx264",
		jobs:      make(chan ThumbJob, 2048),
	}
	if ffmpeg != "" {
		go p.detectHWEncoder()
	}
	for i := 0; i < workers; i++ {
		p.wg.Add(1)
		go p.worker()
	}
	return p
}

// FindBestTool scans all PATH directories (and WinGet on Windows) and prefers a modern ffmpeg/ffprobe build.
func FindBestTool(name string) string {
	exeName := name
	if runtime.GOOS == "windows" {
		exeName += ".exe"
	}
	var candidates []string
	seen := map[string]bool{}
	add := func(p string) {
		if p == "" || seen[p] {
			return
		}
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			seen[p] = true
			candidates = append(candidates, p)
		}
	}

	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		add(filepath.Join(dir, exeName))
	}
	if runtime.GOOS == "windows" {
		if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
			matches, _ := filepath.Glob(filepath.Join(localApp, "Microsoft", "WinGet", "Packages", "Gyan.FFmpeg*", "*", "bin", exeName))
			for _, m := range matches {
				add(m)
			}
		}
	}
	if len(candidates) == 0 {
		return ""
	}
	// Prefer any build modern enough to support -hide_banner (FFmpeg 2.x+, e.g. 8.1.2 over 2013 legacy builds)
	for _, c := range candidates {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		err := exec.CommandContext(ctx, c, "-hide_banner", "-version").Run()
		cancel()
		if err == nil {
			return c
		}
	}
	return candidates[0]
}

func (p *ThumbPool) HasFFmpeg() bool {
	return p.ffmpeg != ""
}

func (p *ThumbPool) FFmpegPath() string {
	return p.ffmpeg
}

func (p *ThumbPool) HWEncoder() string {
	p.hwMu.RLock()
	enc := p.hwEncoder
	p.hwMu.RUnlock()
	if enc == "" {
		return "libx264"
	}
	return enc
}

// detectHWEncoder probes a real 1-frame encode for each platform hardware H.264 encoder,
// falling back to libx264 if none are usable on this machine.
func (p *ThumbPool) detectHWEncoder() {
	var candidates []string
	switch runtime.GOOS {
	case "windows":
		candidates = []string{"h264_nvenc", "h264_qsv", "h264_amf"}
	case "darwin":
		candidates = []string{"h264_videotoolbox"}
	default:
		candidates = []string{"h264_nvenc", "h264_vaapi", "h264_qsv", "h264_v4l2m2m"}
	}
	for _, enc := range candidates {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		var args []string
		if enc == "h264_vaapi" {
			if _, err := os.Stat("/dev/dri/renderD128"); err != nil {
				cancel()
				continue
			}
			args = []string{"-hide_banner", "-loglevel", "error", "-vaapi_device", "/dev/dri/renderD128", "-f", "lavfi", "-i", "color=c=black:s=128x128:d=0.1", "-vf", "format=nv12,hwupload", "-frames:v", "1", "-c:v", enc, "-f", "null", "-"}
		} else {
			if enc == "h264_v4l2m2m" {
				if _, err := os.Stat("/dev/video11"); err != nil {
					cancel()
					continue
				}
			}
			args = []string{"-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=128x128:d=0.1", "-frames:v", "1", "-pix_fmt", "yuv420p", "-c:v", enc, "-f", "null", "-"}
		}
		err := exec.CommandContext(ctx, p.ffmpeg, args...).Run()
		cancel()
		if err == nil {
			p.hwMu.Lock()
			p.hwEncoder = enc
			p.hwMu.Unlock()
			log.Printf("Hardware video encoder enabled: %s", enc)
			return
		}
	}
}

func (p *ThumbPool) ThumbDir() string {
	return p.thumbDir
}

func (p *ThumbPool) ClearAll() (int, error) {
	entries, err := os.ReadDir(p.thumbDir)
	if err != nil {
		return 0, err
	}
	removed := 0
	for _, e := range entries {
		if !e.IsDir() {
			if os.Remove(filepath.Join(p.thumbDir, e.Name())) == nil {
				removed++
			}
		}
	}
	_, _ = p.db.Exec(`UPDATE assets SET thumb_path = '', sprite_path = '' WHERE thumb_path NOT LIKE '%.lumaenc'`)
	return removed, nil
}

func (p *ThumbPool) RegenerateMissing() int {
	rows, err := p.db.Query(`SELECT id, sha256, kind, storage_path FROM assets WHERE deleted_at IS NULL AND kind IN ('image', 'video') AND thumb_path = ''`)
	if err != nil {
		return 0
	}
	var jobs []ThumbJob
	for rows.Next() {
		var j ThumbJob
		if rows.Scan(&j.AssetID, &j.SHA256, &j.Kind, &j.StoragePath) == nil {
			j.Orientation = 1
			jobs = append(jobs, j)
		}
	}
	rows.Close()
	for _, j := range jobs {
		p.Enqueue(j)
	}
	return len(jobs)
}

func (p *ThumbPool) Enqueue(job ThumbJob) {
	select {
	case p.jobs <- job:
	default:
		// shortcut: drop if queue full (>2048 pending); next startup/rescan can regenerate missing thumbs.
		log.Printf("thumb queue full, skipping %s", job.AssetID)
	}
}

func (p *ThumbPool) Close() {
	p.closeOnce.Do(func() {
		close(p.jobs)
		p.wg.Wait()
	})
}

func (p *ThumbPool) worker() {
	defer p.wg.Done()
	for job := range p.jobs {
		if err := p.process(job); err != nil {
			log.Printf("thumb error (%s): %v", job.AssetID, err)
		} else {
			if p.onAssetDone != nil {
				p.onAssetDone(job.AssetID)
			}
			if p.onDone != nil {
				p.onDone()
			}
		}
	}
}

func (p *ThumbPool) process(job ThumbJob) error {
	srcPath := job.StoragePath
	if IsVaultFile(srcPath) {
		if p.decryptHelper == nil {
			return nil
		}
		tmpPath, cleanup, err := p.decryptHelper(job.AssetID, srcPath)
		if err != nil {
			// Locked album without key in RAM — skip quietly until unlocked
			return nil
		}
		defer cleanup()
		srcPath = tmpPath
	}
	cleanSha := strings.Split(job.SHA256, ":")[0]
	// shortcut: JPEG thumbnails avoid CGO WebP encoder dependencies while staying fast and tiny (~5KB sm, ~25KB md).
	outPath := filepath.Join(p.thumbDir, cleanSha+".jpg")
	smPath := filepath.Join(p.thumbDir, cleanSha+"_sm.jpg")
	if _, err := os.Stat(outPath); err == nil {
		if _, err2 := os.Stat(smPath); err2 != nil {
			_, _, _ = generateImageThumb(outPath, smPath, 1, 160, 70)
		}
		dhash := ComputeDHash(smPath)
		if dhash == "" {
			dhash = ComputeDHash(outPath)
		}
		_, err = p.db.Exec(`UPDATE assets SET thumb_path = ?, dhash = COALESCE(NULLIF(dhash, ''), ?) WHERE id = ?`, outPath, dhash, job.AssetID)
		return err
	}

	switch job.Kind {
	case "image":
		var w, h int
		var err error
		if IsRawAsset("", srcPath) {
			if jpgBytes, rw, rh, rawErr := DecodeRawPreviewJPEG(srcPath, p.ffmpeg); rawErr == nil && len(jpgBytes) > 0 {
				rawPreviewTmp := filepath.Join(p.thumbDir, cleanSha+"_raw_tmp.jpg")
				if os.WriteFile(rawPreviewTmp, jpgBytes, 0o600) == nil {
					defer os.Remove(rawPreviewTmp)
					w, h, err = generateImageThumb(rawPreviewTmp, outPath, job.Orientation, 640, 82)
					if w == 0 || h == 0 {
						w, h = rw, rh
					}
				} else {
					err = rawErr
				}
			} else {
				err = rawErr
			}
		} else {
			w, h, err = generateImageThumb(srcPath, outPath, job.Orientation, 640, 82)
		}
		if err != nil && p.ffmpeg != "" {
			// Fallback to FFmpeg for HEIC, AVIF, TIFF, BMP, TGA, etc.
			if ffErr := p.ffmpegImageThumb(srcPath, outPath); ffErr == nil {
				err = nil
			}
		}
		if err != nil {
			return err
		}
		_, _, _ = generateImageThumb(outPath, smPath, 1, 160, 70)
		dhash := ComputeDHash(smPath)
		if dhash == "" {
			dhash = ComputeDHash(outPath)
		}
		_, err = p.db.Exec(`UPDATE assets SET thumb_path = ?, dhash = ?, width = COALESCE(NULLIF(width, 0), ?), height = COALESCE(NULLIF(height, 0), ?) WHERE id = ?`, outPath, dhash, w, h, job.AssetID)
		return err

	case "video":
		if p.ffmpeg == "" {
			return nil
		}
		dur := p.probeDuration(srcPath)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		seek := "00:00:01"
		if dur > 0 && dur < 1.2 {
			seek = "00:00:00"
		}
		cmd := exec.CommandContext(ctx, p.ffmpeg,
			"-y", "-loglevel", "error",
			"-ss", seek,
			"-i", srcPath,
			"-vframes", "1",
			"-vf", "scale=640:-1",
			"-q:v", "4",
			outPath,
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			// Fallback to frame 0 without scaling filter
			cmd0 := exec.CommandContext(ctx, p.ffmpeg,
				"-y", "-loglevel", "error",
				"-i", srcPath,
				"-vframes", "1",
				"-q:v", "4",
				outPath,
			)
			if out0, err2 := cmd0.CombinedOutput(); err2 != nil {
				return fmt.Errorf("ffmpeg thumb: %w (%s / %s)", err2, strings.TrimSpace(string(out)), strings.TrimSpace(string(out0)))
			}
		}
		_, _, _ = generateImageThumb(outPath, smPath, 1, 160, 70)
		dhash := ComputeDHash(smPath)
		if dhash == "" {
			dhash = ComputeDHash(outPath)
		}
		_, err := p.db.Exec(`UPDATE assets SET thumb_path = ?, dhash = ?, duration_sec = ? WHERE id = ?`, outPath, dhash, dur, job.AssetID)
		return err
	}
	return nil
}

func (p *ThumbPool) ffmpegImageThumb(srcPath, dstPath string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, p.ffmpeg,
		"-y", "-loglevel", "error",
		"-i", srcPath,
		"-vframes", "1",
		"-vf", "scale=640:-1",
		"-q:v", "4",
		dstPath,
	)
	return cmd.Run()
}

func (p *ThumbPool) probeDuration(path string) float64 {
	if p.ffprobe == "" {
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, p.ffprobe,
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "default=noprint_wrappers=1:nokey=1",
		path,
	).Output()
	if err != nil {
		return 0
	}
	f, _ := strconv.ParseFloat(strings.TrimSpace(string(out)), 64)
	return f
}

func generateImageThumb(srcPath, dstPath string, orientation, maxDim, quality int) (int, int, error) {
	f, err := os.Open(srcPath)
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()

	img, _, err := image.Decode(f)
	if err != nil {
		return 0, 0, err
	}
	img = applyOrientation(img, orientation)
	b := img.Bounds()
	origW, origH := b.Dx(), b.Dy()
	if origW == 0 || origH == 0 {
		return 0, 0, fmt.Errorf("empty image")
	}

	newW, newH := origW, origH
	if origW > maxDim || origH > maxDim {
		if origW >= origH {
			newW = maxDim
			newH = max(1, origH*maxDim/origW)
		} else {
			newH = maxDim
			newW = max(1, origW*maxDim/origH)
		}
	}

	dst := image.NewRGBA(image.Rect(0, 0, newW, newH))
	draw.CatmullRom.Scale(dst, dst.Bounds(), img, b, draw.Over, nil)

	tmpPath := dstPath + ".tmp"
	out, err := os.Create(tmpPath)
	if err != nil {
		return origW, origH, err
	}
	if err := jpeg.Encode(out, dst, &jpeg.Options{Quality: quality}); err != nil {
		out.Close()
		_ = os.Remove(tmpPath)
		return origW, origH, err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return origW, origH, err
	}
	return origW, origH, os.Rename(tmpPath, dstPath)
}

func applyOrientation(src image.Image, orient int) image.Image {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	switch orient {
	case 3: // 180
		dst := image.NewRGBA(image.Rect(0, 0, w, h))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.Set(w-1-x, h-1-y, src.At(b.Min.X+x, b.Min.Y+y))
			}
		}
		return dst
	case 6: // 90 CW
		dst := image.NewRGBA(image.Rect(0, 0, h, w))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.Set(h-1-y, x, src.At(b.Min.X+x, b.Min.Y+y))
			}
		}
		return dst
	case 8: // 270 CW
		dst := image.NewRGBA(image.Rect(0, 0, h, w))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.Set(y, w-1-x, src.At(b.Min.X+x, b.Min.Y+y))
			}
		}
		return dst
	default:
		return src
	}
}

// ComputeDHash computes a 64-bit difference hash (9x8 grayscale grid) as a 16-char hex string.
func ComputeDHash(imgPath string) string {
	if imgPath == "" {
		return ""
	}
	f, err := os.Open(imgPath)
	if err != nil {
		return ""
	}
	defer f.Close()

	src, _, err := image.Decode(f)
	if err != nil {
		return ""
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < 9 || h < 8 {
		return ""
	}

	var grid [8][9]uint32
	for gy := 0; gy < 8; gy++ {
		y0 := b.Min.Y + (gy*h)/8
		y1 := b.Min.Y + ((gy+1)*h)/8
		if y1 <= y0 {
			y1 = y0 + 1
		}
		for gx := 0; gx < 9; gx++ {
			x0 := b.Min.X + (gx*w)/9
			x1 := b.Min.X + ((gx+1)*w)/9
			if x1 <= x0 {
				x1 = x0 + 1
			}
			var sum uint64
			var count uint64
			for y := y0; y < y1; y++ {
				for x := x0; x < x1; x++ {
					r, g, bl, _ := src.At(x, y).RGBA()
					// Standard Rec.601 luma
					luma := (299*uint64(r) + 587*uint64(g) + 114*uint64(bl)) / 1000
					sum += luma
					count++
				}
			}
			if count > 0 {
				grid[gy][gx] = uint32(sum / count)
			}
		}
	}

	var hash uint64
	var bit uint
	for gy := 0; gy < 8; gy++ {
		for gx := 0; gx < 8; gx++ {
			if grid[gy][gx] < grid[gy][gx+1] {
				hash |= 1 << bit
			}
			bit++
		}
	}
	return fmt.Sprintf("%016x", hash)
}

// ComputeRGBSignature computes a 16x16x3 (768-byte) average RGB spatial signature from a thumbnail.
func ComputeRGBSignature(imgPath string) ([]uint8, bool) {
	if imgPath == "" {
		return nil, false
	}
	f, err := os.Open(imgPath)
	if err != nil {
		return nil, false
	}
	defer f.Close()

	src, _, err := image.Decode(f)
	if err != nil {
		return nil, false
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < 16 || h < 16 {
		return nil, false
	}

	sig := make([]uint8, 16*16*3)
	idx := 0
	for gy := 0; gy < 16; gy++ {
		y0 := b.Min.Y + (gy*h)/16
		y1 := b.Min.Y + ((gy+1)*h)/16
		if y1 <= y0 {
			y1 = y0 + 1
		}
		for gx := 0; gx < 16; gx++ {
			x0 := b.Min.X + (gx*w)/16
			x1 := b.Min.X + ((gx+1)*w)/16
			if x1 <= x0 {
				x1 = x0 + 1
			}
			var sr, sg, sb, count uint64
			for y := y0; y < y1; y++ {
				for x := x0; x < x1; x++ {
					r, g, bl, _ := src.At(x, y).RGBA()
					sr += uint64(r >> 8)
					sg += uint64(g >> 8)
					sb += uint64(bl >> 8)
					count++
				}
			}
			if count > 0 {
				sig[idx] = uint8(sr / count)
				sig[idx+1] = uint8(sg / count)
				sig[idx+2] = uint8(sb / count)
			}
			idx += 3
		}
	}
	return sig, true
}

// CompareRGBSignatures compares two 768-byte (16x16x3) RGB signatures and returns:
// - mad: mean absolute channel difference (0..255)
// - outlierCells: number of 16x16 cells (out of 256) with average RGB diff > 20
// - ncc: zero-mean Pearson correlation (-1..1; returns 1.0 when both images are near-flat)
func CompareRGBSignatures(a, b []uint8) (mad float64, outlierCells int, ncc float64) {
	if len(a) != 768 || len(b) != 768 {
		return 255, 256, 0
	}
	var sumDiff int
	var sumA, sumB float64
	for i := 0; i < 768; i++ {
		va, vb := int(a[i]), int(b[i])
		d := va - vb
		if d < 0 {
			d = -d
		}
		sumDiff += d
		sumA += float64(va)
		sumB += float64(vb)
	}
	for c := 0; c < 768; c += 3 {
		d0 := int(a[c]) - int(b[c])
		if d0 < 0 {
			d0 = -d0
		}
		d1 := int(a[c+1]) - int(b[c+1])
		if d1 < 0 {
			d1 = -d1
		}
		d2 := int(a[c+2]) - int(b[c+2])
		if d2 < 0 {
			d2 = -d2
		}
		if (d0+d1+d2)/3 > 20 {
			outlierCells++
		}
	}
	meanA := sumA / 768.0
	meanB := sumB / 768.0
	var num, denA, denB float64
	for i := 0; i < 768; i++ {
		da := float64(a[i]) - meanA
		db := float64(b[i]) - meanB
		num += da * db
		denA += da * da
		denB += db * db
	}
	if denA < 16*768 || denB < 16*768 {
		// Near-solid images: fall back to MAD check
		ncc = 1.0
	} else {
		ncc = num / math.Sqrt(denA*denB)
	}
	return float64(sumDiff) / 768.0, outlierCells, ncc
}
