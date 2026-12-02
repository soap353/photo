package api

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"
)

const githubRepo = "soap353/photo"

func expectedBinaryName() string {
	switch runtime.GOOS {
	case "windows":
		return "luma-windows-amd64.exe"
	case "linux":
		if runtime.GOARCH == "arm64" {
			return "luma-linux-arm64"
		}
		return "luma-linux-amd64"
	default:
		return fmt.Sprintf("luma-%s-%s", runtime.GOOS, runtime.GOARCH)
	}
}

func (s *Server) handleCheckUpdate(w http.ResponseWriter, r *http.Request) {
	client := &http.Client{Timeout: 10 * time.Second}
	req, _ := http.NewRequest(http.MethodGet, "https://api.github.com/repos/"+githubRepo+"/commits/main", nil)
	req.Header.Set("User-Agent", "Luma-Updater")
	req.Header.Set("Accept", "application/vnd.github+json")

	resp, err := client.Do(req)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "could not reach GitHub: "+err.Error())
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		writeErr(w, http.StatusBadGateway, fmt.Sprintf("GitHub API returned HTTP %d", resp.StatusCode))
		return
	}

	var commit struct {
		SHA    string `json:"sha"`
		Commit struct {
			Message string `json:"message"`
		} `json:"commit"`
		HTMLURL string `json:"html_url"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&commit); err != nil {
		writeErr(w, http.StatusBadGateway, "invalid GitHub response")
		return
	}

	shortLatest := commit.SHA
	if len(shortLatest) > 7 {
		shortLatest = shortLatest[:7]
	}
	msg := strings.Split(strings.TrimSpace(commit.Commit.Message), "\n")[0]
	current := s.buildCommit
	updateAvail := current == "dev" || !strings.HasPrefix(commit.SHA, current)

	binName := expectedBinaryName()
	downloadURL := fmt.Sprintf("https://github.com/%s/releases/download/latest/%s", githubRepo, binName)

	writeJSON(w, http.StatusOK, map[string]any{
		"currentCommit":   current,
		"latestCommit":    shortLatest,
		"latestMessage":   msg,
		"commitUrl":       commit.HTMLURL,
		"updateAvailable": updateAvail,
		"binaryName":      binName,
		"downloadUrl":     downloadURL,
		"platform":        runtime.GOOS + "/" + runtime.GOARCH,
	})
}

// handleApplyUpdate downloads the latest prebuilt binary from GitHub Releases and swaps ONLY the executable,
// never touching SQLite data, managed libraries, or RAID-1 mirrors.
func (s *Server) handleApplyUpdate(w http.ResponseWriter, r *http.Request) {
	exePath, err := os.Executable()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "cannot locate running binary: "+err.Error())
		return
	}
	binName := expectedBinaryName()
	downloadURL := fmt.Sprintf("https://github.com/%s/releases/download/latest/%s", githubRepo, binName)

	client := &http.Client{Timeout: 2 * time.Minute}
	req, _ := http.NewRequest(http.MethodGet, downloadURL, nil)
	req.Header.Set("User-Agent", "Luma-Updater")
	resp, err := client.Do(req)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "download failed: "+err.Error())
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		writeErr(w, http.StatusBadGateway, fmt.Sprintf("release binary not found (HTTP %d) — push to GitHub so Actions builds the latest release", resp.StatusCode))
		return
	}

	tmpPath := exePath + ".new"
	out, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "cannot write temp binary: "+err.Error())
		return
	}
	n, err := io.Copy(out, resp.Body)
	out.Close()
	if err != nil || n < 1024*1024 {
		_ = os.Remove(tmpPath)
		writeErr(w, http.StatusBadGateway, "downloaded binary appears incomplete")
		return
	}

	// Safe atomic swap (Windows requires moving the running exe to .old first)
	if runtime.GOOS == "windows" {
		oldPath := exePath + ".old"
		_ = os.Remove(oldPath)
		if err := os.Rename(exePath, oldPath); err != nil {
			_ = os.Remove(tmpPath)
			writeErr(w, http.StatusInternalServerError, "cannot rotate current binary: "+err.Error())
			return
		}
		if err := os.Rename(tmpPath, exePath); err != nil {
			_ = os.Rename(oldPath, exePath)
			writeErr(w, http.StatusInternalServerError, "cannot install new binary: "+err.Error())
			return
		}
	} else {
		if err := os.Rename(tmpPath, exePath); err != nil {
			_ = os.Remove(tmpPath)
			writeErr(w, http.StatusInternalServerError, "cannot replace binary: "+err.Error())
			return
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":              true,
		"bytes":           n,
		"restartRequired": true,
		"message":         "Binary updated safely (your database & photo library were untouched). Restart Luma to run the new version.",
	})
}
