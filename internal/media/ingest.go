package media

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/rwcarlsen/goexif/exif"
	"github.com/rwcarlsen/goexif/tiff"
	"github.com/soap353/photo/internal/auth"
	"github.com/soap353/photo/internal/db"
)

var uploadCopyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 1024*1024) // 1 MB buffer for fast streaming uploads
		return &b
	},
}

type IngestResult struct {
	ID        string `json:"id"`
	Duplicate bool   `json:"duplicate"`
	Kind      string `json:"kind"`
	OrigName  string `json:"origName"`
}

type Ingestor struct {
	db      *sql.DB
	dataDir string
	thumbs  *ThumbPool
}

func NewIngestor(db *sql.DB, dataDir string, thumbs *ThumbPool) *Ingestor {
	_ = os.MkdirAll(filepath.Join(dataDir, "library"), 0o755)
	_ = os.MkdirAll(filepath.Join(dataDir, "tmp"), 0o755)
	return &Ingestor{db: db, dataDir: dataDir, thumbs: thumbs}
}

func (in *Ingestor) DataDir() string {
	return in.dataDir
}

func (in *Ingestor) PrimaryStorageDir() string {
	return db.GetSetting(in.db, "storage_dir", filepath.Join(in.dataDir, "library"))
}

func (in *Ingestor) MirrorDir() string {
	return strings.TrimSpace(db.GetSetting(in.db, "mirror_dir", ""))
}

type IngestOptions struct {
	ClientLastMod time.Time
	SkipMirror    bool
	SkipThumb     bool
	BatchTs       int64
	BatchSeq      int
}

// SaveUpload streams r to a temp file, hashes SHA-256 for optional deduplication, extracts full metadata,
// stores in the configured primary folder (<MM/DD/YYYY> or <YYYY/MM>), and mirrors to RAID-1 drive if enabled.
func (in *Ingestor) SaveUpload(r io.Reader, origName string, clientLastMod ...time.Time) (*IngestResult, error) {
	var opts IngestOptions
	if len(clientLastMod) > 0 {
		opts.ClientLastMod = clientLastMod[0]
	}
	return in.SaveUploadWithOptions(r, origName, opts)
}

