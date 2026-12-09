package api

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/soap353/photo/internal/auth"
	"github.com/soap353/photo/internal/media"
)

type Server struct {
	db          *sql.DB
	auth        *auth.Manager
	ingestor    *media.Ingestor
	thumbs      *media.ThumbPool
	scanner     *media.ExternalScanner
	port        int
	webFS       fs.FS
	limiter     *rateLimiter
	events      *eventHub
	buildCommit string
	onControl   func(action string)
	vaultMu     sync.RWMutex
	vaultKeys   map[string]*media.VaultKey
	masterPQ    *media.VaultKey
	hlsMu             sync.Mutex
	hlsQueued         map[string]bool
	hlsDone           map[string]bool
	hlsQueue          chan string
	hlsOnce           sync.Once
	lastVideoActivity int64
}

func NewServer(db *sql.DB, authMgr *auth.Manager, ingestor *media.Ingestor, thumbs *media.ThumbPool, scanner *media.ExternalScanner, port int, webFS fs.FS, buildCommit ...string) *Server {
	commit := "dev"
	if len(buildCommit) > 0 && buildCommit[0] != "" {
		commit = buildCommit[0]
	}
	var masterPQ *media.VaultKey
	if ingestor != nil {
		if mk, err := media.LoadOrCreateMasterPQKey(ingestor.DataDir()); err == nil {
			masterPQ = mk
		}
	}
	s := &Server{
		db:          db,
		auth:        authMgr,
		ingestor:    ingestor,
		thumbs:      thumbs,
		scanner:     scanner,
		port:        port,
		webFS:       webFS,
		limiter:     newRateLimiter(),
		events:      newEventHub(),
		buildCommit: commit,
		masterPQ:    masterPQ,
		hlsQueued:   make(map[string]bool),
		hlsDone:     make(map[string]bool),
		hlsQueue:    make(chan string, 512),
	}
	s.loadHLSDoneCache()
	if thumbs != nil {
		thumbs.SetOnDone(s.notifyChange)
		thumbs.SetOnAssetDone(s.onThumbAssetDone)
		thumbs.SetDecryptHelper(func(assetID, storagePath string) (string, func(), error) {
			key, _ := s.resolveAssetKey(assetID)
			if !key.Valid() {
				return "", func() {}, os.ErrPermission
			}
			tmpFile, err := os.CreateTemp(filepath.Join(ingestor.DataDir(), "tmp"), "thumbsrc-*"+filepath.Ext(strings.TrimSuffix(storagePath, ".lumaenc")))
			if err != nil {
				return "", func() {}, err
			}
			tmpPath := tmpFile.Name()
			_ = tmpFile.Close()
			if err := media.DecryptVaultToFilePQ(storagePath, tmpPath, key); err != nil {
				_ = os.Remove(tmpPath)
				return "", func() {}, err
			}
			return tmpPath, func() { removeFileWithRetry(tmpPath) }, nil
		})
	}
	return s
}

func (s *Server) SetControlHandler(fn func(action string)) {
	s.onControl = fn
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	// Public status & auth endpoints
	mux.HandleFunc("GET /api/status", s.handleStatus)
	mux.HandleFunc("POST /api/setup", s.handleSetup)
	mux.HandleFunc("POST /api/login", s.handleLogin)
	mux.HandleFunc("POST /api/logout", s.handleLogout)

	// Public share endpoints
	mux.HandleFunc("GET /api/public/share/{token}", s.handlePublicShare)
	mux.HandleFunc("POST /api/public/share/{token}/unlock", s.handlePublicShareUnlock)
	mux.HandleFunc("GET /api/public/share/{token}/asset/{assetId}/file", s.handlePublicShareFile)
	mux.HandleFunc("GET /api/public/share/{token}/asset/{assetId}/thumb", s.handlePublicShareThumb)

	// Protected API endpoints
	mux.HandleFunc("GET /api/assets", s.requireAuth(s.handleListAssets))
	mux.HandleFunc("POST /api/assets/upload", s.requireAuth(s.handleUpload))
	mux.HandleFunc("GET /api/assets/{id}", s.requireAuth(s.handleGetAsset))
	mux.HandleFunc("PATCH /api/assets/{id}", s.requireAuth(s.handlePatchAsset))
	mux.HandleFunc("DELETE /api/assets/{id}", s.requireAuth(s.handleDeleteAsset))
	mux.HandleFunc("GET /api/assets/{id}/file", s.requireAuth(s.handleServeFile))
	mux.HandleFunc("GET /api/assets/{id}/thumb", s.requireAuth(s.handleServeThumb))

	mux.HandleFunc("GET /api/albums", s.requireAuth(s.handleListAlbums))
	mux.HandleFunc("POST /api/albums", s.requireAuth(s.handleCreateAlbum))
	mux.HandleFunc("PATCH /api/albums/{id}", s.requireAuth(s.handleUpdateAlbum))
	mux.HandleFunc("DELETE /api/albums/{id}", s.requireAuth(s.handleDeleteAlbum))
	mux.HandleFunc("POST /api/albums/{id}/unlock", s.requireAuth(s.handleUnlockAlbum))
	mux.HandleFunc("POST /api/albums/{id}/lock", s.requireAuth(s.handleLockAlbum))
	mux.HandleFunc("GET /api/albums/{id}/assets", s.requireAuth(s.handleAlbumAssets))
	mux.HandleFunc("POST /api/albums/{id}/assets", s.requireAuth(s.handleAddAlbumAssets))
	mux.HandleFunc("DELETE /api/albums/{id}/assets/{assetId}", s.requireAuth(s.handleRemoveAlbumAsset))

	mux.HandleFunc("GET /api/tags", s.requireAuth(s.handleListTags))

	mux.HandleFunc("GET /api/shares", s.requireAuth(s.handleListShares))
	mux.HandleFunc("POST /api/shares", s.requireAuth(s.handleCreateShare))
	mux.HandleFunc("DELETE /api/shares/{token}", s.requireAuth(s.handleDeleteShare))

	mux.HandleFunc("GET /api/external-folders", s.requireAuth(s.handleListExternal))
	mux.HandleFunc("POST /api/external-folders", s.requireAuth(s.handleAddExternal))
	mux.HandleFunc("POST /api/external-folders/{id}/scan", s.requireAuth(s.handleScanExternal))
	mux.HandleFunc("DELETE /api/external-folders/{id}", s.requireAuth(s.handleDeleteExternal))

	s.registerFeatureRoutes(mux)

	// SPA static file handler
	fileServer := http.FileServer(http.FS(s.webFS))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			writeErr(w, http.StatusNotFound, "not found")
			return
		}
		clean := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(r.URL.Path)), "/")
		if clean == "" || clean == "." {
			clean = "index.html"
		}
		if f, err := s.webFS.Open(clean); err == nil {
			f.Close()
			if strings.HasPrefix(clean, "assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			}
			fileServer.ServeHTTP(w, r)
			return
		}
		// Fallback to index.html for SPA routes (/s/:token, etc.)
		b, err := fs.ReadFile(s.webFS, "index.html")
		if err != nil {
			http.Error(w, "UI not built", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(b)
	})

	return gzipMiddleware(securityMiddleware(mux))
}

