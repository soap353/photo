package api

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"mime/multipart"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	"github.com/soap353/photo/internal/auth"
	"github.com/soap353/photo/internal/db"
	"github.com/soap353/photo/internal/media"
)

func TestPQVaultV3MultiChunkSeekAndTamper(t *testing.T) {
	dir := t.TempDir()
	vk, err := media.LoadOrCreateMasterPQKey(dir)
	if err != nil {
		t.Fatalf("LoadOrCreateMasterPQKey: %v", err)
	}
	// Reload from disk and verify deterministic key load
	vk2, err := media.LoadOrCreateMasterPQKey(dir)
	if err != nil {
		t.Fatalf("reload master key: %v", err)
	}
	if !bytes.Equal(vk.Classic, vk2.Classic) {
		t.Fatalf("reloaded classic key mismatch")
	}

	// Create 2.3 MiB random payload (spans 3 x 1 MiB GCM chunks)
	plain := make([]byte, 2*1024*1024+300*1024)
	if _, err := rand.Read(plain); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	srcPath := filepath.Join(dir, "sample.bin")
	if err := os.WriteFile(srcPath, plain, 0o600); err != nil {
		t.Fatalf("write src: %v", err)
	}

	if err := media.EncryptFileToVaultPQ(srcPath, srcPath, vk); err != nil {
		t.Fatalf("EncryptFileToVaultPQ: %v", err)
	}
	if !media.IsVaultFileV3(srcPath) {
		t.Fatalf("expected LUMAV3 vault header")
	}
	raw, _ := os.ReadFile(srcPath)
	if !bytes.HasPrefix(raw, []byte("LUMAV3")) {
		t.Fatalf("expected LUMAV3 magic, got %q", raw[:6])
	}

	// Verify full read + random Seek across chunk boundaries
	vr, size, err := media.OpenVaultReaderPQ(srcPath, vk2)
	if err != nil {
		t.Fatalf("OpenVaultReaderPQ: %v", err)
	}
	defer vr.Close()

	if size != int64(len(plain)) {
		t.Fatalf("size mismatch: got %d want %d", size, len(plain))
	}
	got, err := io.ReadAll(vr)
	if err != nil {
		t.Fatalf("ReadAll: %v", err)
	}
	if !bytes.Equal(got, plain) {
		t.Fatalf("decrypted content mismatch")
	}

	// Seek near chunk 1 -> chunk 2 boundary
	seekPos := int64(1024*1024 - 128)
	if _, err := vr.Seek(seekPos, io.SeekStart); err != nil {
		t.Fatalf("Seek: %v", err)
	}
	buf := make([]byte, 512)
	if _, err := io.ReadFull(vr, buf); err != nil {
		t.Fatalf("ReadFull after seek: %v", err)
	}
	if !bytes.Equal(buf, plain[seekPos:seekPos+512]) {
		t.Fatalf("seek slice mismatch")
	}

	// Tamper with ciphertext byte -> must fail GCM auth
	raw[len(raw)-50] ^= 0xFF
	tampered := filepath.Join(dir, "tampered.bin")
	if err := os.WriteFile(tampered, raw, 0o600); err != nil {
		t.Fatalf("write tampered: %v", err)
	}
	tvr, _, err := media.OpenVaultReaderPQ(tampered, vk2)
	if err != nil {
		t.Fatalf("OpenVaultReaderPQ tampered: %v", err)
	}
	defer tvr.Close()
	if _, err := io.ReadAll(tvr); err == nil {
		t.Fatalf("expected GCM auth error on tampered ciphertext")
	}
}

