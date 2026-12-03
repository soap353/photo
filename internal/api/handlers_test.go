package api_test

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/soap353/photo/internal/api"
	"github.com/soap353/photo/internal/auth"
	"github.com/soap353/photo/internal/db"
	"github.com/soap353/photo/internal/media"
)

func makeTestPNG(t *testing.T, r, g, b uint8) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	c := color.RGBA{R: r, G: g, B: b, A: 255}
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			img.Set(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func setupTestServer(t *testing.T, noAuth bool) (http.Handler, string, func()) {
	t.Helper()
	dir := t.TempDir()
	conn, err := db.Open(dir)
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	authMgr := auth.New(conn, noAuth)
	thumbs := media.NewThumbPool(conn, dir, 1)
	ingestor := media.NewIngestor(conn, dir, thumbs)
	scanner := media.NewExternalScanner(conn, ingestor)
	fakeFS := fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("<html>ok</html>")}}
	srv := api.NewServer(conn, authMgr, ingestor, thumbs, scanner, 8080, fakeFS)
	cleanup := func() {
		thumbs.Close()
		conn.Close()
	}
	return srv.Handler(), dir, cleanup
}

func TestUploadDedupeAndMMDDYYYYLayout(t *testing.T) {
	h, dataDir, cleanup := setupTestServer(t, true)
	defer cleanup()

	pngBytes := makeTestPNG(t, 40, 120, 240)
	upload := func(name string, payload []byte) map[string]any {
		var body bytes.Buffer
		w := multipart.NewWriter(&body)
		fw, err := w.CreateFormFile("files", name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = fw.Write(payload)
		w.Close()
		req := httptest.NewRequest(http.MethodPost, "/api/assets/upload", &body)
		req.Header.Set("Content-Type", w.FormDataContentType())
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if rr.Code != http.StatusOK {
			t.Fatalf("upload status %d: %s", rr.Code, rr.Body.String())
		}
		var out map[string]any
		_ = json.Unmarshal(rr.Body.Bytes(), &out)
		return out
	}

	res1 := upload("sunset.png", pngBytes)
	u1 := res1["uploaded"].([]any)[0].(map[string]any)
	if u1["duplicate"].(bool) {
		t.Fatalf("first upload should not be duplicate")
	}

	// Second identical upload should dedupe
	res2 := upload("sunset_copy.png", pngBytes)
	u2 := res2["uploaded"].([]any)[0].(map[string]any)
	if !u2["duplicate"].(bool) {
		t.Fatalf("second upload should be duplicate")
	}
	if u1["id"] != u2["id"] {
		t.Fatalf("expected same id on duplicate")
	}

	// Verify MM/DD/YYYY directory structure under dataDir/library
	libRoot := filepath.Join(dataDir, "library")
	var foundPath string
	_ = filepath.Walk(libRoot, func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() && strings.HasSuffix(p, "sunset.png") {
			foundPath = p
		}
		return nil
	})
	if foundPath == "" {
		t.Fatalf("uploaded file not found under %s", libRoot)
	}
	rel, _ := filepath.Rel(libRoot, foundPath)
	parts := strings.Split(filepath.ToSlash(rel), "/")
	if len(parts) != 4 || len(parts[0]) != 2 || len(parts[1]) != 2 || len(parts[2]) != 4 {
		t.Fatalf("expected MM/DD/YYYY/filename layout, got %q", rel)
	}
}