func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.auth.IsAuthenticated(r) {
			writeErr(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next(w, r)
	}
}

// --- Status & Auth ---

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	setup, _ := s.auth.IsSetup()
	mode, _ := s.auth.AuthMode()
	authed := s.auth.IsAuthenticated(r)

	var totalAssets, totalPhotos, totalVideos, totalFiles int
	var totalBytes int64
	if authed {
		_ = s.db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM assets WHERE deleted_at IS NULL`).Scan(&totalAssets, &totalBytes)
		_ = s.db.QueryRow(`SELECT COUNT(*) FROM assets WHERE deleted_at IS NULL AND kind = 'image'`).Scan(&totalPhotos)
		_ = s.db.QueryRow(`SELECT COUNT(*) FROM assets WHERE deleted_at IS NULL AND kind = 'video'`).Scan(&totalVideos)
		_ = s.db.QueryRow(`SELECT COUNT(*) FROM assets WHERE deleted_at IS NULL AND kind = 'file'`).Scan(&totalFiles)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"setup":         setup,
		"authMode":      mode,
		"authenticated": authed,
		"hasFFmpeg":     s.thumbs.HasFFmpeg(),
		"hwEncoder":     s.thumbs.HWEncoder(),
		"lanUrls":       LANURLs(s.port),
		"stats": map[string]any{
			"total":  totalAssets,
			"photos": totalPhotos,
			"videos": totalVideos,
			"files":  totalFiles,
			"bytes":  totalBytes,
		},
	})
}

func (s *Server) handleSetup(w http.ResponseWriter, r *http.Request) {
	setup, _ := s.auth.IsSetup()
	if setup {
		writeErr(w, http.StatusConflict, "already configured")
		return
	}
	var body struct {
		Mode     string `json:"mode"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if body.Mode != "none" && body.Mode != "password" {
		body.Mode = "password"
	}
	if err := s.auth.Setup(body.Mode, body.Password); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if body.Mode == "password" {
		_, _ = s.auth.CreateSession(w)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if !s.limiter.Allow(r, 10, time.Minute) {
		writeErr(w, http.StatusTooManyRequests, "too many login attempts, try again in a minute")
		return
	}
	var body struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	ok, err := s.auth.VerifyMasterPassword(body.Password)
	if err != nil || !ok {
		writeErr(w, http.StatusUnauthorized, "invalid password")
		return
	}
	_, _ = s.db.Exec(`DELETE FROM sessions WHERE expires_at < ?`, time.Now().UTC())
	if _, err := s.auth.CreateSession(w); err != nil {
		writeErr(w, http.StatusInternalServerError, "session error")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	s.auth.ClearSession(w, r)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// --- Assets ---

type AssetDTO struct {
	ID               string         `json:"id"`
	SHA256           string         `json:"sha256"`
	Kind             string         `json:"kind"`
	OrigName         string         `json:"origName"`
	Mime             string         `json:"mime"`
	SizeBytes        int64          `json:"sizeBytes"`
	StoragePath      string         `json:"storagePath"`
	HasThumb         bool           `json:"hasThumb"`
	HLSReady         bool           `json:"hlsReady,omitempty"`
	LiveVideoID      string         `json:"liveVideoId,omitempty"`
	Width            int            `json:"width"`
	Height           int            `json:"height"`
	DurationSec      float64        `json:"durationSec"`
	TakenAt          string         `json:"takenAt"`
	CreatedAt        string         `json:"createdAt"`
	DateGroup        string         `json:"dateGroup"` // MM/DD/YYYY
	CameraModel      string         `json:"cameraModel"`
	Exif             map[string]any `json:"exif"`
	IsFavorite       bool           `json:"isFavorite"`
	Is360            bool           `json:"is360,omitempty"`
	ExternalFolderID string         `json:"externalFolderId,omitempty"`
	Tags             []string       `json:"tags"`
}

const assetColsA = `a.id, a.sha256, a.kind, a.orig_name, a.mime, a.size_bytes, a.storage_path, a.thumb_path, a.sprite_path, a.live_video_id, a.width, a.height, a.duration_sec, a.taken_at, a.created_at, a.camera_model, a.exif_json, a.is_favorite, COALESCE(a.external_folder_id, '')`

func orderByForSort(sort string, isAlbum bool) string {
	switch sort {
	case "custom_desc":
		if isAlbum {
			return "aa.custom_order DESC, a.batch_ts DESC, a.batch_seq ASC, a.rowid ASC"
		}
		return "a.custom_order DESC, a.batch_ts DESC, a.batch_seq ASC, a.rowid ASC"
	case "custom_asc":
		if isAlbum {
			return "aa.custom_order ASC, a.batch_ts ASC, a.batch_seq DESC, a.rowid DESC"
		}
		return "a.custom_order ASC, a.batch_ts ASC, a.batch_seq DESC, a.rowid DESC"
	case "taken_desc":
		return "a.taken_at DESC, a.batch_ts DESC, a.batch_seq ASC"
	case "taken_asc":
		return "a.taken_at ASC, a.batch_ts ASC, a.batch_seq ASC"
	case "added_asc":
		return "a.batch_ts ASC, a.batch_seq ASC, a.rowid ASC"
	case "name_asc":
		return "LOWER(a.orig_name) ASC"
	case "name_desc":
		return "LOWER(a.orig_name) DESC"
	case "size_desc":
		return "a.size_bytes DESC"
	case "size_asc":
		return "a.size_bytes ASC"
	default:
		// Default ("added_desc"): newest batches first, preserving exact upload order within each batch
		return "a.batch_ts DESC, a.batch_seq ASC, a.rowid ASC"
	}
}

func (s *Server) handleListAssets(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	kind := q.Get("kind")
	search := strings.TrimSpace(q.Get("q"))
	fav := q.Get("favorite") == "1"
	tag := strings.TrimSpace(q.Get("tag"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	offset, _ := strconv.Atoi(q.Get("offset"))

	unlocked := s.auth.UnlockedAlbums(r)

	where := []string{"a.deleted_at IS NULL"}
	var args []any

	switch kind {
	case "media", "":
		where = append(where, "a.kind IN ('image', 'video')")
	case "image", "video", "file":
		where = append(where, "a.kind = ?")
		args = append(args, kind)
	case "all":
		// no kind filter
	}

	if fav {
		where = append(where, "a.is_favorite = 1")
	}
	if tag != "" {
		where = append(where, `EXISTS (SELECT 1 FROM asset_tags at JOIN tags t ON t.id = at.tag_id WHERE at.asset_id = a.id AND LOWER(t.name) = LOWER(?))`)
		args = append(args, tag)
	}
	if search != "" {
		like := "%" + strings.ToLower(search) + "%"
		where = append(where, `(
			LOWER(a.orig_name) LIKE ? OR
			LOWER(a.camera_model) LIKE ? OR
			strftime('%m/%d/%Y', a.taken_at) LIKE ? OR
			EXISTS (SELECT 1 FROM asset_tags at JOIN tags t ON t.id = at.tag_id WHERE at.asset_id = a.id AND LOWER(t.name) LIKE ?)
		)`)
		args = append(args, like, like, like, like)
	}

	// Never show password-locked album contents in the main gallery
	_ = unlocked
	where = append(where, `NOT EXISTS (
		SELECT 1 FROM album_assets aa JOIN albums al ON al.id = aa.album_id
		WHERE aa.asset_id = a.id AND al.password_hash != ''
	)`)

	sqlQuery := `SELECT ` + assetColsA + ` FROM assets a`
	if len(where) > 0 {
		sqlQuery += " WHERE " + strings.Join(where, " AND ")
	}
	sqlQuery += " ORDER BY " + orderByForSort(q.Get("sort"), false) + " LIMIT ? OFFSET ?"
	// Fetch limit+1 rows to determine hasMore without an extra COUNT(*) query
	args = append(args, limit+1, offset)

	assets, err := s.queryAssets(sqlQuery, args...)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	hasMore := false
	if len(assets) > limit {
		hasMore = true
		assets = assets[:limit]
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"assets":  assets,
		"hasMore": hasMore,
	})
}

func (s *Server) queryAssets(query string, args ...any) ([]AssetDTO, error) {
	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []AssetDTO{}
	for rows.Next() {
		var a AssetDTO
		var thumbPath, spritePath, exifStr string
		var takenAt, createdAt time.Time
		var isFav int
		if err := rows.Scan(&a.ID, &a.SHA256, &a.Kind, &a.OrigName, &a.Mime, &a.SizeBytes, &a.StoragePath, &thumbPath, &spritePath, &a.LiveVideoID, &a.Width, &a.Height, &a.DurationSec, &takenAt, &createdAt, &a.CameraModel, &exifStr, &isFav, &a.ExternalFolderID); err != nil {
			continue
		}
		if idx := strings.Index(a.SHA256, ":"); idx > 0 {
			a.SHA256 = a.SHA256[:idx]
		}
		a.HasThumb = thumbPath != ""
		if a.Kind == "video" {
			a.HLSReady = s.isHLSReady(a.ID)
		}
		_ = spritePath
		a.TakenAt = takenAt.UTC().Format(time.RFC3339)
		a.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		a.DateGroup = takenAt.Local().Format("01/02/2006")
		a.IsFavorite = isFav == 1
		a.Exif = map[string]any{}
		_ = json.Unmarshal([]byte(exifStr), &a.Exif)
		if v, ok := a.Exif["is360"].(bool); ok && v {
			a.Is360 = true
		} else if strings.HasSuffix(strings.ToLower(a.OrigName), ".360") {
			a.Is360 = true
		}
		out = append(out, a)
	}
	rows.Close()
	if len(out) > 0 {
		tagMap := s.getTagsBatch(out)
		for i := range out {
			if t := tagMap[out[i].ID]; t != nil {
				out[i].Tags = t
			} else {
				out[i].Tags = []string{}
			}
		}
	}
	return out, nil
}

// getTagsBatch loads tags for all returned assets in a single SQLite query (eliminates N+1 queries).
func (s *Server) getTagsBatch(assets []AssetDTO) map[string][]string {
	res := make(map[string][]string, len(assets))
	placeholders := make([]string, len(assets))
	args := make([]any, len(assets))
	for i, a := range assets {
		placeholders[i] = "?"
		args[i] = a.ID
	}
	q := fmt.Sprintf(`SELECT at.asset_id, t.name FROM asset_tags at JOIN tags t ON t.id = at.tag_id WHERE at.asset_id IN (%s) ORDER BY t.name`, strings.Join(placeholders, ","))
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return res
	}
	defer rows.Close()
	for rows.Next() {
		var aid, name string
		if rows.Scan(&aid, &name) == nil {
			res[aid] = append(res[aid], name)
		}
	}
	return res
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	// Stream multipart parts directly to disk so large video uploads never consume RAM
	mr, err := r.MultipartReader()
	if err != nil {
		writeErr(w, http.StatusBadRequest, "expected multipart upload")
		return
	}
	albumID := strings.TrimSpace(r.URL.Query().Get("album_id"))
	batchTs, _ := strconv.ParseInt(r.URL.Query().Get("batch_ts"), 10, 64)
	if batchTs <= 0 {
		batchTs = time.Now().UTC().UnixMilli()
	}
	batchSeqBase, _ := strconv.Atoi(r.URL.Query().Get("batch_seq"))
	fileIdx := 0
	albumLocked := albumID != "" && s.isAlbumLocked(albumID)
	if albumLocked && !s.getVaultKey(albumID).Valid() {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	results := []*media.IngestResult{}

	var pendingLastMod time.Time
	for {
		part, err := mr.NextPart()
		if err != nil {
			break
		}
		if part.FileName() == "" {
			if part.FormName() == "lastModified" {
				b, _ := io.ReadAll(io.LimitReader(part, 32))
				if ms, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64); err == nil && ms > 0 {
					pendingLastMod = time.UnixMilli(ms).UTC()
				}
			}
			part.Close()
			continue
		}
		res, err := s.ingestor.SaveUploadWithOptions(part, part.FileName(), media.IngestOptions{
			ClientLastMod: pendingLastMod,
			SkipMirror:    albumLocked,
			SkipThumb:     albumLocked,
			BatchTs:       batchTs,
			BatchSeq:      batchSeqBase + fileIdx,
		})
		fileIdx++
		pendingLastMod = time.Time{}
		part.Close()
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		if albumID != "" {
			_, _ = s.db.Exec(`INSERT OR IGNORE INTO album_assets(album_id, asset_id) VALUES (?, ?)`, albumID, res.ID)
			if albumLocked {
				s.lockAssetInAlbum(albumID, res.ID)
			}
		} else if res.Kind == "file" {
			// Images/videos are PQ-encrypted right after ThumbPool finishes; non-media files encrypt immediately.
			s.encryptAssetWithMasterPQ(res.ID)
		}
		results = append(results, res)
	}
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"uploaded": results})
}

func (s *Server) handleGetAsset(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canAccessAsset(r, id) {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	assets, err := s.queryAssets(`SELECT `+assetColsA+` FROM assets a WHERE a.id = ? AND a.deleted_at IS NULL`, id)
	if err != nil || len(assets) == 0 {
		writeErr(w, http.StatusNotFound, "asset not found")
		return
	}
	writeJSON(w, http.StatusOK, assets[0])
}

func (s *Server) handlePatchAsset(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		IsFavorite *bool    `json:"isFavorite"`
		Tags       []string `json:"tags"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if body.IsFavorite != nil {
		val := 0
		if *body.IsFavorite {
			val = 1
		}
		_, _ = s.db.Exec(`UPDATE assets SET is_favorite = ? WHERE id = ?`, val, id)
	}
	if body.Tags != nil {
		_, _ = s.db.Exec(`DELETE FROM asset_tags WHERE asset_id = ?`, id)
		for _, raw := range body.Tags {
			name := strings.TrimSpace(raw)
			if name == "" {
				continue
			}
			var tagID string
			err := s.db.QueryRow(`SELECT id FROM tags WHERE LOWER(name) = LOWER(?)`, name).Scan(&tagID)
			if errors.Is(err, sql.ErrNoRows) {
				tagID = auth.RandomToken(8)
				_, _ = s.db.Exec(`INSERT INTO tags(id, name) VALUES (?, ?)`, tagID, name)
			}
			if tagID != "" {
				_, _ = s.db.Exec(`INSERT OR IGNORE INTO asset_tags(asset_id, tag_id) VALUES (?, ?)`, id, tagID)
			}
		}
	}
	s.notifyChange()
	s.handleGetAsset(w, r)
}

func (s *Server) handleDeleteAsset(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if r.URL.Query().Get("permanent") == "1" {
		s.permanentDeleteAsset(id)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "permanent": true})
		return
	}
	res, err := s.db.Exec(`UPDATE assets SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL`, time.Now().UTC(), id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "trashed": true})
}

func (s *Server) handleServeFile(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canAccessAsset(r, id) {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	s.serveAssetFile(w, r, id)
}

func (s *Server) handleServeThumb(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canAccessAsset(r, id) {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	s.serveAssetThumb(w, r, id)
}

// serveRawPreviewJPEG decodes and caches a browser-viewable JPEG preview for camera RAW files
// (decrypting PQ-encrypted RAWs in tmp/ when needed) while keeping ?download=1 untouched.
func (s *Server) serveRawPreviewJPEG(w http.ResponseWriter, r *http.Request, id, storagePath, sha string, createdAt time.Time) bool {
	if s.thumbs == nil {
		return false
	}
	cleanSha := strings.Split(sha, ":")[0]
	var key *media.VaultKey
	var isLocked bool
	if media.IsVaultFile(storagePath) {
		key, isLocked = s.resolveAssetKey(id)
		if !key.Valid() {
			return false
		}
	}

	previewEnc := filepath.Join(s.thumbs.ThumbDir(), cleanSha+"_raw.lumaenc")
	previewPlain := filepath.Join(s.thumbs.ThumbDir(), cleanSha+"_raw.jpg")

	serveEnc := func(p string) bool {
		if !key.Valid() {
			return false
		}
		vr, _, err := media.OpenVaultReaderPQ(p, key)
		if err != nil {
			return false
		}
		defer vr.Close()
		w.Header().Set("Content-Type", "image/jpeg")
		if isLocked {
			w.Header().Set("Cache-Control", "no-store")
		} else {
			w.Header().Set("Cache-Control", "private, max-age=86400")
		}
		http.ServeContent(w, r, "preview.jpg", createdAt, vr)
		return true
	}

	if media.IsVaultFile(storagePath) && serveEnc(previewEnc) {
		return true
	}
	if !media.IsVaultFile(storagePath) {
		if f, err := os.Open(previewPlain); err == nil {
			defer f.Close()
			if info, err := f.Stat(); err == nil {
				w.Header().Set("Content-Type", "image/jpeg")
				w.Header().Set("Cache-Control", "private, max-age=86400")
				http.ServeContent(w, r, "preview.jpg", info.ModTime(), f)
				return true
			}
		}
	}

	srcPath := storagePath
	if media.IsVaultFile(storagePath) {
		tmpFile, err := os.CreateTemp(filepath.Join(s.ingestor.DataDir(), "tmp"), "rawview-*"+filepath.Ext(strings.TrimSuffix(storagePath, ".lumaenc")))
		if err != nil {
			return false
		}
		tmpPath := tmpFile.Name()
		_ = tmpFile.Close()
		defer removeFileWithRetry(tmpPath)
		if err := media.DecryptVaultToFilePQ(storagePath, tmpPath, key); err != nil {
			return false
		}
		srcPath = tmpPath
	}

	jpgBytes, rw, rh, err := media.DecodeRawPreviewJPEG(srcPath, s.thumbs.FFmpegPath())
	if err != nil || len(jpgBytes) == 0 {
		return false
	}
	if rw > 0 && rh > 0 {
		_, _ = s.db.Exec(`UPDATE assets SET width = COALESCE(NULLIF(width, 0), ?), height = COALESCE(NULLIF(height, 0), ?) WHERE id = ?`, rw, rh, id)
	}

	if media.IsVaultFile(storagePath) && key.Valid() {
		tmpJpg := previewEnc + ".tmp.jpg"
		if os.WriteFile(tmpJpg, jpgBytes, 0o600) == nil {
			_ = media.EncryptFileToVaultPQ(tmpJpg, previewEnc, key)
			removeFileWithRetry(tmpJpg)
		}
	} else {
		_ = os.WriteFile(previewPlain, jpgBytes, 0o644)
	}

	w.Header().Set("Content-Type", "image/jpeg")
	if isLocked {
		w.Header().Set("Cache-Control", "no-store")
	} else {
		w.Header().Set("Cache-Control", "private, max-age=86400")
	}
	http.ServeContent(w, r, "preview.jpg", createdAt, bytes.NewReader(jpgBytes))
	return true
}

func (s *Server) serveAssetFile(w http.ResponseWriter, r *http.Request, id string) {
	var storagePath, origName, mimeType, sha string
	var createdAt time.Time
	err := s.db.QueryRow(`SELECT storage_path, orig_name, mime, sha256, created_at FROM assets WHERE id = ?`, id).Scan(&storagePath, &origName, &mimeType, &sha, &createdAt)
	if err != nil {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	if strings.HasPrefix(mimeType, "video/") {
		s.markVideoActivity()
	}
	isDownload := r.URL.Query().Get("download") == "1"
	if !isDownload && media.IsRawAsset(mimeType, origName) {
		if s.serveRawPreviewJPEG(w, r, id, storagePath, sha, createdAt) {
			return
		}
	}
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Header().Set("Content-Security-Policy", "sandbox")
	if isDownload || isActiveScriptMime(mimeType) {
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, strings.ReplaceAll(origName, `"`, "")))
	}
	if media.IsVaultFile(storagePath) {
		key, isLocked := s.resolveAssetKey(id)
		if !key.Valid() {
			writeErr(w, http.StatusForbidden, "album_locked")
			return
		}
		vr, _, err := media.OpenVaultReaderPQ(storagePath, key)
		if err != nil {
			writeErr(w, http.StatusNotFound, "vault file missing")
			return
		}
		defer vr.Close()
		if isLocked {
			w.Header().Set("Cache-Control", "no-store")
		}
		http.ServeContent(w, r, origName, createdAt, vr)
		return
	}
	f, err := os.Open(storagePath)
	if err != nil {
		writeErr(w, http.StatusNotFound, "file missing on disk")
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "stat failed")
		return
	}
	http.ServeContent(w, r, origName, info.ModTime(), f)
}

