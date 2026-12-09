package api

import (
	"archive/zip"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/bits"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/soap353/photo/internal/auth"
	"github.com/soap353/photo/internal/db"
	"github.com/soap353/photo/internal/media"
)

func (s *Server) registerFeatureRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/events", s.requireAuth(s.handleEvents))
	mux.HandleFunc("GET /api/assets/{id}/stream", s.requireAuth(s.handleStreamVideo))
	mux.HandleFunc("GET /api/assets/{id}/track/{idx}", s.requireAuth(s.handleServeVideoTrack))
	mux.HandleFunc("GET /api/assets/{id}/zip-list", s.requireAuth(s.handleZipList))
	mux.HandleFunc("POST /api/assets/batch", s.requireAuth(s.handleBatchAssets))
	mux.HandleFunc("POST /api/assets/batch/zip", s.requireAuth(s.handleBatchZip))
	mux.HandleFunc("POST /api/assets/reorder", s.requireAuth(s.handleReorderAssets))
	mux.HandleFunc("POST /api/albums/{id}/reorder", s.requireAuth(s.handleReorderAlbumAssets))

	mux.HandleFunc("GET /api/memories", s.requireAuth(s.handleMemories))
	mux.HandleFunc("GET /api/cleanup", s.requireAuth(s.handleCleanup))

	mux.HandleFunc("GET /api/trash", s.requireAuth(s.handleListTrash))
	mux.HandleFunc("POST /api/trash/{id}/restore", s.requireAuth(s.handleRestoreTrash))
	mux.HandleFunc("DELETE /api/trash/{id}", s.requireAuth(s.handlePermanentDelete))
	mux.HandleFunc("POST /api/trash/empty", s.requireAuth(s.handleEmptyTrash))

	mux.HandleFunc("GET /api/settings", s.requireAuth(s.handleGetSettings))
	mux.HandleFunc("PATCH /api/settings", s.requireAuth(s.handlePatchSettings))
	mux.HandleFunc("POST /api/settings/auth", s.requireAuth(s.handleChangeAuth))
	mux.HandleFunc("POST /api/settings/mirror/sync", s.requireAuth(s.handleSyncMirror))
	mux.HandleFunc("POST /api/settings/thumbs/regenerate", s.requireAuth(s.handleRegenerateThumbs))
	mux.HandleFunc("POST /api/settings/thumbs/clear", s.requireAuth(s.handleClearThumbs))
	mux.HandleFunc("GET /api/settings/disk", s.requireAuth(s.handleDiskStats))
	mux.HandleFunc("POST /api/system/pick-folder", s.requireAuth(s.handlePickFolder))
	mux.HandleFunc("GET /api/system/update/check", s.requireAuth(s.handleCheckUpdate))
	mux.HandleFunc("POST /api/system/update/apply", s.requireAuth(s.handleApplyUpdate))
	mux.HandleFunc("POST /api/system/restart", s.requireAuth(s.handleRestart))
	mux.HandleFunc("POST /api/system/shutdown", s.requireAuth(s.handleShutdown))
}

