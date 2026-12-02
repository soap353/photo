package api

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/soap353/photo/internal/auth"
	"github.com/soap353/photo/internal/db"
)

// rateLimiter enforces a simple sliding-window limit per client IP on auth/unlock endpoints.
type rateLimiter struct {
	mu       sync.Mutex
	attempts map[string][]time.Time
}

func newRateLimiter() *rateLimiter {
	return &rateLimiter{attempts: map[string][]time.Time{}}
}

func (rl *rateLimiter) Allow(r *http.Request, limit int, window time.Duration) bool {
	ip := clientIP(r)
	now := time.Now()
	cutoff := now.Add(-window)

	rl.mu.Lock()
	defer rl.mu.Unlock()

	if len(rl.attempts) > 1000 {
		for k, v := range rl.attempts {
			if len(v) == 0 || !v[len(v)-1].After(cutoff) {
				delete(rl.attempts, k)
			}
		}
	}

	list := rl.attempts[ip]
	kept := list[:0]
	for _, t := range list {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	if len(kept) >= limit {
		rl.attempts[ip] = kept
		return false
	}
	rl.attempts[ip] = append(kept, now)
	return true
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// securityMiddleware adds defense-in-depth HTTP headers and blocks cross-site state mutations (CSRF).
func securityMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		w.Header().Set("Referrer-Policy", "same-origin")

		// Block cross-site POST/PATCH/DELETE requests from untrusted origins (CSRF protection)
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
			if sfs := r.Header.Get("Sec-Fetch-Site"); sfs == "cross-site" {
				writeErr(w, http.StatusForbidden, "cross-site request blocked")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) hmacSecret() string {
	sec := db.GetSetting(s.db, "hmac_secret", "")
	if sec == "" {
		sec = auth.RandomToken(32)
		_ = db.SetSetting(s.db, "hmac_secret", sec)
	}
	return sec
}

func (s *Server) signShareCookie(token string) string {
	mac := hmac.New(sha256.New, []byte(s.hmacSecret()))
	mac.Write([]byte("share:" + token))
	return hex.EncodeToString(mac.Sum(nil))
}

func (s *Server) verifyShareCookie(token, value string) bool {
	if value == "" {
		return false
	}
	expected := s.signShareCookie(token)
	return hmac.Equal([]byte(expected), []byte(value))
}

func isActiveScriptMime(mimeType string) bool {
	m := strings.ToLower(strings.TrimSpace(mimeType))
	return strings.HasPrefix(m, "text/html") ||
		strings.HasPrefix(m, "application/xhtml") ||
		strings.HasPrefix(m, "image/svg") ||
		strings.Contains(m, "javascript")
}