func (s *Server) serveAssetThumb(w http.ResponseWriter, r *http.Request, id string) {
	var thumbPath, storagePath, mimeType, kind string
	err := s.db.QueryRow(`SELECT thumb_path, storage_path, mime, kind FROM assets WHERE id = ?`, id).Scan(&thumbPath, &storagePath, &mimeType, &kind)
	if err != nil {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	if strings.HasPrefix(mimeType, "video/") {
		s.markVideoActivity()
	}
	if thumbPath != "" {
		if media.IsVaultFile(thumbPath) {
			key, isLocked := s.resolveAssetKey(id)
			if !key.Valid() {
				writeErr(w, http.StatusForbidden, "album_locked")
				return
			}
			target := thumbPath
			if r.URL.Query().Get("size") == "sm" {
				sm := strings.TrimSuffix(thumbPath, "_md.lumaenc") + "_sm.lumaenc"
				if _, err := os.Stat(sm); err == nil {
					target = sm
				}
			}
			if vr, _, err := media.OpenVaultReaderPQ(target, key); err == nil {
				defer vr.Close()
				w.Header().Set("Content-Type", "image/jpeg")
				if isLocked {
					w.Header().Set("Cache-Control", "no-store")
				} else {
					w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
				}
				http.ServeContent(w, r, "thumb.jpg", time.Time{}, vr)
				return
			}
		} else {
			target := thumbPath
			if r.URL.Query().Get("size") == "sm" {
				sm := strings.TrimSuffix(thumbPath, ".jpg") + "_sm.jpg"
				if _, err := os.Stat(sm); err == nil {
					target = sm
				}
			}
			if f, err := os.Open(target); err == nil {
				defer f.Close()
				if info, err := f.Stat(); err == nil {
					w.Header().Set("Content-Type", "image/jpeg")
					w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
					http.ServeContent(w, r, "thumb.jpg", info.ModTime(), f)
					return
				}
			}
		}
	}
	// Fallback to original for images (e.g., SVG or while thumbnail worker finishes)
	if kind == "image" {
		s.serveAssetFile(w, r, id)
		return
	}
	writeErr(w, http.StatusNotFound, "no thumbnail")
}

func (s *Server) canAccessAsset(r *http.Request, assetID string) bool {
	unlocked := s.auth.UnlockedAlbums(r)
	rows, err := s.db.Query(`
		SELECT al.id FROM albums al
		JOIN album_assets aa ON aa.album_id = al.id
		WHERE aa.asset_id = ? AND al.password_hash != ''`, assetID)
	if err != nil {
		return true
	}
	defer rows.Close()
	for rows.Next() {
		var albumID string
		if rows.Scan(&albumID) == nil && !unlocked[albumID] {
			return false
		}
	}
	return true
}

// --- Albums & Password-Locked Vaults ---

type AlbumDTO struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Description      string `json:"description"`
	CoverAssetID     string `json:"coverAssetId"`
	IsLocked         bool   `json:"isLocked"`
	Unlocked         bool   `json:"unlocked"`
	HideFromTimeline bool   `json:"hideFromTimeline"`
	AssetCount       int    `json:"assetCount"`
	CreatedAt        string `json:"createdAt"`
}