// handleStreamVideo transcodes non-browser-native video formats (e.g. MKV, AVI, HEVC MOV) on the fly to fragmented MP4.
func (s *Server) handleStreamVideo(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canAccessAsset(r, id) {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	var storagePath, kind, origName string
	if err := s.db.QueryRow(`SELECT storage_path, kind, orig_name FROM assets WHERE id = ? AND deleted_at IS NULL`, id).Scan(&storagePath, &kind, &origName); err != nil || (kind != "video" && !strings.HasSuffix(strings.ToLower(origName), ".360")) {
		writeErr(w, http.StatusNotFound, "video not found")
		return
	}
	ffmpeg := s.thumbs.FFmpegPath()
	if ffmpeg == "" {
		writeErr(w, http.StatusNotImplemented, "ffmpeg not available for transcoding")
		return
	}
	inputArg := storagePath
	var vaultCloser io.Closer
	var vaultStdin io.Reader
	if media.IsVaultFile(storagePath) {
		key, _ := s.resolveAssetKey(id)
		if !key.Valid() {
			writeErr(w, http.StatusForbidden, "album_locked")
			return
		}
		vr, _, err := media.OpenVaultReaderPQ(storagePath, key)
		if err != nil {
			writeErr(w, http.StatusNotFound, "vault video missing")
			return
		}
		vaultCloser = vr
		vaultStdin = vr
		inputArg = "pipe:0"
		defer vaultCloser.Close()
	}

	trackParam := r.URL.Query().Get("track")
	quality := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	startSec, _ := strconv.ParseFloat(r.URL.Query().Get("start"), 64)
	var maxHeight int
	var maxRate, bufSize string
	switch quality {
	case "720p":
		maxHeight = 720
		maxRate, bufSize = "3500k", "7M"
	case "1080p":
		maxHeight = 1080
		maxRate, bufSize = "8M", "16M"
	}

	enc := s.thumbs.HWEncoder()
	args := []string{"-loglevel", "error"}
	if enc == "h264_vaapi" {
		args = append(args, "-vaapi_device", "/dev/dri/renderD128")
	}
	if startSec > 0.5 && inputArg != "pipe:0" {
		args = append(args, "-ss", fmt.Sprintf("%.2f", startSec))
	}
	args = append(args, "-i", inputArg)
	if trackParam != "" {
		if idx, err := strconv.Atoi(trackParam); err == nil && idx >= 0 && idx <= 5 {
			args = append(args, "-map", fmt.Sprintf("0:v:%d", idx), "-an")
		}
	}
	scaleFilter := ""
	if maxHeight > 0 {
		scaleFilter = fmt.Sprintf("scale=-2:min(%d\\,ih)", maxHeight)
	}
	switch enc {
	case "h264_nvenc":
		if scaleFilter != "" {
			args = append(args, "-vf", scaleFilter)
		}
		args = append(args, "-c:v", "h264_nvenc", "-preset", "p2", "-rc", "vbr", "-cq", "24", "-pix_fmt", "yuv420p")
	case "h264_qsv":
		if scaleFilter != "" {
			args = append(args, "-vf", scaleFilter)
		}
		args = append(args, "-c:v", "h264_qsv", "-preset", "veryfast", "-global_quality", "24", "-pix_fmt", "nv12")
	case "h264_amf":
		if scaleFilter != "" {
			args = append(args, "-vf", scaleFilter)
		}
		args = append(args, "-c:v", "h264_amf", "-quality", "speed", "-pix_fmt", "yuv420p")
	case "h264_videotoolbox":
		if scaleFilter != "" {
			args = append(args, "-vf", scaleFilter)
		}
		args = append(args, "-c:v", "h264_videotoolbox", "-q:v", "65", "-pix_fmt", "yuv420p")
	case "h264_vaapi":
		vf := "format=nv12,hwupload"
		if scaleFilter != "" {
			vf = scaleFilter + "," + vf
		}
		args = append(args, "-vf", vf, "-c:v", "h264_vaapi", "-qp", "24")
	case "h264_v4l2m2m":
		if scaleFilter != "" {
			args = append(args, "-vf", scaleFilter)
		}
		args = append(args, "-c:v", "h264_v4l2m2m", "-b:v", "6M", "-pix_fmt", "yuv420p")
	default:
		if scaleFilter != "" {
			args = append(args, "-vf", scaleFilter)
		}
		args = append(args, "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-crf", "24", "-pix_fmt", "yuv420p")
	}
	if maxRate != "" {
		args = append(args, "-maxrate", maxRate, "-bufsize", bufSize)
	}
	args = append(args, "-g", "48")
	if trackParam == "" {
		args = append(args, "-c:a", "aac", "-b:a", "128k")
	}
	args = append(args,
		"-movflags", "frag_keyframe+empty_moov+default_base_moof",
		"-f", "mp4",
		"pipe:1",
	)
	cmd := exec.CommandContext(r.Context(), ffmpeg, args...)
	if vaultStdin != nil {
		cmd.Stdin = vaultStdin
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := cmd.Start(); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.Copy(w, stdout)
	_ = cmd.Wait()
}

// handleServeVideoTrack extracts a secondary video track (e.g. GoPro MAX .360 track 0:v:1) via lossless stream copy (-c:v copy)
// and caches the remuxed MP4 on disk for instant HTTP Range seeking.
func (s *Server) handleServeVideoTrack(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canAccessAsset(r, id) {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	idx, err := strconv.Atoi(r.PathValue("idx"))
	if err != nil || idx < 0 || idx > 5 {
		writeErr(w, http.StatusBadRequest, "invalid track index")
		return
	}
	var storagePath, kind, origName string
	if err := s.db.QueryRow(`SELECT storage_path, kind, orig_name FROM assets WHERE id = ? AND deleted_at IS NULL`, id).Scan(&storagePath, &kind, &origName); err != nil || (kind != "video" && !strings.HasSuffix(strings.ToLower(origName), ".360")) {
		writeErr(w, http.StatusNotFound, "video not found")
		return
	}
	ffmpeg := s.thumbs.FFmpegPath()
	if ffmpeg == "" {
		writeErr(w, http.StatusNotImplemented, "ffmpeg not available")
		return
	}

	if media.IsVaultFile(storagePath) {
		key, _ := s.resolveAssetKey(id)
		if !key.Valid() {
			writeErr(w, http.StatusForbidden, "album_locked")
			return
		}
		vr, _, err := media.OpenVaultReaderPQ(storagePath, key)
		if err != nil {
			writeErr(w, http.StatusNotFound, "vault video missing")
			return
		}
		tmpIn, err := os.CreateTemp("", "luma-v360-in-*.mp4")
		if err != nil {
			vr.Close()
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		inPath := tmpIn.Name()
		defer os.Remove(inPath)
		_, copyErr := io.Copy(tmpIn, vr)
		vr.Close()
		tmpIn.Close()
		if copyErr != nil {
			writeErr(w, http.StatusInternalServerError, copyErr.Error())
			return
		}
		tmpOut := inPath + ".track.mp4"
		defer os.Remove(tmpOut)
		cmd := exec.CommandContext(r.Context(), ffmpeg,
			"-y", "-loglevel", "error",
			"-i", inPath,
			"-map", fmt.Sprintf("0:v:%d", idx),
			"-an", "-c:v", "copy",
			"-movflags", "+faststart",
			"-f", "mp4", tmpOut,
		)
		if err := cmd.Run(); err != nil {
			writeErr(w, http.StatusNotFound, "video track not found")
			return
		}
		f, err := os.Open(tmpOut)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		defer f.Close()
		info, _ := f.Stat()
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("Cache-Control", "no-store")
		http.ServeContent(w, r, fmt.Sprintf("track-%d.mp4", idx), info.ModTime(), f)
		return
	}

	cacheDir := filepath.Join(s.ingestor.PrimaryStorageDir(), ".tracks")
	_ = os.MkdirAll(cacheDir, 0o755)
	cachePath := filepath.Join(cacheDir, fmt.Sprintf("%s-track%d.mp4", id, idx))
	if _, err := os.Stat(cachePath); err != nil {
		tmpOut := fmt.Sprintf("%s.tmp-%d.mp4", cachePath, time.Now().UnixNano())
		cmd := exec.CommandContext(r.Context(), ffmpeg,
			"-y", "-loglevel", "error",
			"-i", storagePath,
			"-map", fmt.Sprintf("0:v:%d", idx),
			"-an", "-c:v", "copy",
			"-movflags", "+faststart",
			"-f", "mp4", tmpOut,
		)
		if err := cmd.Run(); err != nil {
			_ = os.Remove(tmpOut)
			writeErr(w, http.StatusNotFound, "video track not found")
			return
		}
		if err := os.Rename(tmpOut, cachePath); err != nil {
			_ = os.Remove(tmpOut)
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
	}

	f, err := os.Open(cachePath)
	if err != nil {
		writeErr(w, http.StatusNotFound, "track missing")
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	http.ServeContent(w, r, fmt.Sprintf("track-%d.mp4", idx), info.ModTime(), f)
}

// --- Batch Operations ---

func (s *Server) handleBatchAssets(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Action        string   `json:"action"` // favorite | unfavorite | trash | album | tag | shift_time | rename
		AssetIDs      []string `json:"assetIds"`
		AlbumID       string   `json:"albumId"`
		Tag           string   `json:"tag"`
		OffsetMinutes int      `json:"offsetMinutes"`
		SetDate       string   `json:"setDate"`
		Pattern       string   `json:"pattern"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if len(body.AssetIDs) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"affected": 0})
		return
	}

	tx, err := s.db.Begin()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "db transaction failed")
		return
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()

	switch body.Action {
	case "favorite", "unfavorite":
		val := 1
		if body.Action == "unfavorite" {
			val = 0
		}
		for _, id := range body.AssetIDs {
			_, _ = tx.Exec(`UPDATE assets SET is_favorite = ? WHERE id = ?`, val, id)
		}
	case "trash":
		now := time.Now().UTC()
		for _, id := range body.AssetIDs {
			_, _ = tx.Exec(`UPDATE assets SET deleted_at = ? WHERE id = ?`, now, id)
		}
	case "album":
		if body.AlbumID == "" {
			writeErr(w, http.StatusBadRequest, "albumId required")
			return
		}
		for _, id := range body.AssetIDs {
			_, _ = tx.Exec(`INSERT OR IGNORE INTO album_assets(album_id, asset_id) VALUES (?, ?)`, body.AlbumID, id)
		}
	case "tag":
		raw := strings.TrimSpace(body.Tag)
		if raw == "" {
			writeErr(w, http.StatusBadRequest, "tag required")
			return
		}
		// Support comma-separated bulk tags in a single step
		parts := strings.Split(raw, ",")
		for _, p := range parts {
			name := strings.TrimSpace(p)
			if name == "" {
				continue
			}
			var tagID string
			err := tx.QueryRow(`SELECT id FROM tags WHERE LOWER(name) = LOWER(?)`, name).Scan(&tagID)
			if errors.Is(err, sql.ErrNoRows) {
				tagID = auth.RandomToken(8)
				_, _ = tx.Exec(`INSERT INTO tags(id, name) VALUES (?, ?)`, tagID, name)
			}
			for _, id := range body.AssetIDs {
				_, _ = tx.Exec(`INSERT OR IGNORE INTO asset_tags(asset_id, tag_id) VALUES (?, ?)`, id, tagID)
			}
		}
	case "shift_time":
		var fixedTime time.Time
		if body.SetDate != "" {
			for _, layout := range []string{time.RFC3339, "2006-01-02T15:04", "2006-01-02 15:04", "2006-01-02"} {
				if parsed, pErr := time.ParseInLocation(layout, strings.TrimSpace(body.SetDate), time.Local); pErr == nil {
					fixedTime = parsed.UTC()
					break
				}
			}
			if fixedTime.IsZero() {
				writeErr(w, http.StatusBadRequest, "invalid setDate")
				return
			}
		}
		delta := time.Duration(body.OffsetMinutes) * time.Minute
		for _, id := range body.AssetIDs {
			if !fixedTime.IsZero() {
				_, _ = tx.Exec(`UPDATE assets SET taken_at = ? WHERE id = ?`, fixedTime, id)
			} else if delta != 0 {
				var cur time.Time
				if tx.QueryRow(`SELECT taken_at FROM assets WHERE id = ?`, id).Scan(&cur) == nil {
					_, _ = tx.Exec(`UPDATE assets SET taken_at = ? WHERE id = ?`, cur.Add(delta).UTC(), id)
				}
			}
		}
	case "rename":
		pat := strings.TrimSpace(body.Pattern)
		if pat == "" {
			writeErr(w, http.StatusBadRequest, "pattern required")
			return
		}
		padWidth := 3
		if len(body.AssetIDs) >= 1000 {
			padWidth = 4
		}
		hasCounter := strings.Contains(pat, "{n}") || strings.Contains(pat, "{0n}")
		hasName := strings.Contains(pat, "{name}")
		for idx, id := range body.AssetIDs {
			var origName string
			var takenAt time.Time
			if tx.QueryRow(`SELECT orig_name, taken_at FROM assets WHERE id = ?`, id).Scan(&origName, &takenAt) != nil {
				continue
			}
			ext := filepath.Ext(origName)
			base := strings.TrimSuffix(origName, ext)
			newName := pat
			newName = strings.ReplaceAll(newName, "{name}", base)
			newName = strings.ReplaceAll(newName, "{date}", takenAt.Local().Format("2006-01-02"))
			newName = strings.ReplaceAll(newName, "{0n}", fmt.Sprintf("%0*d", padWidth, idx+1))
			newName = strings.ReplaceAll(newName, "{n}", strconv.Itoa(idx+1))
			if !hasCounter && !hasName && len(body.AssetIDs) > 1 {
				newName = fmt.Sprintf("%s_%0*d", newName, padWidth, idx+1)
			}
			if filepath.Ext(newName) == "" && ext != "" {
				newName += ext
			}
			newName = filepath.Base(strings.TrimSpace(newName))
			if newName != "" && newName != "." {
				_, _ = tx.Exec(`UPDATE assets SET orig_name = ? WHERE id = ?`, newName, id)
			}
		}
	default:
		writeErr(w, http.StatusBadRequest, "unknown batch action")
		return
	}
	if err := tx.Commit(); err != nil {
		writeErr(w, http.StatusInternalServerError, "batch commit failed")
		return
	}
	committed = true
	if body.Action == "album" && s.isAlbumLocked(body.AlbumID) {
		for _, id := range body.AssetIDs {
			s.lockAssetInAlbum(body.AlbumID, id)
		}
	}
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"affected": len(body.AssetIDs)})
}

func (s *Server) handleBatchZip(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AssetIDs []string `json:"assetIds"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.AssetIDs) == 0 {
		writeErr(w, http.StatusBadRequest, "assetIds required")
		return
	}

	type fileRec struct {
		id, path, name string
	}
	var files []fileRec
	for _, id := range body.AssetIDs {
		if !s.canAccessAsset(r, id) {
			continue
		}
		var p, n string
		if s.db.QueryRow(`SELECT storage_path, orig_name FROM assets WHERE id = ? AND deleted_at IS NULL`, id).Scan(&p, &n) == nil {
			files = append(files, fileRec{id, p, n})
		}
	}
	if len(files) == 0 {
		writeErr(w, http.StatusNotFound, "no accessible files")
		return
	}

	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="luma-selection-%s.zip"`, time.Now().Format("01-02-2006")))
	zw := zip.NewWriter(w)
	defer zw.Close()

	usedNames := map[string]int{}
	for _, rec := range files {
		var rc io.ReadCloser
		if media.IsVaultFile(rec.path) {
			key, _ := s.resolveAssetKey(rec.id)
			if !key.Valid() {
				continue
			}
			vr, _, err := media.OpenVaultReaderPQ(rec.path, key)
			if err != nil {
				continue
			}
			rc = vr
		} else {
			f, err := os.Open(rec.path)
			if err != nil {
				continue
			}
			rc = f
		}
		name := rec.name
		if c := usedNames[name]; c > 0 {
			ext := filepath.Ext(name)
			name = fmt.Sprintf("%s_%d%s", strings.TrimSuffix(name, ext), c, ext)
		}
		usedNames[rec.name]++

		// Store without heavy deflate on already-compressed media (fast + zero CPU/RAM spike)
		hdr := &zip.FileHeader{Name: name, Method: zip.Store, Modified: time.Now()}
		entry, err := zw.CreateHeader(hdr)
		if err == nil {
			_, _ = io.Copy(entry, rc)
		}
		rc.Close()
	}
}

// --- "On This Day" Memories ---

func (s *Server) handleMemories(w http.ResponseWriter, r *http.Request) {
	now := time.Now()
	mmdd := now.Format("01-02")
	curYear := now.Format("2006")

	assets, err := s.queryAssets(`
		SELECT `+assetColsA+`
		FROM assets a
		WHERE a.deleted_at IS NULL
		  AND a.kind IN ('image', 'video')
		  AND strftime('%m-%d', a.taken_at) = ?
		  AND strftime('%Y', a.taken_at) < ?
		  AND NOT EXISTS (
			SELECT 1 FROM album_assets aa JOIN albums al ON al.id = aa.album_id
			WHERE aa.asset_id = a.id AND al.password_hash != '' AND al.hide_from_timeline = 1
		  )
		ORDER BY a.taken_at DESC LIMIT 40`, mmdd, curYear)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"date":   now.Format("01/02"),
		"count":  len(assets),
		"assets": assets,
	})
}

// --- Trash / 30-Day Soft Delete ---

func (s *Server) handleListTrash(w http.ResponseWriter, r *http.Request) {
	rows, err := s.db.Query(`
		SELECT id, kind, orig_name, size_bytes, deleted_at
		FROM assets WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC`)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, kind, name string
		var size int64
		var delAt time.Time
		if rows.Scan(&id, &kind, &name, &size, &delAt) == nil {
			daysLeft := 7 - int(time.Since(delAt).Hours()/24)
			if daysLeft < 0 {
				daysLeft = 0
			}
			out = append(out, map[string]any{
				"id":        id,
				"kind":      kind,
				"origName":  name,
				"sizeBytes": size,
				"deletedAt": delAt.UTC().Format(time.RFC3339),
				"daysLeft":  daysLeft,
			})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": out})
}

func (s *Server) handleRestoreTrash(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	_, err := s.db.Exec(`UPDATE assets SET deleted_at = NULL WHERE id = ?`, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) permanentDeleteAsset(id string) {
	var storagePath, thumbPath, spritePath string
	var extID sql.NullString
	err := s.db.QueryRow(`SELECT storage_path, thumb_path, sprite_path, external_folder_id FROM assets WHERE id = ?`, id).Scan(&storagePath, &thumbPath, &spritePath, &extID)
	if err != nil {
		return
	}
	_, _ = s.db.Exec(`DELETE FROM assets WHERE id = ?`, id)
	if !extID.Valid || extID.String == "" {
		_ = os.Remove(storagePath)
		s.ingestor.RemoveMirroredFile(storagePath)
	}
	if thumbPath != "" {
		_ = os.Remove(thumbPath)
		_ = os.Remove(strings.TrimSuffix(thumbPath, ".jpg") + "_sm.jpg")
		if media.IsVaultFile(thumbPath) {
			_ = os.Remove(strings.TrimSuffix(thumbPath, "_md.lumaenc") + "_sm.lumaenc")
		}
	}
	if spritePath != "" {
		_ = os.Remove(spritePath)
	}
}

func (s *Server) handlePermanentDelete(w http.ResponseWriter, r *http.Request) {
	s.permanentDeleteAsset(r.PathValue("id"))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleEmptyTrash(w http.ResponseWriter, r *http.Request) {
	rows, err := s.db.Query(`SELECT id FROM assets WHERE deleted_at IS NOT NULL`)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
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
		s.permanentDeleteAsset(id)
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": len(ids)})
}

// --- Cleanup Manager (Largest Files & Near-Duplicates) ---

type duplicateGroup struct {
	Reason string     `json:"reason"`
	Assets []AssetDTO `json:"assets"`
}

func (s *Server) handleCleanup(w http.ResponseWriter, r *http.Request) {
	largest, _ := s.queryAssets(`
		SELECT ` + assetColsA + `
		FROM assets a WHERE a.deleted_at IS NULL ORDER BY a.size_bytes DESC LIMIT 20`)

	// Lazily backfill missing dhash values from existing small thumbnails (up to 500 per scan)
	type backfillRow struct {
		id        string
		thumbPath string
	}
	var toBackfill []backfillRow
	if rows, err := s.db.Query(`SELECT id, thumb_path FROM assets WHERE deleted_at IS NULL AND dhash = '' AND thumb_path != '' AND kind IN ('image', 'video') LIMIT 500`); err == nil {
		for rows.Next() {
			var br backfillRow
			if rows.Scan(&br.id, &br.thumbPath) == nil {
				toBackfill = append(toBackfill, br)
			}
		}
		rows.Close()
	}
	for _, br := range toBackfill {
		smPath := strings.TrimSuffix(br.thumbPath, ".jpg") + "_sm.jpg"
		dh := media.ComputeDHash(smPath)
		if dh == "" {
			dh = media.ComputeDHash(br.thumbPath)
		}
		if dh != "" {
			_, _ = s.db.Exec(`UPDATE assets SET dhash = ? WHERE id = ?`, dh, br.id)
		}
	}

	// Scan all non-deleted assets for visual + metadata duplicates
	type scanItem struct {
		id        string
		kind      string
		origName  string
		size      int64
		width     int
		height    int
		hash      uint64
		hasHash   bool
		thumbPath string
	}
	var items []scanItem
	if rows, err := s.db.Query(`SELECT id, kind, orig_name, size_bytes, width, height, dhash, thumb_path FROM assets WHERE deleted_at IS NULL`); err == nil {
		for rows.Next() {
			var it scanItem
			var dhStr string
			if rows.Scan(&it.id, &it.kind, &it.origName, &it.size, &it.width, &it.height, &dhStr, &it.thumbPath) == nil {
				if len(dhStr) == 16 {
					if v, perr := strconv.ParseUint(dhStr, 16, 64); perr == nil {
						it.hash = v
						it.hasHash = true
					}
				}
				items = append(items, it)
			}
		}
		rows.Close()
	}

	type rawGroup struct {
		reason  string
		indices []int
		wasted  int64
	}
	var rawGroups []rawGroup
	grouped := make([]bool, len(items))

	sigCache := make(map[int][]uint8)
	sigTried := make(map[int]bool)
	getSig := func(idx int) ([]uint8, bool) {
		if sigTried[idx] {
			s, ok := sigCache[idx]
			return s, ok
		}
		sigTried[idx] = true
		tp := items[idx].thumbPath
		if tp == "" {
			return nil, false
		}
		sm := strings.TrimSuffix(tp, ".jpg") + "_sm.jpg"
		sig, ok := media.ComputeRGBSignature(sm)
		if !ok {
			sig, ok = media.ComputeRGBSignature(tp)
		}
		if ok {
			sigCache[idx] = sig
		}
		return sig, ok
	}

	compatibleAR := func(ia, ib scanItem, maxDiff float64) bool {
		if ia.width > 0 && ia.height > 0 && ib.width > 0 && ib.height > 0 {
			arA := float64(ia.width) / float64(ia.height)
			arB := float64(ib.width) / float64(ib.height)
			return math.Abs(arA-arB) <= maxDiff
		}
		return true
	}

	// 1. Strict visual duplicate detection:
	//    dHash <= 2 bits, aspect ratio diff <= 0.06, 16x16 RGB MAD <= 7.0,
	//    <= 4 outlier cells (>20/255 diff) out of 256, and Pearson NCC >= 0.990.
	var hashedIdx []int
	for i, it := range items {
		if it.hasHash && (it.kind == "image" || it.kind == "video") {
			hashedIdx = append(hashedIdx, i)
		}
	}
	for a := 0; a < len(hashedIdx); a++ {
		idxA := hashedIdx[a]
		if grouped[idxA] {
			continue
		}
		ia := items[idxA]
		cluster := []int{idxA}
		maxDist := 0
		maxMAD := 0.0

		for b := a + 1; b < len(hashedIdx); b++ {
			idxB := hashedIdx[b]
			if grouped[idxB] {
				continue
			}
			ib := items[idxB]
			if ia.kind != ib.kind || !compatibleAR(ia, ib, 0.06) {
				continue
			}
			dist := bits.OnesCount64(ia.hash ^ ib.hash)
			if dist > 2 {
				continue
			}
			sigA, okA := getSig(idxA)
			sigB, okB := getSig(idxB)
			if !okA || !okB {
				if dist > 0 {
					continue
				}
			} else {
				mad, outliers, ncc := media.CompareRGBSignatures(sigA, sigB)
				if mad > 7.0 || outliers > 4 || ncc < 0.990 {
					continue
				}
				if mad > maxMAD {
					maxMAD = mad
				}
			}
			cluster = append(cluster, idxB)
			if dist > maxDist {
				maxDist = dist
			}
		}

		if len(cluster) >= 2 {
			for _, idx := range cluster {
				grouped[idx] = true
			}
			reason := "Re-encoded / resized duplicate"
			if maxDist == 0 && maxMAD <= 3.0 {
				reason = "Visually identical"
			}
			rawGroups = append(rawGroups, rawGroup{reason: reason, indices: cluster})
		}
	}

	// 2. Identical non-trivial file size (> 10 KB) — only for non-media files or assets without visual hashes
	bySize := make(map[int64][]int)
	for i, it := range items {
		if !grouped[i] && !it.hasHash && it.size > 10240 {
			bySize[it.size] = append(bySize[it.size], i)
		}
	}
	for _, idxs := range bySize {
		if len(idxs) < 2 {
			continue
		}
		for _, idx := range idxs {
			grouped[idx] = true
		}
		rawGroups = append(rawGroups, rawGroup{reason: "Same file size", indices: idxs})
	}

	// 3. Identical filename (case-insensitive) — only for non-media files or assets without visual hashes
	byName := make(map[string][]int)
	for i, it := range items {
		if !grouped[i] && !it.hasHash && it.origName != "" {
			key := strings.ToLower(it.origName)
			byName[key] = append(byName[key], i)
		}
	}
	for _, idxs := range byName {
		if len(idxs) < 2 {
			continue
		}
		for _, idx := range idxs {
			grouped[idx] = true
		}
		rawGroups = append(rawGroups, rawGroup{reason: "Same filename", indices: idxs})
	}

	// Sort each group so highest-resolution / largest copy is first ("Best"), compute wasted space
	for gi := range rawGroups {
		idxs := rawGroups[gi].indices
		sort.Slice(idxs, func(a, b int) bool {
			ia, ib := items[idxs[a]], items[idxs[b]]
			pxA, pxB := ia.width*ia.height, ib.width*ib.height
			if pxA != pxB {
				return pxA > pxB
			}
			return ia.size > ib.size
		})
		var total int64
		for _, idx := range idxs {
			total += items[idx].size
		}
		rawGroups[gi].wasted = total - items[idxs[0]].size
	}
	sort.Slice(rawGroups, func(a, b int) bool {
		return rawGroups[a].wasted > rawGroups[b].wasted
	})
	if len(rawGroups) > 50 {
		rawGroups = rawGroups[:50]
	}

	// Hydrate full Asset objects in one batched query
	idSet := make(map[string]struct{})
	var allIDs []string
	for _, g := range rawGroups {
		for _, idx := range g.indices {
			id := items[idx].id
			if _, ok := idSet[id]; !ok {
				idSet[id] = struct{}{}
				allIDs = append(allIDs, id)
			}
		}
	}

	byID := make(map[string]AssetDTO, len(allIDs))
	if len(allIDs) > 0 {
		placeholders := strings.TrimRight(strings.Repeat("?,", len(allIDs)), ",")
		args := make([]any, len(allIDs))
		for i, id := range allIDs {
			args[i] = id
		}
		hydrated, _ := s.queryAssets(`SELECT `+assetColsA+` FROM assets a WHERE a.id IN (`+placeholders+`)`, args...)
		for _, a := range hydrated {
			byID[a.ID] = a
		}
	}

	groups := make([]duplicateGroup, 0, len(rawGroups))
	nearDupes := make([]AssetDTO, 0)
	for _, g := range rawGroups {
		grpAssets := make([]AssetDTO, 0, len(g.indices))
		for _, idx := range g.indices {
			if a, ok := byID[items[idx].id]; ok {
				grpAssets = append(grpAssets, a)
				nearDupes = append(nearDupes, a)
			}
		}
		if len(grpAssets) >= 2 {
			groups = append(groups, duplicateGroup{Reason: g.reason, Assets: grpAssets})
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"largest":         largest,
		"nearDuplicates":  nearDupes,
		"duplicateGroups": groups,
	})
}

// --- Settings, Storage, RAID-1 Mirror & Maintenance ---

func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	conc, _ := strconv.Atoi(db.GetSetting(s.db, "upload_concurrency", "3"))
	defZoom, _ := strconv.Atoi(db.GetSetting(s.db, "default_zoom", "7"))
	mode, _ := s.auth.AuthMode()

	mDir := s.ingestor.MirrorDir()
	mirrorOnline := false
	if mDir != "" {
		if info, err := os.Stat(mDir); err == nil && info.IsDir() {
			mirrorOnline = true
		}
	}

	serverPort, _ := strconv.Atoi(db.GetSetting(s.db, "server_port", strconv.Itoa(s.port)))
	if serverPort < 1 || serverPort > 65535 {
		serverPort = s.port
	}
	rowHeight, _ := strconv.Atoi(db.GetSetting(s.db, "ui_row_height", "0"))
	eacLayout, _ := strconv.Atoi(db.GetSetting(s.db, "ui_eac_layout", "0"))

	writeJSON(w, http.StatusOK, map[string]any{
		"storageDir":        s.ingestor.PrimaryStorageDir(),
		"mirrorDir":         mDir,
		"mirrorOnline":      mirrorOnline,
		"folderFormat":      db.GetSetting(s.db, "folder_format", "MM/DD/YYYY"),
		"dedupeEnabled":     db.GetSetting(s.db, "dedupe_enabled", "true") != "false",
		"uploadConcurrency": conc,
		"defaultZoom":       defZoom,
		"defaultSort":       db.GetSetting(s.db, "default_sort", "added_desc"),
		"serverPort":        serverPort,
		"activePort":        s.port,
		"authMode":          mode,
		"cliNoAuth":         s.auth.NoAuth(),
		"theme":             db.GetSetting(s.db, "ui_theme", ""),
		"rowHeight":         rowHeight,
		"sidebarCollapsed":  db.GetSetting(s.db, "ui_sidebar_collapsed", "false") == "true",
		"eacLayout":         eacLayout,
	})
}

func (s *Server) handlePatchSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		StorageDir        *string `json:"storageDir"`
		MirrorDir         *string `json:"mirrorDir"`
		FolderFormat      *string `json:"folderFormat"`
		DedupeEnabled     *bool   `json:"dedupeEnabled"`
		UploadConcurrency *int    `json:"uploadConcurrency"`
		DefaultZoom       *int    `json:"defaultZoom"`
		DefaultSort       *string `json:"defaultSort"`
		ServerPort        *int    `json:"serverPort"`
		Theme             *string `json:"theme"`
		RowHeight         *int    `json:"rowHeight"`
		SidebarCollapsed  *bool   `json:"sidebarCollapsed"`
		EacLayout         *int    `json:"eacLayout"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if body.StorageDir != nil {
		p := strings.TrimSpace(*body.StorageDir)
		if p != "" {
			clean := filepath.Clean(p)
			if err := os.MkdirAll(clean, 0o755); err != nil {
				writeErr(w, http.StatusBadRequest, "cannot access/create storage folder: "+err.Error())
				return
			}
			_ = db.SetSetting(s.db, "storage_dir", clean)
		}
	}
	if body.MirrorDir != nil {
		p := strings.TrimSpace(*body.MirrorDir)
		if p == "" {
			_ = db.SetSetting(s.db, "mirror_dir", "")
		} else {
			clean := filepath.Clean(p)
			if err := os.MkdirAll(clean, 0o755); err != nil {
				writeErr(w, http.StatusBadRequest, "cannot access/create mirror folder: "+err.Error())
				return
			}
			_ = db.SetSetting(s.db, "mirror_dir", clean)
		}
	}
	if body.FolderFormat != nil {
		if *body.FolderFormat == "MM/DD/YYYY" || *body.FolderFormat == "YYYY/MM" {
			_ = db.SetSetting(s.db, "folder_format", *body.FolderFormat)
		}
	}
	if body.DedupeEnabled != nil {
		if *body.DedupeEnabled {
			_ = db.SetSetting(s.db, "dedupe_enabled", "true")
		} else {
			_ = db.SetSetting(s.db, "dedupe_enabled", "false")
		}
	}
	if body.UploadConcurrency != nil {
		c := *body.UploadConcurrency
		if c < 0 {
			c = 0 // 0 = unlimited batch size
		}
		if c > 8 {
			c = 8
		}
		_ = db.SetSetting(s.db, "upload_concurrency", strconv.Itoa(c))
	}
	if body.DefaultZoom != nil {
		z := *body.DefaultZoom
		if z < 2 {
			z = 2
		}
		if z > 12 {
			z = 12
		}
		_ = db.SetSetting(s.db, "default_zoom", strconv.Itoa(z))
	}
	if body.DefaultSort != nil && *body.DefaultSort != "" {
		_ = db.SetSetting(s.db, "default_sort", *body.DefaultSort)
	}
	if body.ServerPort != nil {
		p := *body.ServerPort
		if p < 1 || p > 65535 {
			writeErr(w, http.StatusBadRequest, "port must be between 1 and 65535")
			return
		}
		_ = db.SetSetting(s.db, "server_port", strconv.Itoa(p))
	}
	if body.Theme != nil && (*body.Theme == "dark" || *body.Theme == "light") {
		_ = db.SetSetting(s.db, "ui_theme", *body.Theme)
	}
	if body.RowHeight != nil {
		rh := *body.RowHeight
		if rh >= 40 && rh <= 600 {
			_ = db.SetSetting(s.db, "ui_row_height", strconv.Itoa(rh))
		}
	}
	if body.SidebarCollapsed != nil {
		if *body.SidebarCollapsed {
			_ = db.SetSetting(s.db, "ui_sidebar_collapsed", "true")
		} else {
			_ = db.SetSetting(s.db, "ui_sidebar_collapsed", "false")
		}
	}
	if body.EacLayout != nil {
		el := *body.EacLayout
		if el >= 0 && el <= 3 {
			_ = db.SetSetting(s.db, "ui_eac_layout", strconv.Itoa(el))
		}
	}
	s.handleGetSettings(w, r)
}

func (s *Server) handleChangeAuth(w http.ResponseWriter, r *http.Request) {
	if s.auth.NoAuth() {
		writeErr(w, http.StatusBadRequest, "server was started with --no-auth flag; restart without --no-auth to manage login")
		return
	}
	var body struct {
		Mode        string `json:"mode"` // password | none
		NewPassword string `json:"newPassword"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if err := s.auth.Setup(body.Mode, body.NewPassword); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if body.Mode == "password" {
		_, _ = s.auth.CreateSession(w)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleSyncMirror(w http.ResponseWriter, r *http.Request) {
	res := s.ingestor.SyncMirror()
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleRegenerateThumbs(w http.ResponseWriter, r *http.Request) {
	queued := s.thumbs.RegenerateMissing()
	writeJSON(w, http.StatusOK, map[string]any{"queued": queued})
}

func (s *Server) handleClearThumbs(w http.ResponseWriter, r *http.Request) {
	removed, err := s.thumbs.ClearAll()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"removed": removed})
}

func (s *Server) handleDiskStats(w http.ResponseWriter, r *http.Request) {
	var photosBytes, videosBytes, filesBytes, trashBytes int64
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(size_bytes), 0) FROM assets WHERE deleted_at IS NULL AND kind = 'image'`).Scan(&photosBytes)
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(size_bytes), 0) FROM assets WHERE deleted_at IS NULL AND kind = 'video'`).Scan(&videosBytes)
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(size_bytes), 0) FROM assets WHERE deleted_at IS NULL AND kind = 'file'`).Scan(&filesBytes)
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(size_bytes), 0) FROM assets WHERE deleted_at IS NOT NULL`).Scan(&trashBytes)

	var thumbsBytes int64
	if entries, err := os.ReadDir(s.thumbs.ThumbDir()); err == nil {
		for _, e := range entries {
			if info, err := e.Info(); err == nil && !info.IsDir() {
				thumbsBytes += info.Size()
			}
		}
	}

	diskTotal, diskFree := getDiskUsage(s.ingestor.PrimaryStorageDir())
	var diskUsed int64
	if diskTotal >= diskFree {
		diskUsed = diskTotal - diskFree
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"photosBytes":    photosBytes,
		"videosBytes":    videosBytes,
		"filesBytes":     filesBytes,
		"trashBytes":     trashBytes,
		"thumbsBytes":    thumbsBytes,
		"diskTotalBytes": diskTotal,
		"diskFreeBytes":  diskFree,
		"diskUsedBytes":  diskUsed,
	})
}

// handlePickFolder opens a native OS folder selection dialog on the host machine (Windows / Linux).
func (s *Server) handlePickFolder(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Title string `json:"title"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	// Allowlist dialog titles so untrusted input never enters OS command strings
	allowedTitles := map[string]string{
		"Select Primary Storage Folder":     "Select Primary Storage Folder",
		"Select RAID-1 Mirror Drive Folder": "Select RAID-1 Mirror Drive Folder",
		"Select Watched External Folder":    "Select Watched External Folder",
	}
	title, ok := allowedTitles[strings.TrimSpace(body.Title)]
	if !ok {
		title = "Select Folder for Luma"
	}

	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		// Native Windows folder picker dialog (topmost so it appears above the browser)
		script := fmt.Sprintf(`Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.Form; $f.TopMost = $true; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '%s'; $d.UseDescriptionForTitle = $true; if ($d.ShowDialog($f) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }`, title)
		cmd = exec.Command("powershell", "-NoProfile", "-STA", "-Command", script)
	case "linux":
		if p, err := exec.LookPath("zenity"); err == nil {
			cmd = exec.Command(p, "--file-selection", "--directory", "--title="+title)
		} else if p, err := exec.LookPath("kdialog"); err == nil {
			cmd = exec.Command(p, "--getexistingdirectory", ".", "--title", title)
		} else {
			writeErr(w, http.StatusNotImplemented, "no native GUI dialog tool (zenity/kdialog) installed; enter path manually")
			return
		}
	default:
		writeErr(w, http.StatusNotImplemented, "native folder picker not supported on "+runtime.GOOS)
		return
	}

	out, err := cmd.Output()
	selected := strings.TrimSpace(string(out))
	if err != nil && selected == "" {
		// User cancelled dialog
		writeJSON(w, http.StatusOK, map[string]any{"path": "", "cancelled": true})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": selected, "cancelled": selected == ""})
}

func (s *Server) handleRestart(w http.ResponseWriter, r *http.Request) {
	targetPort, _ := strconv.Atoi(db.GetSetting(s.db, "server_port", strconv.Itoa(s.port)))
	if targetPort < 1 || targetPort > 65535 {
		targetPort = s.port
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "targetPort": targetPort})
	if s.onControl != nil {
		go func() {
			time.Sleep(250 * time.Millisecond)
			s.onControl("restart")
		}()
	}
}

func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	if s.onControl != nil {
		go func() {
			time.Sleep(250 * time.Millisecond)
			s.onControl("shutdown")
		}()
	}
}