func TestRetroactiveLibraryPQMigrationAndServing(t *testing.T) {
	dir := t.TempDir()
	conn, err := db.Open(dir)
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	defer conn.Close()

	authMgr := auth.New(conn, true)
	thumbs := media.NewThumbPool(conn, dir, 1)
	defer thumbs.Close()
	ing := media.NewIngestor(conn, dir, thumbs)
	scanner := media.NewExternalScanner(conn, ing)
	fakeFS := fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("<html>ok</html>")}}
	srv := NewServer(conn, authMgr, ing, thumbs, scanner, 8080, fakeFS)
	h := srv.Handler()

	// Simulate an older plaintext asset + thumbnail already in the library before PQ upgrade
	assetID := "legacy-pq-asset-1"
	origPath := filepath.Join(dir, "originals", "2025", "01", "legacy.jpg")
	thumbPath := filepath.Join(thumbs.ThumbDir(), "deadbeef1234.jpg")
	if err := os.MkdirAll(filepath.Dir(origPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(thumbPath), 0o755); err != nil {
		t.Fatal(err)
	}
	origBytes := []byte("JPEG-PLAINTEXT-ORIGINAL-BYTES-FOR-PQ-MIGRATION")
	thumbBytes := []byte("WEBP-PLAINTEXT-THUMB-BYTES-FOR-PQ-MIGRATION")
	if err := os.WriteFile(origPath, origBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(thumbPath, thumbBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	_, err = conn.Exec(`
		INSERT INTO assets (id, sha256, orig_name, storage_path, thumb_path, mime, kind, size_bytes, width, height, taken_at, created_at, batch_ts, batch_seq)
		VALUES (?, ?, 'legacy.jpg', ?, ?, 'image/jpeg', 'image', ?, 100, 100, '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z', 1000, 0)
	`, assetID, "deadbeef1234", origPath, thumbPath, len(origBytes))
	if err != nil {
		t.Fatalf("insert legacy asset: %v", err)
	}

	// Run retroactive PQ migration synchronously
	srv.MigrateLibraryToPQ()

	// Both original and thumbnail on disk must now be LUMAV3 .lumaenc encrypted and plaintext removed
	thumbPQ := filepath.Join(thumbs.ThumbDir(), "deadbeef1234_md.lumaenc")
	for _, p := range []string{origPath + ".lumaenc", thumbPQ} {
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read %s: %v", p, err)
		}
		if !bytes.HasPrefix(raw, []byte("LUMAV3")) {
			t.Fatalf("expected %s to be LUMAV3 encrypted after migration", p)
		}
	}
	if _, err := os.Stat(origPath); !os.IsNotExist(err) {
		t.Fatalf("expected plaintext original %s to be removed after PQ migration", origPath)
	}
	if _, err := os.Stat(thumbPath); !os.IsNotExist(err) {
		t.Fatalf("expected plaintext thumb %s to be removed after PQ migration", thumbPath)
	}

	// Serving via HTTP must decrypt transparently and return exact original bytes
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/api/assets/"+assetID+"/file", nil))
	if rec.Code != 200 || !bytes.Equal(rec.Body.Bytes(), origBytes) {
		t.Fatalf("GET /file status=%d len=%d want 200 len=%d", rec.Code, rec.Body.Len(), len(origBytes))
	}

	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, httptest.NewRequest("GET", "/api/assets/"+assetID+"/thumb?size=md", nil))
	if rec2.Code != 200 || !bytes.Equal(rec2.Body.Bytes(), thumbBytes) {
		t.Fatalf("GET /thumb status=%d len=%d want 200 len=%d", rec2.Code, rec2.Body.Len(), len(thumbBytes))
	}
}