func (s *Server) handleListAlbums(w http.ResponseWriter, r *http.Request) {
	unlocked := s.auth.UnlockedAlbums(r)
	rows, err := s.db.Query(`
		SELECT al.id, al.name, al.description, al.cover_asset_id, al.password_hash, al.hide_from_timeline, al.created_at,
		       (SELECT COUNT(*) FROM album_assets aa JOIN assets a ON a.id = aa.asset_id WHERE aa.album_id = al.id AND a.deleted_at IS NULL) AS cnt,
		       COALESCE((SELECT aa.asset_id FROM album_assets aa JOIN assets a ON a.id = aa.asset_id WHERE aa.album_id = al.id AND a.deleted_at IS NULL ORDER BY a.taken_at DESC LIMIT 1), '') AS fallback_cover
		FROM albums al ORDER BY al.created_at DESC`)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()

	out := []AlbumDTO{}
	for rows.Next() {
		var al AlbumDTO
		var pwHash, fallbackCover string
		var hide int
		var createdAt time.Time
		if err := rows.Scan(&al.ID, &al.Name, &al.Description, &al.CoverAssetID, &pwHash, &hide, &createdAt, &al.AssetCount, &fallbackCover); err != nil {
			continue
		}
		al.IsLocked = pwHash != ""
		al.Unlocked = !al.IsLocked || unlocked[al.ID]
		al.HideFromTimeline = hide == 1
		al.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		if al.CoverAssetID == "" {
			al.CoverAssetID = fallbackCover
		}
		// Never expose a cover thumbnail preview for password-secured albums
		if al.IsLocked {
			al.CoverAssetID = ""
		}
		out = append(out, al)
	}
	writeJSON(w, http.StatusOK, map[string]any{"albums": out})
}