func TestPasswordLockedAlbumAndTimelineHiding(t *testing.T) {
	h, _, cleanup := setupTestServer(t, true)
	defer cleanup()

	// Upload a photo
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("files", "secret.png")
	_, _ = fw.Write(makeTestPNG(t, 200, 30, 80))
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/api/assets/upload", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	var upRes struct {
		Uploaded []struct{ ID string } `json:"uploaded"`
	}
	_ = json.Unmarshal(rr.Body.Bytes(), &upRes)
	assetID := upRes.Uploaded[0].ID

	// Create password-locked album with hideFromTimeline=true
	createReq := httptest.NewRequest(http.MethodPost, "/api/albums", strings.NewReader(`{"name":"Vault","password":"mysecret","hideFromTimeline":true}`))
	createRR := httptest.NewRecorder()
	h.ServeHTTP(createRR, createReq)
	if createRR.Code != http.StatusCreated {
		t.Fatalf("create album: %d %s", createRR.Code, createRR.Body.String())
	}
	var alRes struct{ ID string }
	_ = json.Unmarshal(createRR.Body.Bytes(), &alRes)

	// Add asset to locked album
	addReq := httptest.NewRequest(http.MethodPost, "/api/albums/"+alRes.ID+"/assets", strings.NewReader(`{"assetIds":["`+assetID+`"]}`))
	addRR := httptest.NewRecorder()
	h.ServeHTTP(addRR, addReq)
	if addRR.Code != http.StatusOK {
		t.Fatalf("add asset to album: %d", addRR.Code)
	}

	// Fresh client (no unlock cookie) should get 403 on album assets
	lockedReq := httptest.NewRequest(http.MethodGet, "/api/albums/"+alRes.ID+"/assets", nil)
	lockedRR := httptest.NewRecorder()
	h.ServeHTTP(lockedRR, lockedReq)
	if lockedRR.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for locked album, got %d", lockedRR.Code)
	}

	// Fresh client should NOT see hidden vault asset in timeline
	tlReq := httptest.NewRequest(http.MethodGet, "/api/assets", nil)
	tlRR := httptest.NewRecorder()
	h.ServeHTTP(tlRR, tlReq)
	var tlOut struct {
		Assets []struct{ ID string } `json:"assets"`
	}
	_ = json.Unmarshal(tlRR.Body.Bytes(), &tlOut)
	if len(tlOut.Assets) != 0 {
		t.Fatalf("expected hidden vault asset to be excluded from timeline, got %d", len(tlOut.Assets))
	}

	// Wrong password fails with 401
	badUnlock := httptest.NewRequest(http.MethodPost, "/api/albums/"+alRes.ID+"/unlock", strings.NewReader(`{"password":"wrong"}`))
	badRR := httptest.NewRecorder()
	h.ServeHTTP(badRR, badUnlock)
	if badRR.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong password, got %d", badRR.Code)
	}

	// Right password succeeds and returns session cookie
	okUnlock := httptest.NewRequest(http.MethodPost, "/api/albums/"+alRes.ID+"/unlock", strings.NewReader(`{"password":"mysecret"}`))
	okRR := httptest.NewRecorder()
	h.ServeHTTP(okRR, okUnlock)
	if okRR.Code != http.StatusOK {
		t.Fatalf("expected 200 unlock, got %d", okRR.Code)
	}
	cookies := okRR.Result().Cookies()
	if len(cookies) == 0 {
		t.Fatalf("expected session cookie on unlock")
	}

	// With cookie, album assets now return 200 with the secret photo
	openReq := httptest.NewRequest(http.MethodGet, "/api/albums/"+alRes.ID+"/assets", nil)
	for _, c := range cookies {
		openReq.AddCookie(c)
	}
	openRR := httptest.NewRecorder()
	h.ServeHTTP(openRR, openReq)
	if openRR.Code != http.StatusOK {
		t.Fatalf("expected 200 after unlock, got %d: %s", openRR.Code, openRR.Body.String())
	}
}

func TestExternalFolderIndexingNoCopy(t *testing.T) {
	h, _, cleanup := setupTestServer(t, true)
	defer cleanup()

	extDir := t.TempDir()
	extFile := filepath.Join(extDir, "trip.png")
	if err := os.WriteFile(extFile, makeTestPNG(t, 10, 200, 100), 0o644); err != nil {
		t.Fatal(err)
	}

	payload, _ := json.Marshal(map[string]string{"path": extDir, "label": "Trips"})
	req := httptest.NewRequest(http.MethodPost, "/api/external-folders", bytes.NewReader(payload))
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusCreated {
		t.Fatalf("add external folder: %d %s", rr.Code, rr.Body.String())
	}
	var out struct {
		ID    string `json:"id"`
		Added int    `json:"added"`
	}
	_ = json.Unmarshal(rr.Body.Bytes(), &out)
	if out.Added != 1 {
		t.Fatalf("expected 1 indexed file, got %d", out.Added)
	}

	// Removing external folder must NOT delete original file on disk
	delReq := httptest.NewRequest(http.MethodDelete, "/api/external-folders/"+out.ID, nil)
	delRR := httptest.NewRecorder()
	h.ServeHTTP(delRR, delReq)
	if delRR.Code != http.StatusOK {
		t.Fatalf("delete external folder: %d", delRR.Code)
	}
	if _, err := os.Stat(extFile); err != nil {
		t.Fatalf("external file should remain untouched on disk: %v", err)
	}
}

