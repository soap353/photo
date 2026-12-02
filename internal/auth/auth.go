package auth

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"golang.org/x/crypto/bcrypt"
)

const (
	CookieName  = "luma_session"
	sessionTTL  = 30 * 24 * time.Hour
	bcryptCost  = 10
)

type Manager struct {
	db     *sql.DB
	noAuth bool
}

func New(db *sql.DB, noAuth bool) *Manager {
	return &Manager{db: db, noAuth: noAuth}
}

func (m *Manager) NoAuth() bool {
	return m.noAuth
}

func (m *Manager) IsSetup() (bool, error) {
	if m.noAuth {
		return true, nil
	}
	var val string
	err := m.db.QueryRow(`SELECT value FROM settings WHERE key = 'auth_mode'`).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil && val != "", err
}

func (m *Manager) AuthMode() (string, error) {
	if m.noAuth {
		return "none", nil
	}
	var val string
	err := m.db.QueryRow(`SELECT value FROM settings WHERE key = 'auth_mode'`).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return val, err
}

func (m *Manager) Setup(mode, password string) error {
	if mode == "none" {
		_, err := m.db.Exec(`INSERT OR REPLACE INTO settings(key, value) VALUES ('auth_mode', 'none')`)
		return err
	}
	if len(password) < 4 {
		return errors.New("password must be at least 4 characters")
	}
	hash, err := HashPassword(password)
	if err != nil {
		return err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`INSERT OR REPLACE INTO settings(key, value) VALUES ('auth_mode', 'password')`); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT OR REPLACE INTO settings(key, value) VALUES ('password_hash', ?)`, hash); err != nil {
		return err
	}
	return tx.Commit()
}

func (m *Manager) VerifyMasterPassword(password string) (bool, error) {
	var hash string
	err := m.db.QueryRow(`SELECT value FROM settings WHERE key = 'password_hash'`).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return CheckPassword(hash, password), nil
}

func HashPassword(pw string) (string, error) {
	b, err := bcrypt.GenerateFromPassword([]byte(pw), bcryptCost)
	return string(b), err
}

func CheckPassword(hash, pw string) bool {
	if hash == "" {
		return true
	}
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(pw)) == nil
}

func RandomToken(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (m *Manager) CreateSession(w http.ResponseWriter) (string, error) {
	token := RandomToken(24)
	exp := time.Now().UTC().Add(sessionTTL)
	if _, err := m.db.Exec(`INSERT INTO sessions(token, expires_at, unlocked_albums) VALUES (?, ?, '[]')`, token, exp); err != nil {
		return "", err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    token,
		Path:     "/",
		Expires:  exp,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
	return token, nil
}

func (m *Manager) ClearSession(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(CookieName); err == nil && c.Value != "" {
		_, _ = m.db.Exec(`DELETE FROM sessions WHERE token = ?`, c.Value)
	}
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
}

// GetOrCreateSession ensures a valid session token exists (used for album-unlock cookies even in Trusted LAN mode).
func (m *Manager) GetOrCreateSession(w http.ResponseWriter, r *http.Request) (string, error) {
	if token, ok := m.ValidSessionToken(r); ok {
		return token, nil
	}
	return m.CreateSession(w)
}

func (m *Manager) ValidSessionToken(r *http.Request) (string, bool) {
	c, err := r.Cookie(CookieName)
	if err != nil || c.Value == "" {
		return "", false
	}
	var exp time.Time
	err = m.db.QueryRow(`SELECT expires_at FROM sessions WHERE token = ?`, c.Value).Scan(&exp)
	if err != nil || time.Now().UTC().After(exp) {
		return "", false
	}
	return c.Value, true
}

func (m *Manager) IsAuthenticated(r *http.Request) bool {
	mode, err := m.AuthMode()
	if err != nil {
		return false
	}
	if mode == "none" {
		return true
	}
	if mode == "" {
		return false
	}
	_, ok := m.ValidSessionToken(r)
	return ok
}

func (m *Manager) UnlockedAlbums(r *http.Request) map[string]bool {
	res := map[string]bool{}
	token, ok := m.ValidSessionToken(r)
	if !ok {
		return res
	}
	var raw string
	if err := m.db.QueryRow(`SELECT unlocked_albums FROM sessions WHERE token = ?`, token).Scan(&raw); err != nil {
		return res
	}
	var list []string
	if err := json.Unmarshal([]byte(raw), &list); err == nil {
		for _, id := range list {
			res[id] = true
		}
	}
	return res
}

func (m *Manager) UnlockAlbum(w http.ResponseWriter, r *http.Request, albumID string) error {
	token, err := m.GetOrCreateSession(w, r)
	if err != nil {
		return err
	}
	unlocked := m.UnlockedAlbums(r)
	unlocked[albumID] = true
	list := make([]string, 0, len(unlocked))
	for id := range unlocked {
		list = append(list, id)
	}
	b, _ := json.Marshal(list)
	_, err = m.db.Exec(`UPDATE sessions SET unlocked_albums = ? WHERE token = ?`, string(b), token)
	return err
}

func (m *Manager) LockAlbumSession(r *http.Request, albumID string) error {
	token, ok := m.ValidSessionToken(r)
	if !ok {
		return nil
	}
	unlocked := m.UnlockedAlbums(r)
	delete(unlocked, albumID)
	list := make([]string, 0, len(unlocked))
	for id := range unlocked {
		list = append(list, id)
	}
	b, _ := json.Marshal(list)
	_, err := m.db.Exec(`UPDATE sessions SET unlocked_albums = ? WHERE token = ?`, string(b), token)
	return err
}