func (s *Server) handleCreateAlbum(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name             string `json:"name"`
		Description      string `json:"description"`
		Password         string `json:"password"`
		HideFromTimeline bool   `json:"hideFromTimeline"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	body.Name = strings.TrimSpace(body.Name)
	if body.Name == "" {
		writeErr(w, http.StatusBadRequest, "album name required")
		return
	}
	var pwHash, vaultSalt, pqKeyEnc string
	id := auth.RandomToken(10)
	if body.Password != "" {
		var err error
		pwHash, err = auth.HashPassword(body.Password)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "hash error")
			return
		}
		vaultSalt = media.NewVaultSalt()
		classicKey := media.DeriveVaultKey(id, body.Password, vaultSalt)
		pqKeyEnc, _, err = media.GenerateEncryptedPQSeed(classicKey)
		clear(classicKey)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "pq key error")
			return
		}
	}
	hide := 0
	if pwHash != "" {
		hide = 1
	}
	_, err := s.db.Exec(`INSERT INTO albums(id, name, description, password_hash, vault_salt, pq_key_enc, hide_from_timeline) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		id, body.Name, strings.TrimSpace(body.Description), pwHash, vaultSalt, pqKeyEnc, hide)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	// Newly created password-locked albums start locked immediately until explicitly unlocked in a session.
	s.notifyChange()
	writeJSON(w, http.StatusCreated, map[string]any{"id": id})
}