type reorderReq struct {
	AssetID  string `json:"assetId"`
	BeforeID string `json:"beforeId"`
	AfterID  string `json:"afterId"`
	Dir      string `json:"dir"` // "desc" (default) | "asc"
}

func (s *Server) handleReorderAssets(w http.ResponseWriter, r *http.Request) {
	var req reorderReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.AssetID == "" {
		writeErr(w, http.StatusBadRequest, "invalid reorder request")
		return
	}
	if err := s.applyCustomReorder("", req); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleReorderAlbumAssets(w http.ResponseWriter, r *http.Request) {
	albumID := r.PathValue("id")
	var pwHash string
	if err := s.db.QueryRow(`SELECT password_hash FROM albums WHERE id = ?`, albumID).Scan(&pwHash); err != nil {
		writeErr(w, http.StatusNotFound, "album not found")
		return
	}
	if pwHash != "" && !s.auth.UnlockedAlbums(r)[albumID] {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	var req reorderReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.AssetID == "" {
		writeErr(w, http.StatusBadRequest, "invalid reorder request")
		return
	}
	if err := s.applyCustomReorder(albumID, req); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) applyCustomReorder(albumID string, req reorderReq) error {
	// Ensure album_assets rows have initialized custom_order before midpoint calculation
	if albumID != "" {
		_, _ = s.db.Exec(`
			UPDATE album_assets
			SET custom_order = COALESCE((SELECT custom_order FROM assets WHERE assets.id = album_assets.asset_id), 0)
			WHERE album_id = ? AND (custom_order = 0 OR ABS(custom_order) > 1e14)`, albumID)
	}
	getOrder := func(assetID string) (float64, bool) {
		if assetID == "" {
			return 0, false
		}
		var v float64
		var err error
		if albumID != "" {
			err = s.db.QueryRow(`SELECT custom_order FROM album_assets WHERE album_id = ? AND asset_id = ?`, albumID, assetID).Scan(&v)
		} else {
			err = s.db.QueryRow(`SELECT custom_order FROM assets WHERE id = ?`, assetID).Scan(&v)
		}
		return v, err == nil
	}

	rebalance := func() {
		var rows *sql.Rows
		var err error
		if albumID != "" {
			rows, err = s.db.Query(`
				SELECT aa.asset_id FROM album_assets aa
				JOIN assets a ON a.id = aa.asset_id
				WHERE aa.album_id = ?
				ORDER BY aa.custom_order ASC, a.batch_ts ASC, a.batch_seq DESC`, albumID)
		} else {
			rows, err = s.db.Query(`
				SELECT id FROM assets WHERE deleted_at IS NULL
				ORDER BY custom_order ASC, batch_ts ASC, batch_seq DESC`)
		}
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
		tx, err := s.db.Begin()
		if err != nil {
			return
		}
		for i, id := range ids {
			ord := float64(i+1) * 10000.0
			if albumID != "" {
				_, _ = tx.Exec(`UPDATE album_assets SET custom_order = ? WHERE album_id = ? AND asset_id = ?`, ord, albumID, id)
			} else {
				_, _ = tx.Exec(`UPDATE assets SET custom_order = ? WHERE id = ?`, ord, id)
			}
		}
		_ = tx.Commit()
	}

	bVal, hasB := getOrder(req.BeforeID)
	aVal, hasA := getOrder(req.AfterID)
	if (hasB && hasA && math.Abs(bVal-aVal) < 1e-3) || (hasB && math.Abs(bVal) > 1e13) || (hasA && math.Abs(aVal) > 1e13) {
		rebalance()
		bVal, hasB = getOrder(req.BeforeID)
		aVal, hasA = getOrder(req.AfterID)
	}

	desc := req.Dir != "asc"
	var newOrder float64
	switch {
	case hasB && hasA:
		newOrder = (bVal + aVal) / 2.0
	case hasA && !hasB:
		// Placed at the very start of the current sorted list
		if desc {
			newOrder = aVal + 10000.0
		} else {
			newOrder = aVal - 10000.0
		}
	case hasB && !hasA:
		// Placed at the very end of the current sorted list
		if desc {
			newOrder = bVal - 10000.0
		} else {
			newOrder = bVal + 10000.0
		}
	default:
		return nil
	}

	if albumID != "" {
		_, err := s.db.Exec(`UPDATE album_assets SET custom_order = ? WHERE album_id = ? AND asset_id = ?`, newOrder, albumID, req.AssetID)
		return err
	}
	_, err := s.db.Exec(`UPDATE assets SET custom_order = ? WHERE id = ?`, newOrder, req.AssetID)
	return err
}

// handleZipList lists entries inside a ZIP file (including PQ-encrypted .lumaenc ZIPs) without extracting.
func (s *Server) handleZipList(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canAccessAsset(r, id) {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	var storagePath string
	if err := s.db.QueryRow(`SELECT storage_path FROM assets WHERE id = ? AND deleted_at IS NULL`, id).Scan(&storagePath); err != nil {
		writeErr(w, http.StatusNotFound, "file not found")
		return
	}

	var ra io.ReaderAt
	var size int64
	if media.IsVaultFile(storagePath) {
		key, _ := s.resolveAssetKey(id)
		if !key.Valid() {
			writeErr(w, http.StatusForbidden, "album_locked")
			return
		}
		vr, sz, err := media.OpenVaultReaderPQ(storagePath, key)
		if err != nil {
			writeErr(w, http.StatusNotFound, "vault file missing")
			return
		}
		defer vr.Close()
		ra = &vaultReaderAt{vr: vr}
		size = sz
	} else {
		f, err := os.Open(storagePath)
		if err != nil {
			writeErr(w, http.StatusNotFound, "file missing")
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "stat failed")
			return
		}
		ra = f
		size = info.Size()
	}

	zr, err := zip.NewReader(ra, size)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "not a valid zip archive")
		return
	}
	type zipEntry struct {
		Name             string `json:"name"`
		Size             uint64 `json:"size"`
		CompressedSize   uint64 `json:"compressedSize"`
		IsDir            bool   `json:"isDir"`
		Modified         string `json:"modified"`
	}
	entries := make([]zipEntry, 0, len(zr.File))
	for i, f := range zr.File {
		if i >= 1000 {
			break
		}
		entries = append(entries, zipEntry{
			Name:           f.Name,
			Size:           f.UncompressedSize64,
			CompressedSize: f.CompressedSize64,
			IsDir:          f.FileInfo().IsDir(),
			Modified:       f.Modified.UTC().Format(time.RFC3339),
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"entries": entries, "total": len(zr.File)})
}

type vaultReaderAt struct {
	vr *media.VaultReader
}

func (v *vaultReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if _, err := v.vr.Seek(off, io.SeekStart); err != nil {
		return 0, err
	}
	return io.ReadFull(v.vr, p)
}