func TestLockedAlbumPQEncryptionOnCreateAndUnlock(t *testing.T) {
	dir := t.TempDir()
	conn, err := db.Open(dir)
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	defer conn.Close()

	authMgr := auth.New(conn, true)
	thumbs := media.NewThumbPool(conn, dir, 1)
	defer thumbs.Close()
	ing := media.NewIngestor(conn, dir, thumbs)
	scanner := media.NewExternalScanner(conn, ing)
	fakeFS := fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("<html>ok</html>")}}
	srv := NewServer(conn, authMgr, ing, thumbs, scanner, 8080, fakeFS)
	h := srv.Handler()

	// Create a password-locked album -> must generate ML-KEM-1024 pq_key_enc
	body := bytes.NewBufferString(`{"name":"PQ Vault","password":"quantum-safe-password"}`)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/api/albums", body))
	if rec.Code != 201 {
		t.Fatalf("POST /api/albums status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}

	var pqEnc string
	if err := conn.QueryRow(`SELECT pq_key_enc FROM albums WHERE id = ?`, created.ID).Scan(&pqEnc); err != nil {
		t.Fatal(err)
	}
	if pqEnc == "" {
		t.Fatalf("expected non-empty pq_key_enc for locked album")
	}

	// Simulate a fresh server restart (no keys in RAM) and unlock with password
	srv2 := NewServer(conn, authMgr, ing, thumbs, scanner, 8080, fakeFS)
	h2 := srv2.Handler()

	recUnlock := httptest.NewRecorder()
	h2.ServeHTTP(recUnlock, httptest.NewRequest("POST", "/api/albums/"+created.ID+"/unlock", bytes.NewBufferString(`{"password":"quantum-safe-password"}`)))
	if recUnlock.Code != 200 {
		t.Fatalf("unlock failed: status=%d body=%s", recUnlock.Code, recUnlock.Body.String())
	}
	vk := srv2.getVaultKey(created.ID)
	if vk == nil || !vk.HasPQ() {
		t.Fatalf("expected ML-KEM-1024 keypair loaded in RAM after unlock")
	}
}

func TestCustomSortAndReorderDescAsc(t *testing.T) {
	dir := t.TempDir()
	conn, err := db.Open(dir)
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	defer conn.Close()

	authMgr := auth.New(conn, true)
	thumbs := media.NewThumbPool(conn, dir, 1)
	defer thumbs.Close()
	ing := media.NewIngestor(conn, dir, thumbs)
	scanner := media.NewExternalScanner(conn, ing)
	fakeFS := fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("<html>ok</html>")}}
	srv := NewServer(conn, authMgr, ing, thumbs, scanner, 8080, fakeFS)
	h := srv.Handler()

	// Insert 3 assets in order A (oldest), B, C (newest)
	for i, id := range []string{"a1", "a2", "a3"} {
		_, err := conn.Exec(`
			INSERT INTO assets (id, sha256, orig_name, storage_path, mime, kind, size_bytes, width, height, taken_at, created_at, batch_ts, batch_seq, custom_order)
			VALUES (?, ?, ?, ?, 'image/jpeg', 'image', 10, 100, 100, '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z', ?, 0, ?)
		`, id, "sha-"+id, id+".jpg", filepath.Join(dir, id+".jpg"), int64(1000+i*100), float64(1000+i*100)*10000.0)
		if err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}

	// Move a1 between a3 and a2 in custom_desc -> expected desc order: a3, a1, a2
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/api/assets/reorder", bytes.NewBufferString(`{"assetId":"a1","beforeId":"a3","afterId":"a2","dir":"desc"}`)))
	if rec.Code != 200 {
		t.Fatalf("reorder failed: %d %s", rec.Code, rec.Body.String())
	}

	listOrder := func(sortParam string) []string {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest("GET", "/api/assets?sort="+sortParam, nil))
		var resp struct {
			Assets []struct {
				ID string `json:"id"`
			} `json:"assets"`
		}
		_ = json.Unmarshal(r.Body.Bytes(), &resp)
		ids := make([]string, len(resp.Assets))
		for i, a := range resp.Assets {
			ids[i] = a.ID
		}
		return ids
	}

	gotDesc := listOrder("custom_desc")
	if len(gotDesc) != 3 || gotDesc[0] != "a3" || gotDesc[1] != "a1" || gotDesc[2] != "a2" {
		t.Fatalf("custom_desc mismatch: got %v want [a3 a1 a2]", gotDesc)
	}
	gotAsc := listOrder("custom_asc")
	if len(gotAsc) != 3 || gotAsc[0] != "a2" || gotAsc[1] != "a1" || gotAsc[2] != "a3" {
		t.Fatalf("custom_asc mismatch: got %v want [a2 a1 a3]", gotAsc)
	}
}