func (s *Server) handleUpdateAlbum(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		Name             *string `json:"name"`
		Description      *string `json:"description"`
		Password         *string `json:"password"` // empty string removes lock
		HideFromTimeline *bool   `json:"hideFromTimeline"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if body.Name != nil && strings.TrimSpace(*body.Name) != "" {
		_, _ = s.db.Exec(`UPDATE albums SET name = ? WHERE id = ?`, strings.TrimSpace(*body.Name), id)
	}
	if body.Description != nil {
		_, _ = s.db.Exec(`UPDATE albums SET description = ? WHERE id = ?`, strings.TrimSpace(*body.Description), id)
	}
	if body.Password != nil {
		if *body.Password == "" {
			oldKey := s.getVaultKey(id)
			var assetIDs []string
			if rows, err := s.db.Query(`SELECT asset_id FROM album_assets WHERE album_id = ?`, id); err == nil {
				for rows.Next() {
					var aid string
					if rows.Scan(&aid) == nil {
						assetIDs = append(assetIDs, aid)
					}
				}
				rows.Close()
			}
			_, _ = s.db.Exec(`UPDATE albums SET password_hash = '', vault_salt = '', pq_key_enc = '', hide_from_timeline = 0 WHERE id = ?`, id)
			for _, aid := range assetIDs {
				s.unlockAssetIfNoLockedAlbums(aid, oldKey)
			}
			s.clearVaultKey(id)
		} else {
			oldKey := s.getVaultKey(id)
			h, err := auth.HashPassword(*body.Password)
			if err != nil {
				writeErr(w, http.StatusInternalServerError, "hash error")
				return
			}
			vaultSalt := media.NewVaultSalt()
			classicKey := media.DeriveVaultKey(id, *body.Password, vaultSalt)
			pqEnc, dk, err := media.GenerateEncryptedPQSeed(classicKey)
			if err != nil {
				clear(classicKey)
				writeErr(w, http.StatusInternalServerError, "pq key error")
				return
			}
			newVK := &media.VaultKey{Classic: classicKey, DK: dk, EK: dk.EncapsulationKey()}
			if oldKey.Valid() {
				s.reencryptAlbumVault(id, oldKey, newVK, true)
			}
			_, _ = s.db.Exec(`UPDATE albums SET password_hash = ?, vault_salt = ?, pq_key_enc = ?, hide_from_timeline = 1 WHERE id = ?`, h, vaultSalt, pqEnc, id)
			s.setVaultKey(id, newVK)
			_ = s.auth.UnlockAlbum(w, r, id)
			s.lockAllAssetsInAlbum(id)
		}
	}
	if body.HideFromTimeline != nil {
		v := 0
		if *body.HideFromTimeline {
			v = 1
		}
		_, _ = s.db.Exec(`UPDATE albums SET hide_from_timeline = ? WHERE id = ?`, v, id)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDeleteAlbum(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	deleteAssets := r.URL.Query().Get("delete_assets") == "1"
	oldKey := s.getVaultKey(id)
	var assetIDs []string
	if rows, err := s.db.Query(`SELECT asset_id FROM album_assets WHERE album_id = ?`, id); err == nil {
		for rows.Next() {
			var aid string
			if rows.Scan(&aid) == nil {
				assetIDs = append(assetIDs, aid)
			}
		}
		rows.Close()
	}
	if deleteAssets && len(assetIDs) > 0 {
		now := time.Now().UTC()
		for _, aid := range assetIDs {
			_, _ = s.db.Exec(`UPDATE assets SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL`, now, aid)
		}
	}
	_, _ = s.db.Exec(`DELETE FROM albums WHERE id = ?`, id)
	if !deleteAssets {
		for _, aid := range assetIDs {
			s.unlockAssetIfNoLockedAlbums(aid, oldKey)
		}
	}
	s.clearVaultKey(id)
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleUnlockAlbum(w http.ResponseWriter, r *http.Request) {
	if !s.limiter.Allow(r, 10, time.Minute) {
		writeErr(w, http.StatusTooManyRequests, "too many attempts, try again in a minute")
		return
	}
	id := r.PathValue("id")
	var body struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	var pwHash, vaultSalt, pqKeyEnc string
	err := s.db.QueryRow(`SELECT password_hash, COALESCE(vault_salt, ''), COALESCE(pq_key_enc, '') FROM albums WHERE id = ?`, id).Scan(&pwHash, &vaultSalt, &pqKeyEnc)
	if errors.Is(err, sql.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "album not found")
		return
	}
	if pwHash != "" && !auth.CheckPassword(pwHash, body.Password) {
		writeErr(w, http.StatusUnauthorized, "incorrect album password")
		return
	}
	if pwHash != "" {
		if vaultSalt == "" || pqKeyEnc == "" {
			// Seamless auto-upgrade from legacy LUMAV1/V2 to Post-Quantum LUMAV3 (ML-KEM-1024 + Argon2id + AES-256-GCM-AAD)
			var oldClassic []byte
			if vaultSalt == "" {
				oldClassic = media.DeriveVaultKeyLegacy(id, body.Password)
				vaultSalt = media.NewVaultSalt()
			} else {
				oldClassic = media.DeriveVaultKey(id, body.Password, vaultSalt)
			}
			oldVK := &media.VaultKey{Classic: oldClassic}
			newClassic := media.DeriveVaultKey(id, body.Password, vaultSalt)
			pqEnc, dk, err := media.GenerateEncryptedPQSeed(newClassic)
			if err != nil {
				oldVK.Zeroize()
				clear(newClassic)
				writeErr(w, http.StatusInternalServerError, "pq upgrade error")
				return
			}
			newVK := &media.VaultKey{Classic: newClassic, DK: dk, EK: dk.EncapsulationKey()}
			_, _ = s.db.Exec(`UPDATE albums SET vault_salt = ?, pq_key_enc = ? WHERE id = ?`, vaultSalt, pqEnc, id)
			s.migrateAlbumVaultToV3(id, oldVK, newVK)
			oldVK.Zeroize()
			s.setVaultKey(id, newVK)
		} else {
			classic := media.DeriveVaultKey(id, body.Password, vaultSalt)
			dk, err := media.DecryptPQSeed(pqKeyEnc, classic)
			if err != nil {
				clear(classic)
				writeErr(w, http.StatusInternalServerError, "pq unlock error")
				return
			}
			s.setVaultKey(id, &media.VaultKey{Classic: classic, DK: dk, EK: dk.EncapsulationKey()})
		}
	}
	if err := s.auth.UnlockAlbum(w, r, id); err != nil {
		writeErr(w, http.StatusInternalServerError, "unlock failed")
		return
	}
	if pwHash != "" {
		s.lockAllAssetsInAlbum(id)
	}
	writeJSON(w, http.StatusOK, map[string]any{"unlocked": true})
}

func (s *Server) handleLockAlbum(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	s.clearVaultKey(id)
	globalHLSCache.Clear()
	_ = s.auth.LockAlbumSession(r, id)
	writeJSON(w, http.StatusOK, map[string]any{"locked": true})
}

func (s *Server) handleAlbumAssets(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var pwHash, name, desc string
	var hide int
	err := s.db.QueryRow(`SELECT name, description, password_hash, hide_from_timeline FROM albums WHERE id = ?`, id).Scan(&name, &desc, &pwHash, &hide)
	if errors.Is(err, sql.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "album not found")
		return
	}
	if pwHash != "" && !s.auth.UnlockedAlbums(r)[id] {
		writeErr(w, http.StatusForbidden, "album_locked")
		return
	}
	q := r.URL.Query()
	where := []string{"aa.album_id = ?", "a.deleted_at IS NULL"}
	args := []any{id}
	switch q.Get("kind") {
	case "image", "video", "file":
		where = append(where, "a.kind = ?")
		args = append(args, q.Get("kind"))
	}
	if q.Get("favorite") == "1" {
		where = append(where, "a.is_favorite = 1")
	}
	if tag := strings.TrimSpace(q.Get("tag")); tag != "" {
		where = append(where, `EXISTS (SELECT 1 FROM asset_tags at JOIN tags t ON t.id = at.tag_id WHERE at.asset_id = a.id AND LOWER(t.name) = LOWER(?))`)
		args = append(args, tag)
	}
	if search := strings.TrimSpace(q.Get("q")); search != "" {
		like := "%" + strings.ToLower(search) + "%"
		where = append(where, `(
			LOWER(a.orig_name) LIKE ? OR
			LOWER(a.camera_model) LIKE ? OR
			strftime('%m/%d/%Y', a.taken_at) LIKE ? OR
			EXISTS (SELECT 1 FROM asset_tags at JOIN tags t ON t.id = at.tag_id WHERE at.asset_id = a.id AND LOWER(t.name) LIKE ?)
		)`)
		args = append(args, like, like, like, like)
	}
	assets, err := s.queryAssets(`
		SELECT `+assetColsA+`
		FROM assets a
		JOIN album_assets aa ON aa.asset_id = a.id
		WHERE `+strings.Join(where, " AND ")+`
		ORDER BY `+orderByForSort(q.Get("sort"), true), args...)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"album": map[string]any{
			"id":               id,
			"name":             name,
			"description":      desc,
			"isLocked":         pwHash != "",
			"hideFromTimeline": hide == 1,
		},
		"assets": assets,
	})
}

func (s *Server) handleAddAlbumAssets(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		AssetIDs []string `json:"assetIds"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	locked := s.isAlbumLocked(id)
	for _, aid := range body.AssetIDs {
		_, _ = s.db.Exec(`INSERT OR IGNORE INTO album_assets(album_id, asset_id) VALUES (?, ?)`, id, aid)
		if locked {
			s.lockAssetInAlbum(id, aid)
		}
	}
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleRemoveAlbumAsset(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	assetID := r.PathValue("assetId")
	key := s.getVaultKey(id)
	_, _ = s.db.Exec(`DELETE FROM album_assets WHERE album_id = ? AND asset_id = ?`, id, assetID)
	s.unlockAssetIfNoLockedAlbums(assetID, key)
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// --- Tags ---

func (s *Server) handleListTags(w http.ResponseWriter, r *http.Request) {
	rows, err := s.db.Query(`
		SELECT t.name, COUNT(a.id) FROM tags t
		JOIN asset_tags at ON at.tag_id = t.id
		JOIN assets a ON a.id = at.asset_id AND a.deleted_at IS NULL
		GROUP BY t.id ORDER BY t.name`)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()
	type tagDTO struct {
		Name  string `json:"name"`
		Count int    `json:"count"`
	}
	out := []tagDTO{}
	for rows.Next() {
		var t tagDTO
		if rows.Scan(&t.Name, &t.Count) == nil && t.Count > 0 {
			out = append(out, t)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"tags": out})
}

// --- Shares ---

func (s *Server) handleListShares(w http.ResponseWriter, r *http.Request) {
	rows, err := s.db.Query(`SELECT token, target_type, target_id, password_hash != '', expires_at, created_at FROM shares ORDER BY created_at DESC`)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var token, ttype, tid string
		var hasPw bool
		var exp sql.NullTime
		var created time.Time
		if rows.Scan(&token, &ttype, &tid, &hasPw, &exp, &created) == nil {
			item := map[string]any{
				"token":       token,
				"targetType":  ttype,
				"targetId":    tid,
				"hasPassword": hasPw,
				"createdAt":   created.UTC().Format(time.RFC3339),
			}
			if exp.Valid {
				item["expiresAt"] = exp.Time.UTC().Format(time.RFC3339)
			}
			out = append(out, item)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"shares": out})
}

func (s *Server) handleCreateShare(w http.ResponseWriter, r *http.Request) {
	var body struct {
		TargetType     string `json:"targetType"`
		TargetID       string `json:"targetId"`
		Password       string `json:"password"`
		ExpiresInHours int    `json:"expiresInHours"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if body.TargetType != "album" && body.TargetType != "asset" {
		writeErr(w, http.StatusBadRequest, "invalid targetType")
		return
	}
	var pwHash string
	if body.Password != "" {
		pwHash, _ = auth.HashPassword(body.Password)
	}
	var exp any
	if body.ExpiresInHours > 0 {
		exp = time.Now().UTC().Add(time.Duration(body.ExpiresInHours) * time.Hour)
	}
	token := auth.RandomToken(12)
	_, err := s.db.Exec(`INSERT INTO shares(token, target_type, target_id, password_hash, expires_at) VALUES (?, ?, ?, ?, ?)`,
		token, body.TargetType, body.TargetID, pwHash, exp)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"token": token, "url": "/s/" + token})
}

func (s *Server) handleDeleteShare(w http.ResponseWriter, r *http.Request) {
	token := r.PathValue("token")
	_, _ = s.db.Exec(`DELETE FROM shares WHERE token = ?`, token)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) loadShare(r *http.Request, token string) (targetType, targetID string, locked bool, err error) {
	var pwHash string
	var exp sql.NullTime
	err = s.db.QueryRow(`SELECT target_type, target_id, password_hash, expires_at FROM shares WHERE token = ?`, token).Scan(&targetType, &targetID, &pwHash, &exp)
	if err != nil {
		return "", "", false, err
	}
	if exp.Valid && time.Now().UTC().After(exp.Time) {
		return "", "", false, errors.New("share expired")
	}
	if pwHash != "" {
		if c, err := r.Cookie("luma_share_" + token); err != nil || !s.verifyShareCookie(token, c.Value) {
			return targetType, targetID, true, nil
		}
	}
	return targetType, targetID, false, nil
}

func (s *Server) handlePublicShare(w http.ResponseWriter, r *http.Request) {
	token := r.PathValue("token")
	ttype, tid, locked, err := s.loadShare(r, token)
	if err != nil {
		writeErr(w, http.StatusNotFound, "share not found or expired")
		return
	}
	if locked {
		writeJSON(w, http.StatusOK, map[string]any{"locked": true, "targetType": ttype})
		return
	}
	var assets []AssetDTO
	title := "Shared with you"
	if ttype == "album" {
		_ = s.db.QueryRow(`SELECT name FROM albums WHERE id = ?`, tid).Scan(&title)
		assets, _ = s.queryAssets(`
			SELECT `+assetColsA+`
			FROM assets a JOIN album_assets aa ON aa.asset_id = a.id WHERE aa.album_id = ? AND a.deleted_at IS NULL ORDER BY a.taken_at DESC`, tid)
	} else {
		assets, _ = s.queryAssets(`
			SELECT `+assetColsA+`
			FROM assets a WHERE a.id = ? AND a.deleted_at IS NULL`, tid)
		if len(assets) > 0 {
			title = assets[0].OrigName
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"locked": false, "title": title, "targetType": ttype, "assets": assets})
}

func (s *Server) handlePublicShareUnlock(w http.ResponseWriter, r *http.Request) {
	if !s.limiter.Allow(r, 10, time.Minute) {
		writeErr(w, http.StatusTooManyRequests, "too many attempts, try again in a minute")
		return
	}
	token := r.PathValue("token")
	var body struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	var pwHash string
	if err := s.db.QueryRow(`SELECT password_hash FROM shares WHERE token = ?`, token).Scan(&pwHash); err != nil {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	if !auth.CheckPassword(pwHash, body.Password) {
		writeErr(w, http.StatusUnauthorized, "incorrect password")
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     "luma_share_" + token,
		Value:    s.signShareCookie(token),
		Path:     "/",
		MaxAge:   86400,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) shareAllowsAsset(r *http.Request, token, assetID string) bool {
	ttype, tid, locked, err := s.loadShare(r, token)
	if err != nil || locked {
		return false
	}
	if ttype == "asset" {
		return tid == assetID
	}
	var ok int
	return s.db.QueryRow(`SELECT 1 FROM album_assets WHERE album_id = ? AND asset_id = ?`, tid, assetID).Scan(&ok) == nil
}

func (s *Server) handlePublicShareFile(w http.ResponseWriter, r *http.Request) {
	token := r.PathValue("token")
	assetID := r.PathValue("assetId")
	if !s.shareAllowsAsset(r, token, assetID) {
		writeErr(w, http.StatusForbidden, "forbidden")
		return
	}
	s.serveAssetFile(w, r, assetID)
}

func (s *Server) handlePublicShareThumb(w http.ResponseWriter, r *http.Request) {
	token := r.PathValue("token")
	assetID := r.PathValue("assetId")
	if !s.shareAllowsAsset(r, token, assetID) {
		writeErr(w, http.StatusForbidden, "forbidden")
		return
	}
	s.serveAssetThumb(w, r, assetID)
}

// --- External Folders ---

func (s *Server) handleListExternal(w http.ResponseWriter, r *http.Request) {
	rows, err := s.db.Query(`
		SELECT ef.id, ef.path, ef.label, ef.last_scanned_at,
		       (SELECT COUNT(*) FROM assets a WHERE a.external_folder_id = ef.id)
		FROM external_folders ef ORDER BY ef.label`)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, path, label string
		var last sql.NullTime
		var count int
		if rows.Scan(&id, &path, &label, &last, &count) == nil {
			item := map[string]any{
				"id":         id,
				"path":       path,
				"label":      label,
				"assetCount": count,
			}
			if last.Valid {
				item["lastScannedAt"] = last.Time.UTC().Format(time.RFC3339)
			}
			out = append(out, item)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"folders": out})
}

func (s *Server) handleAddExternal(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path  string `json:"path"`
		Label string `json:"label"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	clean := filepath.Clean(strings.TrimSpace(body.Path))
	info, err := os.Stat(clean)
	if err != nil || !info.IsDir() {
		writeErr(w, http.StatusBadRequest, "folder does not exist or is not a directory")
		return
	}
	label := strings.TrimSpace(body.Label)
	if label == "" {
		label = filepath.Base(clean)
	}
	id := auth.RandomToken(8)
	if _, err := s.db.Exec(`INSERT INTO external_folders(id, path, label) VALUES (?, ?, ?)`, id, clean, label); err != nil {
		writeErr(w, http.StatusConflict, "folder already registered")
		return
	}
	added, _ := s.scanner.ScanFolder(id, clean)
	s.notifyChange()
	writeJSON(w, http.StatusCreated, map[string]any{"id": id, "added": added})
}

func (s *Server) handleScanExternal(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var path string
	if err := s.db.QueryRow(`SELECT path FROM external_folders WHERE id = ?`, id).Scan(&path); err != nil {
		writeErr(w, http.StatusNotFound, "folder not found")
		return
	}
	added, err := s.scanner.ScanFolder(id, path)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"added": added})
}

func (s *Server) handleDeleteExternal(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	_, _ = s.db.Exec(`DELETE FROM external_folders WHERE id = ?`, id)
	s.notifyChange()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// --- Helpers ---

func LANURLs(port int) []string {
	urls := []string{}
	ifaces, err := net.Interfaces()
	if err != nil {
		return urls
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipNet, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsLinkLocalUnicast() {
				continue
			}
			urls = append(urls, fmt.Sprintf("http://%s:%d", ip4.String(), port))
		}
	}
	return urls
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}