func (in *Ingestor) SaveUploadWithOptions(r io.Reader, origName string, opts IngestOptions) (*IngestResult, error) {
	origName = sanitizeFilename(origName)
	primaryRoot := in.PrimaryStorageDir()
	tmpDir := filepath.Join(primaryRoot, ".tmp")
	if err := os.MkdirAll(tmpDir, 0o755); err != nil {
		tmpDir = filepath.Join(in.dataDir, "tmp")
	}
	tmpFile, err := os.CreateTemp(tmpDir, "up-*")
	if err != nil {
		return nil, fmt.Errorf("create temp: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := sha256.New()
	bufPtr := uploadCopyBufPool.Get().(*[]byte)
	n, err := io.CopyBuffer(io.MultiWriter(tmpFile, hasher), r, *bufPtr)
	uploadCopyBufPool.Put(bufPtr)
	if closeErr := tmpFile.Close(); closeErr != nil && err == nil {
		err = closeErr
	}
	if err != nil {
		return nil, fmt.Errorf("stream upload: %w", err)
	}

	sum := hex.EncodeToString(hasher.Sum(nil))
	dedupeEnabled := db.GetSetting(in.db, "dedupe_enabled", "true") != "false"

	// Check SHA-256 deduplication (ignoring soft-deleted trash items)
	if dedupeEnabled {
		var existingID, existingKind, existingName string
		err = in.db.QueryRow(`SELECT id, kind, orig_name FROM assets WHERE sha256 = ? AND deleted_at IS NULL`, sum).Scan(&existingID, &existingKind, &existingName)
		if err == nil {
			return &IngestResult{ID: existingID, Duplicate: true, Kind: existingKind, OrigName: existingName}, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
	}

	mimeType := detectMime(tmpPath, origName)
	kind := classifyKind(mimeType, origName)

	takenAt := time.Now().UTC()
	var origMod time.Time
	if !opts.ClientLastMod.IsZero() {
		origMod = opts.ClientLastMod.UTC()
		takenAt = origMod
	}
	var cameraModel string
	exifMap := map[string]any{}
	orientation := 1
	var probeW, probeH int
	var probeDur float64

	if kind == "image" {
		t, cam, orient, meta := extractEXIF(tmpPath)
		if !t.IsZero() {
			takenAt = t
		}
		cameraModel = cam
		orientation = orient
		exifMap = meta
	} else if kind == "video" || strings.HasPrefix(mimeType, "audio/") {
		t, w, h, dur, meta := extractFFprobeMeta(tmpPath)
		if !t.IsZero() {
			takenAt = t
		}
		probeW, probeH, probeDur = w, h, dur
		exifMap = meta
	}

	// Retain universal file metadata for every file type
	exifMap["mime"] = mimeType
	exifMap["extension"] = strings.ToLower(filepath.Ext(origName))
	exifMap["sizeBytes"] = n
	if !origMod.IsZero() {
		exifMap["fileModifiedAt"] = origMod.Format(time.RFC3339)
	}
	if (kind == "image" || kind == "video") && Detect360File(tmpPath, origName) {
		exifMap["is360"] = true
	}

	// Managed storage layout: MM/DD/YYYY (default) or YYYY/MM
	folderFmt := db.GetSetting(in.db, "folder_format", "MM/DD/YYYY")
	var relDir string
	if folderFmt == "YYYY/MM" {
		relDir = filepath.Join(takenAt.Format("2006"), takenAt.Format("01"))
	} else {
		relDir = filepath.Join(takenAt.Format("01"), takenAt.Format("02"), takenAt.Format("2006"))
	}

	destDir := filepath.Join(primaryRoot, relDir)
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return nil, fmt.Errorf("mkdir library: %w", err)
	}
	destPath := uniquePath(destDir, origName)
	if err := moveFile(tmpPath, destPath); err != nil {
		return nil, fmt.Errorf("move to library: %w", err)
	}
	cleanupTmp = false
	if !origMod.IsZero() {
		_ = os.Chtimes(destPath, origMod, origMod)
	}

	// Optional RAID-1 Mirroring: copy to secondary drive asynchronously (skipped for locked vault uploads).
	if !opts.SkipMirror {
		if mDir := in.MirrorDir(); mDir != "" {
			mirrorDest := filepath.Join(mDir, relDir, filepath.Base(destPath))
			modTime := origMod
			go func() {
				if info, err := os.Stat(mDir); err == nil && info.IsDir() {
					_ = os.MkdirAll(filepath.Dir(mirrorDest), 0o755)
					if copyFile(destPath, mirrorDest) == nil && !modTime.IsZero() {
						_ = os.Chtimes(mirrorDest, modTime, modTime)
					}
				}
			}()
		}
	}

	id := auth.RandomToken(12)
	dbHash := sum
	if !dedupeEnabled {
		dbHash = sum + ":" + id
	} else {
		// If a soft-deleted trash item holds the same sha256, namespace the trashed one so re-upload succeeds
		_, _ = in.db.Exec(`UPDATE assets SET sha256 = sha256 || ':trashed:' || id WHERE sha256 = ? AND deleted_at IS NOT NULL`, sum)
	}
	exifBytes, _ := json.Marshal(exifMap)

	batchTs := opts.BatchTs
	if batchTs <= 0 {
		batchTs = time.Now().UTC().UnixMilli()
	}

	customOrder := float64(batchTs-1700000000000)*100.0 - float64(opts.BatchSeq)
	_, err = in.db.Exec(`
		INSERT INTO assets(id, sha256, kind, orig_name, mime, size_bytes, storage_path, width, height, duration_sec, taken_at, camera_model, exif_json, batch_ts, batch_seq, custom_order)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, dbHash, kind, origName, mimeType, n, destPath, probeW, probeH, probeDur, takenAt, cameraModel, string(exifBytes), batchTs, opts.BatchSeq, customOrder,
	)
	if err != nil {
		_ = os.Remove(destPath)
		return nil, fmt.Errorf("insert asset: %w", err)
	}

	// Live / Motion Photo pairing (same base filename, photo + short .MOV/.MP4 clip)
	in.pairLivePhoto(id, kind, origName)

	if !opts.SkipThumb && (kind == "image" || kind == "video") {
		in.thumbs.Enqueue(ThumbJob{
			AssetID:     id,
			SHA256:      sum,
			Kind:        kind,
			StoragePath: destPath,
			Orientation: orientation,
		})
	}

	return &IngestResult{ID: id, Duplicate: false, Kind: kind, OrigName: origName}, nil
}

// Detect360File checks extension (.360) and XMP/MP4 spherical metadata (GPano / GSpherical / sv3d)
// in the head (256 KB) and tail (64 KB) of the file.
func Detect360File(path, origName string) bool {
	if strings.HasSuffix(strings.ToLower(origName), ".360") {
		return true
	}
	if IsVaultFile(path) {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return false
	}
	markers := [][]byte{
		[]byte("GSpherical:Spherical"),
		[]byte("GPano:ProjectionType"),
		[]byte("UsePanoramaViewer"),
		[]byte("ProjectionType>equirectangular"),
		[]byte("ProjectionType=\"equirectangular\""),
		[]byte("sv3d"),
	}
	hasMarker := func(buf []byte) bool {
		for _, m := range markers {
			if bytes.Contains(buf, m) {
				return true
			}
		}
		return false
	}
	headLen := int64(256 * 1024)
	if info.Size() < headLen {
		headLen = info.Size()
	}
	head := make([]byte, headLen)
	n, _ := io.ReadFull(f, head)
	if hasMarker(head[:n]) {
		return true
	}
	if info.Size() > headLen {
		tailLen := int64(64 * 1024)
		off := info.Size() - tailLen
		if off < headLen {
			off = headLen
			tailLen = info.Size() - off
		}
		tail := make([]byte, tailLen)
		tn, _ := f.ReadAt(tail, off)
		if hasMarker(tail[:tn]) {
			return true
		}
	}
	return false
}

// Backfill360Metadata scans existing 2:1 or .360 assets once on startup to tag is360 in exif_json.
func (in *Ingestor) Backfill360Metadata() {
	rows, err := in.db.Query(`
		SELECT id, orig_name, storage_path, exif_json
		FROM assets
		WHERE deleted_at IS NULL
		  AND kind IN ('image', 'video')
		  AND exif_json NOT LIKE '%"is360"%'
		  AND (LOWER(orig_name) LIKE '%.360' OR (width > 0 AND height > 0 AND width * 10 >= height * 19 AND width * 10 <= height * 21))`)
	if err != nil {
		return
	}
	type cand struct{ id, name, path, exifJSON string }
	var cands []cand
	for rows.Next() {
		var c cand
		if rows.Scan(&c.id, &c.name, &c.path, &c.exifJSON) == nil {
			cands = append(cands, c)
		}
	}
	rows.Close()
	for _, c := range cands {
		if !Detect360File(c.path, c.name) {
			continue
		}
		meta := map[string]any{}
		_ = json.Unmarshal([]byte(c.exifJSON), &meta)
		meta["is360"] = true
		if b, err := json.Marshal(meta); err == nil {
			_, _ = in.db.Exec(`UPDATE assets SET exif_json = ? WHERE id = ?`, string(b), c.id)
		}
	}
}

func (in *Ingestor) pairLivePhoto(id, kind, origName string) {
	ext := strings.ToLower(filepath.Ext(origName))
	switch ext {
	case ".mov", ".mp4", ".m4v", ".jpg", ".jpeg", ".heic", ".heif":
	default:
		return
	}
	base := strings.ToLower(strings.TrimSuffix(origName, filepath.Ext(origName)))
	if base == "" {
		return
	}
	if kind == "image" {
		var vidID string
		err := in.db.QueryRow(`SELECT id FROM assets WHERE kind = 'video' AND deleted_at IS NULL AND LOWER(orig_name) LIKE ? LIMIT 1`, base+".%").Scan(&vidID)
		if err == nil && vidID != "" {
			_, _ = in.db.Exec(`UPDATE assets SET live_video_id = ? WHERE id = ?`, vidID, id)
		}
	} else if kind == "video" {
		var imgID string
		err := in.db.QueryRow(`SELECT id FROM assets WHERE kind = 'image' AND deleted_at IS NULL AND live_video_id = '' AND LOWER(orig_name) LIKE ? LIMIT 1`, base+".%").Scan(&imgID)
		if err == nil && imgID != "" {
			_, _ = in.db.Exec(`UPDATE assets SET live_video_id = ? WHERE id = ?`, id, imgID)
		}
	}
}

type MirrorSyncResult struct {
	MirrorDir      string `json:"mirrorDir"`
	Online         bool   `json:"online"`
	Synced         int    `json:"synced"`
	AlreadyPresent int    `json:"alreadyPresent"`
	Failed         int    `json:"failed"`
}

// SyncMirror copies all managed non-deleted assets to the configured RAID-1 mirror drive.
func (in *Ingestor) SyncMirror() MirrorSyncResult {
	mDir := in.MirrorDir()
	res := MirrorSyncResult{MirrorDir: mDir}
	if mDir == "" {
		return res
	}
	info, err := os.Stat(mDir)
	if err != nil || !info.IsDir() {
		return res
	}
	res.Online = true

	primaryRoot := in.PrimaryStorageDir()
	defaultRoot := filepath.Join(in.dataDir, "library")

	rows, err := in.db.Query(`SELECT storage_path, taken_at, orig_name FROM assets WHERE external_folder_id IS NULL AND deleted_at IS NULL AND storage_path NOT LIKE '%.lumaenc'`)
	if err != nil {
		return res
	}
	type item struct {
		path    string
		takenAt time.Time
		name    string
	}
	var items []item
	for rows.Next() {
		var it item
		if rows.Scan(&it.path, &it.takenAt, &it.name) == nil {
			items = append(items, it)
		}
	}
	rows.Close()

	for _, it := range items {
		rel, err := filepath.Rel(primaryRoot, it.path)
		if err != nil || strings.HasPrefix(rel, "..") {
			rel, err = filepath.Rel(defaultRoot, it.path)
		}
		if err != nil || strings.HasPrefix(rel, "..") {
			rel = filepath.Join(it.takenAt.Format("01"), it.takenAt.Format("02"), it.takenAt.Format("2006"), filepath.Base(it.path))
		}
		dst := filepath.Join(mDir, rel)
		if _, err := os.Stat(dst); err == nil {
			res.AlreadyPresent++
			continue
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			res.Failed++
			continue
		}
		if err := copyFile(it.path, dst); err != nil {
			res.Failed++
		} else {
			res.Synced++
		}
	}
	return res
}

func (in *Ingestor) RemoveMirroredFile(storagePath string) {
	mDir := in.MirrorDir()
	if mDir == "" {
		return
	}
	for _, root := range []string{in.PrimaryStorageDir(), filepath.Join(in.dataDir, "library")} {
		if rel, err := filepath.Rel(root, storagePath); err == nil && !strings.HasPrefix(rel, "..") {
			_ = os.Remove(filepath.Join(mDir, rel))
			return
		}
	}
}

// PurgeExpiredTrash permanently removes assets trashed more than 7 days ago.
func (in *Ingestor) PurgeExpiredTrash() int {
	cutoff := time.Now().UTC().Add(-7 * 24 * time.Hour)
	rows, err := in.db.Query(`SELECT id, storage_path, thumb_path, sprite_path, external_folder_id FROM assets WHERE deleted_at IS NOT NULL AND deleted_at < ?`, cutoff)
	if err != nil {
		return 0
	}
	type row struct {
		id, storage, thumb, sprite string
		ext                        sql.NullString
	}
	var list []row
	for rows.Next() {
		var r row
		if rows.Scan(&r.id, &r.storage, &r.thumb, &r.sprite, &r.ext) == nil {
			list = append(list, r)
		}
	}
	rows.Close()

	for _, r := range list {
		_, _ = in.db.Exec(`DELETE FROM assets WHERE id = ?`, r.id)
		if !r.ext.Valid || r.ext.String == "" {
			_ = os.Remove(r.storage)
			in.RemoveMirroredFile(r.storage)
		}
		if r.thumb != "" {
			_ = os.Remove(r.thumb)
			_ = os.Remove(strings.TrimSuffix(r.thumb, ".jpg") + "_sm.jpg")
			if IsVaultFile(r.thumb) {
				_ = os.Remove(strings.TrimSuffix(r.thumb, "_md.lumaenc") + "_sm.lumaenc")
			}
		}
		if r.sprite != "" {
			_ = os.Remove(r.sprite)
		}
	}
	return len(list)
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".tmp"
	out, err := os.Create(tmp)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, dst)
}

// IndexExternalFile indexes an existing file on disk in-place without copying it.
func (in *Ingestor) IndexExternalFile(fullPath, folderID string, info os.FileInfo) (bool, error) {
	f, err := os.Open(fullPath)
	if err != nil {
		return false, err
	}
	hasher := sha256.New()
	if _, err := io.Copy(hasher, f); err != nil {
		f.Close()
		return false, err
	}
	f.Close()
	sum := hex.EncodeToString(hasher.Sum(nil))

	var existingID string
	if err := in.db.QueryRow(`SELECT id FROM assets WHERE sha256 = ?`, sum).Scan(&existingID); err == nil {
		return false, nil
	}

	origName := filepath.Base(fullPath)
	mimeType := detectMime(fullPath, origName)
	kind := classifyKind(mimeType, origName)

	takenAt := info.ModTime().UTC()
	var cameraModel string
	exifMap := map[string]any{}
	orientation := 1
	var probeW, probeH int
	var probeDur float64
	if kind == "image" {
		t, cam, orient, meta := extractEXIF(fullPath)
		if !t.IsZero() {
			takenAt = t
		}
		cameraModel = cam
		orientation = orient
		exifMap = meta
	} else if kind == "video" || strings.HasPrefix(mimeType, "audio/") {
		t, w, h, dur, meta := extractFFprobeMeta(fullPath)
		if !t.IsZero() {
			takenAt = t
		}
		probeW, probeH, probeDur = w, h, dur
		exifMap = meta
	}
	exifMap["mime"] = mimeType
	exifMap["extension"] = strings.ToLower(filepath.Ext(origName))
	exifMap["sizeBytes"] = info.Size()
	exifMap["fileModifiedAt"] = info.ModTime().UTC().Format(time.RFC3339)

	id := auth.RandomToken(12)
	exifBytes, _ := json.Marshal(exifMap)
	_, err = in.db.Exec(`
		INSERT OR IGNORE INTO assets(id, sha256, kind, orig_name, mime, size_bytes, storage_path, external_folder_id, width, height, duration_sec, taken_at, camera_model, exif_json)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, sum, kind, origName, mimeType, info.Size(), fullPath, folderID, probeW, probeH, probeDur, takenAt, cameraModel, string(exifBytes),
	)
	if err != nil {
		return false, err
	}
	in.pairLivePhoto(id, kind, origName)

	if kind == "image" || kind == "video" {
		in.thumbs.Enqueue(ThumbJob{
			AssetID:     id,
			SHA256:      sum,
			Kind:        kind,
			StoragePath: fullPath,
			Orientation: orientation,
		})
	}
	return true, nil
}

func detectMime(path, origName string) string {
	ext := strings.ToLower(filepath.Ext(origName))
	switch ext {
	case ".heic", ".heif":
		return "image/heic"
	case ".avif":
		return "image/avif"
	case ".webp":
		return "image/webp"
	case ".tif", ".tiff":
		return "image/tiff"
	case ".bmp":
		return "image/bmp"
	case ".tga":
		return "image/x-tga"
	case ".ico":
		return "image/x-icon"
	case ".dng", ".cr2", ".cr3", ".nef", ".nrw", ".arw", ".sr2", ".srf", ".raf", ".orf", ".rw2", ".rwl", ".pef", ".srw", ".x3f", ".3fr", ".iiq", ".erf", ".kdc", ".mrw", ".mos", ".raw":
		return "image/x-raw"
	case ".mp4", ".m4v", ".360":
		return "video/mp4"
	case ".mov":
		return "video/quicktime"
	case ".webm":
		return "video/webm"
	case ".mkv":
		return "video/x-matroska"
	case ".avi":
		return "video/x-msvideo"
	case ".wmv", ".asf":
		return "video/x-ms-wmv"
	case ".flv", ".f4v":
		return "video/x-flv"
	case ".ts", ".mts", ".m2ts":
		return "video/mp2t"
	case ".mpg", ".mpeg", ".mpe", ".vob":
		return "video/mpeg"
	case ".3gp", ".3g2":
		return "video/3gpp"
	case ".ogv":
		return "video/ogg"
	case ".mxf":
		return "application/mxf"
	}
	if m := mime.TypeByExtension(ext); m != "" {
		return strings.Split(m, ";")[0]
	}
	f, err := os.Open(path)
	if err != nil {
		return "application/octet-stream"
	}
	defer f.Close()
	buf := make([]byte, 512)
	n, _ := f.Read(buf)
	return http.DetectContentType(buf[:n])
}

func classifyKind(mimeType, origName string) string {
	if strings.HasPrefix(mimeType, "image/") {
		return "image"
	}
	if strings.HasPrefix(mimeType, "video/") {
		return "video"
	}
	ext := strings.ToLower(filepath.Ext(origName))
	switch ext {
	case ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".svg", ".avif", ".heic", ".heif",
		".tif", ".tiff", ".tga", ".ico",
		".dng", ".cr2", ".cr3", ".nef", ".arw", ".raf", ".orf", ".rw2", ".pef", ".srw", ".x3f":
		return "image"
	case ".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v", ".360", ".3gp", ".3g2",
		".wmv", ".flv", ".f4v", ".ts", ".mts", ".m2ts", ".mpg", ".mpeg", ".mpe", ".vob", ".ogv", ".divx", ".asf", ".mxf":
		return "video"
	default:
		return "file"
	}
}

func extractEXIF(path string) (time.Time, string, int, map[string]any) {
	meta := map[string]any{}
	orient := 1
	f, err := os.Open(path)
	if err != nil {
		return time.Time{}, "", orient, meta
	}
	defer f.Close()

	x, err := exif.Decode(f)
	if err != nil {
		return time.Time{}, "", orient, meta
	}

	var taken time.Time
	if dt, err := x.DateTime(); err == nil {
		taken = dt.UTC()
	}

	var makeStr, modelStr string
	if tag, err := x.Get(exif.Make); err == nil {
		makeStr, _ = tag.StringVal()
	}
	if tag, err := x.Get(exif.Model); err == nil {
		modelStr, _ = tag.StringVal()
	}
	camera := strings.TrimSpace(strings.TrimSpace(makeStr) + " " + strings.TrimSpace(modelStr))
	if strings.HasPrefix(strings.ToLower(modelStr), strings.ToLower(makeStr)) && makeStr != "" {
		camera = strings.TrimSpace(modelStr)
	}
	if camera != "" {
		meta["camera"] = camera
	}

	if tag, err := x.Get(exif.Orientation); err == nil {
		if v, err := tag.Int(0); err == nil {
			orient = v
		}
	}
	if tag, err := x.Get(exif.ISOSpeedRatings); err == nil {
		if v, err := tag.Int(0); err == nil {
			meta["iso"] = v
		}
	}
	if tag, err := x.Get(exif.FNumber); err == nil {
		if num, denom, err := tag.Rat2(0); err == nil && denom != 0 {
			meta["aperture"] = fmt.Sprintf("f/%.1f", float64(num)/float64(denom))
		}
	}
	if tag, err := x.Get(exif.ExposureTime); err == nil {
		if num, denom, err := tag.Rat2(0); err == nil && denom != 0 {
			if num < denom {
				meta["shutter"] = fmt.Sprintf("1/%ds", denom/max64(1, num))
			} else {
				meta["shutter"] = fmt.Sprintf("%.1fs", float64(num)/float64(denom))
			}
		}
	}
	if tag, err := x.Get(exif.FocalLength); err == nil {
		if num, denom, err := tag.Rat2(0); err == nil && denom != 0 {
			meta["focalLength"] = fmt.Sprintf("%.0fmm", float64(num)/float64(denom))
		}
	}
	if lat, lon, err := x.LatLong(); err == nil {
		meta["lat"] = lat
		meta["lon"] = lon
	}

	// Walk and retain ALL remaining EXIF tags
	_ = x.Walk(exifWalker(func(name exif.FieldName, tag *tiff.Tag) error {
		key := string(name)
		if _, exists := meta[key]; exists {
			return nil
		}
		val := strings.TrimSpace(strings.Trim(tag.String(), `"`))
		if val != "" && len(val) <= 200 {
			meta[key] = val
		}
		return nil
	}))
	return taken, camera, orient, meta
}

type exifWalker func(name exif.FieldName, tag *tiff.Tag) error

func (f exifWalker) Walk(name exif.FieldName, tag *tiff.Tag) error {
	return f(name, tag)
}

func extractFFprobeMeta(path string) (time.Time, int, int, float64, map[string]any) {
	meta := map[string]any{}
	ffprobe := FindBestTool("ffprobe")
	if ffprobe == "" {
		return time.Time{}, 0, 0, 0, meta
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, ffprobe,
		"-v", "quiet",
		"-print_format", "json",
		"-show_format",
		"-show_streams",
		path,
	).Output()
	if err != nil {
		return time.Time{}, 0, 0, 0, meta
	}
	var parsed struct {
		Format struct {
			FormatLongName string            `json:"format_long_name"`
			Duration       string            `json:"duration"`
			BitRate        string            `json:"bit_rate"`
			Tags           map[string]string `json:"tags"`
		} `json:"format"`
		Streams []struct {
			CodecType  string `json:"codec_type"`
			CodecName  string `json:"codec_name"`
			Width      int    `json:"width"`
			Height     int    `json:"height"`
			RFrameRate string `json:"r_frame_rate"`
			SampleRate string `json:"sample_rate"`
			Channels   int    `json:"channels"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return time.Time{}, 0, 0, 0, meta
	}
	if parsed.Format.FormatLongName != "" {
		meta["container"] = parsed.Format.FormatLongName
	}
	if parsed.Format.BitRate != "" {
		meta["bitRate"] = parsed.Format.BitRate
	}
	var dur float64
	_, _ = fmt.Sscanf(parsed.Format.Duration, "%f", &dur)
	var taken time.Time
	for k, v := range parsed.Format.Tags {
		if v != "" && len(v) <= 200 {
			meta["tag."+k] = v
		}
		if strings.EqualFold(k, "creation_time") && taken.IsZero() {
			if t, err := time.Parse(time.RFC3339, v); err == nil {
				taken = t.UTC()
			}
		}
	}
	var w, h int
	for _, st := range parsed.Streams {
		if st.CodecType == "video" && w == 0 {
			w, h = st.Width, st.Height
			if st.CodecName != "" {
				meta["videoCodec"] = st.CodecName
			}
			if st.RFrameRate != "" {
				meta["frameRate"] = st.RFrameRate
			}
		}
		if st.CodecType == "audio" {
			if st.CodecName != "" {
				meta["audioCodec"] = st.CodecName
			}
			if st.SampleRate != "" {
				meta["audioSampleRate"] = st.SampleRate + " Hz"
			}
			if st.Channels > 0 {
				meta["audioChannels"] = st.Channels
			}
		}
	}
	return taken, w, h, dur, meta
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func sanitizeFilename(name string) string {
	name = filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == ".." {
		return "upload.bin"
	}
	return name
}

func uniquePath(dir, name string) string {
	full := filepath.Join(dir, name)
	if _, err := os.Stat(full); errors.Is(err, os.ErrNotExist) {
		return full
	}
	ext := filepath.Ext(name)
	base := strings.TrimSuffix(name, ext)
	for i := 1; i < 10000; i++ {
		cand := filepath.Join(dir, fmt.Sprintf("%s_%d%s", base, i, ext))
		if _, err := os.Stat(cand); errors.Is(err, os.ErrNotExist) {
			return cand
		}
	}
	return filepath.Join(dir, auth.RandomToken(6)+ext)
}

func moveFile(src, dst string) error {
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Remove(src)
}