func TestCameraRawUploadThumbnailAndViewing(t *testing.T) {
	dir := t.TempDir()
	conn, err := db.Open(dir)
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	defer conn.Close()

	authMgr := auth.New(conn, true)
	thumbs := media.NewThumbPool(conn, dir, 1)
	defer thumbs.Close()
	ing := media.NewIngestor(conn, dir, thumbs)
	scanner := media.NewExternalScanner(conn, ing)
	fakeFS := fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("<html>ok</html>")}}
	srv := NewServer(conn, authMgr, ing, thumbs, scanner, 8080, fakeFS)
	h := srv.Handler()

	// Build a synthetic .dng file containing a TIFF header + 320x240 embedded JPEG preview
	img := image.NewRGBA(image.Rect(0, 0, 320, 240))
	for y := 0; y < 240; y++ {
		for x := 0; x < 320; x++ {
			img.Set(x, y, color.RGBA{R: 40, G: 160, B: 220, A: 255})
		}
	}
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	var rawBuf bytes.Buffer
	rawBuf.Write([]byte{'I', 'I', 42, 0, 8, 0, 0, 0, 0, 0, 0, 0}) // minimal little-endian TIFF header
	rawBuf.Write(jpgBuf.Bytes())
	rawBytes := rawBuf.Bytes()

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("files", "IMG_0001.DNG")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write(rawBytes)
	mw.Close()

	req := httptest.NewRequest("POST", "/api/assets/upload", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("upload RAW status=%d body=%s", rec.Code, rec.Body.String())
	}
	var upResp struct {
		Uploaded []struct {
			ID   string `json:"id"`
			Kind string `json:"kind"`
		} `json:"uploaded"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &upResp); err != nil || len(upResp.Uploaded) != 1 {
		t.Fatalf("parse upload resp: %v body=%s", err, rec.Body.String())
	}
	assetID := upResp.Uploaded[0].ID
	if upResp.Uploaded[0].Kind != "image" {
		t.Fatalf("expected RAW kind=image, got %q", upResp.Uploaded[0].Kind)
	}

	// Wait briefly for ThumbPool to finish generating thumbnails + PQ-encrypting
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		rThumb := httptest.NewRecorder()
		h.ServeHTTP(rThumb, httptest.NewRequest("GET", "/api/assets/"+assetID+"/thumb?size=md", nil))
		if rThumb.Code == 200 && rThumb.Header().Get("Content-Type") == "image/jpeg" {
			break
		}
		time.Sleep(80 * time.Millisecond)
	}

	// 1. Viewing /file (no ?download=1) must return decoded JPEG preview
	rView := httptest.NewRecorder()
	h.ServeHTTP(rView, httptest.NewRequest("GET", "/api/assets/"+assetID+"/file", nil))
	if rView.Code != 200 || rView.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("GET /file view status=%d ct=%q", rView.Code, rView.Header().Get("Content-Type"))
	}
	if cfg, err := jpeg.DecodeConfig(bytes.NewReader(rView.Body.Bytes())); err != nil || cfg.Width != 320 || cfg.Height != 240 {
		t.Fatalf("decoded RAW preview invalid: cfg=%+v err=%v", cfg, err)
	}

	// 2. Downloading /file?download=1 must return the exact untouched .DNG bytes
	rDl := httptest.NewRecorder()
	h.ServeHTTP(rDl, httptest.NewRequest("GET", "/api/assets/"+assetID+"/file?download=1", nil))
	if rDl.Code != 200 || !bytes.Equal(rDl.Body.Bytes(), rawBytes) {
		t.Fatalf("GET /file?download=1 mismatch: status=%d len=%d want %d", rDl.Code, rDl.Body.Len(), len(rawBytes))
	}
}

func TestBatchRenameAndMultiTag(t *testing.T) {
	dir := t.TempDir()
	conn, err := db.Open(dir)
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	defer conn.Close()

	authMgr := auth.New(conn, true)
	thumbs := media.NewThumbPool(conn, dir, 1)
	defer thumbs.Close()
	ing := media.NewIngestor(conn, dir, thumbs)
	scanner := media.NewExternalScanner(conn, ing)
	fakeFS := fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("<html>ok</html>")}}
	srv := NewServer(conn, authMgr, ing, thumbs, scanner, 8080, fakeFS)
	h := srv.Handler()

	for _, id := range []string{"b1", "b2"} {
		_, err := conn.Exec(`
			INSERT INTO assets (id, sha256, orig_name, storage_path, mime, kind, size_bytes, width, height, taken_at, created_at, batch_ts, batch_seq, custom_order)
			VALUES (?, ?, ?, ?, 'image/jpeg', 'image', 10, 100, 100, '2026-06-01T12:00:00Z', '2026-06-01T12:00:00Z', 1000, 0, 1000)
		`, id, "sha-"+id, id+".jpg", filepath.Join(dir, id+".jpg"))
		if err != nil {
			t.Fatal(err)
		}
	}

	// 1. Bulk rename with pattern
	r2 := httptest.NewRecorder()
	h.ServeHTTP(r2, httptest.NewRequest("POST", "/api/assets/batch", bytes.NewBufferString(`{"action":"rename","assetIds":["b1","b2"],"pattern":"Tokyo_{0n}"}`)))
	if r2.Code != 200 {
		t.Fatalf("rename status=%d %s", r2.Code, r2.Body.String())
	}
	var n1, n2 string
	_ = conn.QueryRow(`SELECT orig_name FROM assets WHERE id = 'b1'`).Scan(&n1)
	_ = conn.QueryRow(`SELECT orig_name FROM assets WHERE id = 'b2'`).Scan(&n2)
	if n1 != "Tokyo_001.jpg" || n2 != "Tokyo_002.jpg" {
		t.Fatalf("rename mismatch: got %q, %q", n1, n2)
	}

	// 2. Comma-separated multi-tag in one step
	r3 := httptest.NewRecorder()
	h.ServeHTTP(r3, httptest.NewRequest("POST", "/api/assets/batch", bytes.NewBufferString(`{"action":"tag","assetIds":["b1","b2"],"tag":"japan, summer"}`)))
	if r3.Code != 200 {
		t.Fatalf("tag status=%d %s", r3.Code, r3.Body.String())
	}
	var tagCnt int
	_ = conn.QueryRow(`SELECT COUNT(*) FROM asset_tags WHERE asset_id = 'b1'`).Scan(&tagCnt)
	if tagCnt != 2 {
		t.Fatalf("expected 2 tags on b1, got %d", tagCnt)
	}
}

func TestHLSMasterAndVariantPlaylists(t *testing.T) {
	dir := t.TempDir()
	conn, err := db.Open(dir)
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	defer conn.Close()

	authMgr := auth.New(conn, true)
	thumbs := media.NewThumbPool(conn, dir, 1)
	defer thumbs.Close()
	ing := media.NewIngestor(conn, dir, thumbs)
	scanner := media.NewExternalScanner(conn, ing)
	fakeFS := fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("<html>ok</html>")}}
	srv := NewServer(conn, authMgr, ing, thumbs, scanner, 8080, fakeFS)
	h := srv.Handler()

	_, err = conn.Exec(`
		INSERT INTO assets (id, sha256, orig_name, storage_path, mime, kind, size_bytes, width, height, duration_sec, taken_at, created_at, batch_ts, batch_seq, custom_order)
		VALUES ('v1', 'sha-v1', '4k.mp4', ?, 'video/mp4', 'video', 1000000, 3840, 2160, 10.5, '2026-06-01T12:00:00Z', '2026-06-01T12:00:00Z', 1000, 0, 1000)
	`, filepath.Join(dir, "4k.mp4"))
	if err != nil {
		t.Fatal(err)
	}

	rMaster := httptest.NewRecorder()
	h.ServeHTTP(rMaster, httptest.NewRequest("GET", "/api/assets/v1/hls/master.m3u8", nil))
	if rMaster.Code != 200 || !bytes.Contains(rMaster.Body.Bytes(), []byte("variant/1080p.m3u8")) || !bytes.Contains(rMaster.Body.Bytes(), []byte("variant/480p.m3u8")) {
		t.Fatalf("unexpected master.m3u8: status=%d body=%s", rMaster.Code, rMaster.Body.String())
	}

	rVar := httptest.NewRecorder()
	h.ServeHTTP(rVar, httptest.NewRequest("GET", "/api/assets/v1/hls/variant/720p.m3u8", nil))
	if rVar.Code != 200 || !bytes.Contains(rVar.Body.Bytes(), []byte("../seg/720p/0.ts")) || !bytes.Contains(rVar.Body.Bytes(), []byte("#EXT-X-ENDLIST")) {
		t.Fatalf("unexpected variant playlist: status=%d body=%s", rVar.Code, rVar.Body.String())
	}

	// End-to-end PQ-encrypted .lumaenc HLS segment encode via 127.0.0.1 loopback bridge
	ffmpeg := thumbs.FFmpegPath()
	if ffmpeg == "" {
		t.Skip("ffmpeg unavailable")
	}
	rawMP4 := filepath.Join(dir, "sample.mp4")
	if out, err := exec.Command(ffmpeg, "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=5:size=1280x720:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", rawMP4).CombinedOutput(); err != nil {
		t.Fatalf("generate test mp4 failed: %v %s", err, string(out))
	}
	encPath := filepath.Join(dir, "sample.mp4.lumaenc")
	if err := media.EncryptFileToVaultPQ(rawMP4, encPath, srv.masterPQ); err != nil {
		t.Fatalf("EncryptFileToVaultPQ: %v", err)
	}
	_, err = conn.Exec(`
		INSERT INTO assets (id, sha256, orig_name, storage_path, mime, kind, size_bytes, width, height, duration_sec, taken_at, created_at, batch_ts, batch_seq, custom_order)
		VALUES ('v2', 'sha-v2', 'sample.mp4', ?, 'video/mp4', 'video', 100000, 1280, 720, 5.0, '2026-06-01T12:00:00Z', '2026-06-01T12:00:00Z', 1001, 0, 1001)
	`, encPath)
	if err != nil {
		t.Fatal(err)
	}
	rSeg0 := httptest.NewRecorder()
	h.ServeHTTP(rSeg0, httptest.NewRequest("GET", "/api/assets/v2/hls/seg/720p/0.ts", nil))
	if rSeg0.Code != 200 || rSeg0.Body.Len() < 1024 || rSeg0.Body.Bytes()[0] != 0x47 {
		t.Fatalf("seg0 failed: status=%d len=%d body=%q", rSeg0.Code, rSeg0.Body.Len(), rSeg0.Body.String()[:min(120, rSeg0.Body.Len())])
	}
	rSeg1 := httptest.NewRecorder()
	h.ServeHTTP(rSeg1, httptest.NewRequest("GET", "/api/assets/v2/hls/seg/480p/1.ts", nil))
	if rSeg1.Code != 200 || rSeg1.Body.Len() < 1024 || rSeg1.Body.Bytes()[0] != 0x47 {
		t.Fatalf("seg1 failed: status=%d len=%d", rSeg1.Code, rSeg1.Body.Len())
	}

	// Verify background PQ-encrypted HLS pre-transcoder creates encrypted disk cache and serves it cleanly
	srv.lastVideoActivity = 0
	srv.precacheVideoHLS("v2")
	cacheDir := srv.hlsCacheDir("v2")
	if _, err := os.Stat(filepath.Join(cacheDir, ".done")); err != nil {
		t.Fatalf("expected .done marker after precacheVideoHLS: %v", err)
	}
	seg0Disk, err := os.ReadFile(filepath.Join(cacheDir, "480p", "0.ts.lumaenc"))
	if err != nil || !bytes.HasPrefix(seg0Disk, []byte("LUMAV3")) {
		t.Fatalf("expected LUMAV3 PQ-encrypted cached segment, err=%v", err)
	}
	globalHLSCache.Clear()
	rCachedPl := httptest.NewRecorder()
	h.ServeHTTP(rCachedPl, httptest.NewRequest("GET", "/api/assets/v2/hls/variant/480p.m3u8", nil))
	if rCachedPl.Code != 200 || !bytes.Contains(rCachedPl.Body.Bytes(), []byte("../seg/480p/0.ts")) {
		t.Fatalf("cached variant playlist failed: status=%d body=%s", rCachedPl.Code, rCachedPl.Body.String())
	}
	rCachedSeg := httptest.NewRecorder()
	h.ServeHTTP(rCachedSeg, httptest.NewRequest("GET", "/api/assets/v2/hls/seg/480p/0.ts", nil))
	if rCachedSeg.Code != 200 || rCachedSeg.Body.Len() < 1024 || rCachedSeg.Body.Bytes()[0] != 0x47 {
		t.Fatalf("cached seg0 failed: status=%d len=%d", rCachedSeg.Code, rCachedSeg.Body.Len())
	}
}