func TestSortOptionsAndSmallThumb(t *testing.T) {
	h, _, cleanup := setupTestServer(t, true)
	defer cleanup()

	upload := func(name string, r uint8) string {
		var body bytes.Buffer
		w := multipart.NewWriter(&body)
		fw, _ := w.CreateFormFile("files", name)
		_, _ = fw.Write(makeTestPNG(t, r, 100, 150))
		w.Close()
		req := httptest.NewRequest(http.MethodPost, "/api/assets/upload", &body)
		req.Header.Set("Content-Type", w.FormDataContentType())
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		var out struct {
			Uploaded []struct{ ID string } `json:"uploaded"`
		}
		_ = json.Unmarshal(rr.Body.Bytes(), &out)
		return out.Uploaded[0].ID
	}

	idB := upload("zebra.png", 10)
	_ = upload("alpha.png", 200)

	// Sort by name_asc + verify pagination hasMore
	req := httptest.NewRequest(http.MethodGet, "/api/assets?sort=name_asc&limit=1&offset=0", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	var page1 struct {
		Assets  []struct{ OrigName string } `json:"assets"`
		HasMore bool                        `json:"hasMore"`
	}
	_ = json.Unmarshal(rr.Body.Bytes(), &page1)
	if len(page1.Assets) != 1 || page1.Assets[0].OrigName != "alpha.png" || !page1.HasMore {
		t.Fatalf("expected page 1 alpha.png with hasMore=true, got %+v", page1)
	}

	req2 := httptest.NewRequest(http.MethodGet, "/api/assets?sort=name_asc&limit=1&offset=1", nil)
	rr2 := httptest.NewRecorder()
	h.ServeHTTP(rr2, req2)
	var page2 struct {
		Assets  []struct{ OrigName string } `json:"assets"`
		HasMore bool                        `json:"hasMore"`
	}
	_ = json.Unmarshal(rr2.Body.Bytes(), &page2)
	if len(page2.Assets) != 1 || page2.Assets[0].OrigName != "zebra.png" || page2.HasMore {
		t.Fatalf("expected page 2 zebra.png with hasMore=false, got %+v", page2)
	}

	// Small thumbnail endpoint works
	tReq := httptest.NewRequest(http.MethodGet, "/api/assets/"+idB+"/thumb?size=sm", nil)
	tRR := httptest.NewRecorder()
	h.ServeHTTP(tRR, tReq)
	if tRR.Code != http.StatusOK {
		t.Fatalf("expected 200 for sm thumb, got %d", tRR.Code)
	}
}

func TestCustomStorageRAIDMirrorAndTrash(t *testing.T) {
	h, _, cleanup := setupTestServer(t, true)
	defer cleanup()

	customDir := t.TempDir()
	mirrorDir := t.TempDir()

	// Configure custom primary storage folder & RAID-1 mirror folder via Settings API
	patchBody, _ := json.Marshal(map[string]any{
		"storageDir": customDir,
		"mirrorDir":  mirrorDir,
	})
	pReq := httptest.NewRequest(http.MethodPatch, "/api/settings", bytes.NewReader(patchBody))
	pRR := httptest.NewRecorder()
	h.ServeHTTP(pRR, pReq)
	if pRR.Code != http.StatusOK {
		t.Fatalf("patch settings: %d %s", pRR.Code, pRR.Body.String())
	}

	// Upload photo — should land in BOTH customDir and mirrorDir
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("files", "mirrored.png")
	_, _ = fw.Write(makeTestPNG(t, 99, 180, 220))
	mw.Close()
	upReq := httptest.NewRequest(http.MethodPost, "/api/assets/upload", &body)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upRR := httptest.NewRecorder()
	h.ServeHTTP(upRR, upReq)
	var upOut struct {
		Uploaded []struct{ ID string } `json:"uploaded"`
	}
	_ = json.Unmarshal(upRR.Body.Bytes(), &upOut)
	id := upOut.Uploaded[0].ID

	findFile := func(root, name string) bool {
		found := false
		_ = filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
			if err == nil && !info.IsDir() && strings.HasSuffix(p, name) {
				found = true
			}
			return nil
		})
		return found
	}
	if !findFile(customDir, "mirrored.png") {
		t.Fatalf("expected file in custom primary storage dir")
	}
	mirrored := false
	for i := 0; i < 50; i++ {
		if findFile(mirrorDir, "mirrored.png") {
			mirrored = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !mirrored {
		t.Fatalf("expected file mirrored in RAID-1 mirror dir")
	}

	// Soft-delete -> moves to Trash (excluded from /api/assets, visible in /api/trash)
	delReq := httptest.NewRequest(http.MethodDelete, "/api/assets/"+id, nil)
	delRR := httptest.NewRecorder()
	h.ServeHTTP(delRR, delReq)
	if delRR.Code != http.StatusOK {
		t.Fatalf("soft delete failed: %d", delRR.Code)
	}

	trReq := httptest.NewRequest(http.MethodGet, "/api/trash", nil)
	trRR := httptest.NewRecorder()
	h.ServeHTTP(trRR, trReq)
	var trOut struct {
		Items []struct{ ID string } `json:"items"`
	}
	_ = json.Unmarshal(trRR.Body.Bytes(), &trOut)
	if len(trOut.Items) != 1 || trOut.Items[0].ID != id {
		t.Fatalf("expected 1 trashed item, got %+v", trOut.Items)
	}

	// Restore from Trash
	resReq := httptest.NewRequest(http.MethodPost, "/api/trash/"+id+"/restore", nil)
	resRR := httptest.NewRecorder()
	h.ServeHTTP(resRR, resReq)
	if resRR.Code != http.StatusOK {
		t.Fatalf("restore failed: %d", resRR.Code)
	}

	// Batch ZIP download
	zipReq := httptest.NewRequest(http.MethodPost, "/api/assets/batch/zip", strings.NewReader(`{"assetIds":["`+id+`"]}`))
	zipRR := httptest.NewRecorder()
	h.ServeHTTP(zipRR, zipReq)
	if zipRR.Code != http.StatusOK || zipRR.Header().Get("Content-Type") != "application/zip" {
		t.Fatalf("batch zip failed: %d %s", zipRR.Code, zipRR.Header().Get("Content-Type"))
	}

	// Verify uploadConcurrency=0 (Unlimited) persists and asset metadata includes sha256 + storagePath + exif
	u0Req := httptest.NewRequest(http.MethodPatch, "/api/settings", strings.NewReader(`{"uploadConcurrency":0}`))
	u0RR := httptest.NewRecorder()
	h.ServeHTTP(u0RR, u0Req)
	var sOut struct {
		UploadConcurrency int `json:"uploadConcurrency"`
	}
	_ = json.Unmarshal(u0RR.Body.Bytes(), &sOut)
	if sOut.UploadConcurrency != 0 {
		t.Fatalf("expected uploadConcurrency 0 (unlimited), got %d", sOut.UploadConcurrency)
	}

	metaReq := httptest.NewRequest(http.MethodGet, "/api/assets/"+id, nil)
	metaRR := httptest.NewRecorder()
	h.ServeHTTP(metaRR, metaReq)
	var aOut struct {
		SHA256      string         `json:"sha256"`
		StoragePath string         `json:"storagePath"`
		Exif        map[string]any `json:"exif"`
	}
	_ = json.Unmarshal(metaRR.Body.Bytes(), &aOut)
	if aOut.SHA256 == "" || aOut.StoragePath == "" || aOut.Exif["mime"] == nil {
		t.Fatalf("expected full metadata (sha256, storagePath, exif.mime), got %+v", aOut)
	}
}

func TestSecurityHardening(t *testing.T) {
	h, _, cleanup := setupTestServer(t, false)
	defer cleanup()

	// 1. Setup master password
	setupReq := httptest.NewRequest(http.MethodPost, "/api/setup", strings.NewReader(`{"mode":"password","password":"topsecret"}`))
	setupRR := httptest.NewRecorder()
	h.ServeHTTP(setupRR, setupReq)
	if setupRR.Code != http.StatusOK {
		t.Fatalf("setup failed: %d", setupRR.Code)
	}
	authCookies := setupRR.Result().Cookies()

	// 2. Cross-site POST should be blocked (CSRF)
	csrfReq := httptest.NewRequest(http.MethodPost, "/api/albums", strings.NewReader(`{"name":"Evil"}`))
	csrfReq.Header.Set("Sec-Fetch-Site", "cross-site")
	for _, c := range authCookies {
		csrfReq.AddCookie(c)
	}
	csrfRR := httptest.NewRecorder()
	h.ServeHTTP(csrfRR, csrfReq)
	if csrfRR.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-site POST, got %d", csrfRR.Code)
	}

	// 3. Upload HTML file — serving it must include CSP: sandbox, nosniff, and attachment disposition
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("files", "xss.html")
	_, _ = fw.Write([]byte("<script>alert(1)</script>"))
	mw.Close()
	upReq := httptest.NewRequest(http.MethodPost, "/api/assets/upload", &body)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	for _, c := range authCookies {
		upReq.AddCookie(c)
	}
	upRR := httptest.NewRecorder()
	h.ServeHTTP(upRR, upReq)
	var upOut struct {
		Uploaded []struct{ ID string } `json:"uploaded"`
	}
	_ = json.Unmarshal(upRR.Body.Bytes(), &upOut)

	serveReq := httptest.NewRequest(http.MethodGet, "/api/assets/"+upOut.Uploaded[0].ID+"/file", nil)
	for _, c := range authCookies {
		serveReq.AddCookie(c)
	}
	serveRR := httptest.NewRecorder()
	h.ServeHTTP(serveRR, serveReq)
	if serveRR.Header().Get("Content-Security-Policy") != "sandbox" {
		t.Fatalf("expected CSP sandbox header, got %q", serveRR.Header().Get("Content-Security-Policy"))
	}
	if serveRR.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("expected nosniff header")
	}
	if !strings.Contains(serveRR.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("expected attachment disposition for HTML file, got %q", serveRR.Header().Get("Content-Disposition"))
	}

	// 4. Forged share cookie ("ok") must be rejected on password-protected share
	shReq := httptest.NewRequest(http.MethodPost, "/api/shares", strings.NewReader(`{"targetType":"asset","targetId":"`+upOut.Uploaded[0].ID+`","password":"sharepw"}`))
	for _, c := range authCookies {
		shReq.AddCookie(c)
	}
	shRR := httptest.NewRecorder()
	h.ServeHTTP(shRR, shReq)
	var shOut struct{ Token string }
	_ = json.Unmarshal(shRR.Body.Bytes(), &shOut)

	forgedReq := httptest.NewRequest(http.MethodGet, "/api/public/share/"+shOut.Token, nil)
	forgedReq.AddCookie(&http.Cookie{Name: "luma_share_" + shOut.Token, Value: "ok"})
	forgedRR := httptest.NewRecorder()
	h.ServeHTTP(forgedRR, forgedReq)
	var forgedOut struct{ Locked bool }
	_ = json.Unmarshal(forgedRR.Body.Bytes(), &forgedOut)
	if !forgedOut.Locked {
		t.Fatalf("expected forged share cookie to remain locked")
	}

	// 5. Brute-force login rate limiter triggers 429 after 10 attempts
	var lastCode int
	for i := 0; i < 12; i++ {
		lr := httptest.NewRequest(http.MethodPost, "/api/login", strings.NewReader(`{"password":"wrong"}`))
		lr.RemoteAddr = "192.168.1.99:12345"
		lrr := httptest.NewRecorder()
		h.ServeHTTP(lrr, lr)
		lastCode = lrr.Code
	}
	if lastCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 rate limit on brute-force login, got %d", lastCode)
	}
}
