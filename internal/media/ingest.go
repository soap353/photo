package media

import (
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
	"path/filepath"
	"strings"
	"time"

	"github.com/rwcarlsen/goexif/exif"
	"github.com/soap353/photo/internal/auth"
)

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

// SaveUpload streams r to a temp file, hashes SHA-256 for deduplication, extracts EXIF,
// and moves it into <data>/library/MM/DD/YYYY/<filename>.
func (in *Ingestor) SaveUpload(r io.Reader, origName string) (*IngestResult, error) {
	origName = sanitizeFilename(origName)
	tmpFile, err := os.CreateTemp(filepath.Join(in.dataDir, "tmp"), "up-*")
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
	n, err := io.Copy(io.MultiWriter(tmpFile, hasher), r)
	if closeErr := tmpFile.Close(); closeErr != nil && err == nil {
		err = closeErr
	}
	if err != nil {
		return nil, fmt.Errorf("stream upload: %w", err)
	}

	sum := hex.EncodeToString(hasher.Sum(nil))

	// Check SHA-256 deduplication
	var existingID, existingKind, existingName string
	err = in.db.QueryRow(`SELECT id, kind, orig_name FROM assets WHERE sha256 = ?`, sum).Scan(&existingID, &existingKind, &existingName)
	if err == nil {
		return &IngestResult{ID: existingID, Duplicate: true, Kind: existingKind, OrigName: existingName}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}

	mimeType := detectMime(tmpPath, origName)
	kind := classifyKind(mimeType, origName)

	takenAt := time.Now().UTC()
	var cameraModel string
	exifMap := map[string]any{}
	orientation := 1

	if kind == "image" {
		t, cam, orient, meta := extractEXIF(tmpPath)
		if !t.IsZero() {
			takenAt = t
		}
		cameraModel = cam
		orientation = orient
		exifMap = meta
	}

	// Managed storage layout: MM/DD/YYYY/<filename>
	relDir := filepath.Join(
		takenAt.Format("01"),
		takenAt.Format("02"),
		takenAt.Format("2006"),
	)
	destDir := filepath.Join(in.dataDir, "library", relDir)
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return nil, fmt.Errorf("mkdir library: %w", err)
	}
	destPath := uniquePath(destDir, origName)
	if err := moveFile(tmpPath, destPath); err != nil {
		return nil, fmt.Errorf("move to library: %w", err)
	}
	cleanupTmp = false

	id := auth.RandomToken(12)
	exifBytes, _ := json.Marshal(exifMap)

	_, err = in.db.Exec(`
		INSERT INTO assets(id, sha256, kind, orig_name, mime, size_bytes, storage_path, taken_at, camera_model, exif_json)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, sum, kind, origName, mimeType, n, destPath, takenAt, cameraModel, string(exifBytes),
	)
	if err != nil {
		_ = os.Remove(destPath)
		return nil, fmt.Errorf("insert asset: %w", err)
	}

	if kind == "image" || kind == "video" {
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
	if kind == "image" {
		t, cam, orient, meta := extractEXIF(fullPath)
		if !t.IsZero() {
			takenAt = t
		}
		cameraModel = cam
		orientation = orient
		exifMap = meta
	}

	id := auth.RandomToken(12)
	exifBytes, _ := json.Marshal(exifMap)
	_, err = in.db.Exec(`
		INSERT OR IGNORE INTO assets(id, sha256, kind, orig_name, mime, size_bytes, storage_path, external_folder_id, taken_at, camera_model, exif_json)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, sum, kind, origName, mimeType, info.Size(), fullPath, folderID, takenAt, cameraModel, string(exifBytes),
	)
	if err != nil {
		return false, err
	}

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
	case ".webp":
		return "image/webp"
	case ".dng", ".cr2", ".nef", ".arw", ".raf":
		return "image/x-raw"
	case ".mp4", ".m4v":
		return "video/mp4"
	case ".mov":
		return "video/quicktime"
	case ".webm":
		return "video/webm"
	case ".mkv":
		return "video/x-matroska"
	case ".avi":
		return "video/x-msvideo"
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
	case ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".svg", ".avif", ".heic", ".heif", ".dng", ".cr2", ".nef", ".arw":
		return "image"
	case ".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v", ".3gp":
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
	return taken, camera, orient, meta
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
