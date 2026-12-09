package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/soap353/photo/internal/api"
	"github.com/soap353/photo/internal/auth"
	"github.com/soap353/photo/internal/db"
	"github.com/soap353/photo/internal/media"
	"github.com/soap353/photo/internal/web"
)

var buildCommit = "dev"

func main() {
	host := flag.String("host", "0.0.0.0", "Bind host (0.0.0.0 exposes Luma on your local network)")
	portFlag := flag.Int("port", 8080, "Server port")
	dataDir := flag.String("data", "./luma-data", "Data directory for SQLite, library (MM/DD/YYYY), and thumbnails")
	noAuth := flag.Bool("no-auth", false, "Trusted LAN mode: disable master login (password-locked albums still require unlock)")
	workers := flag.Int("workers", 0, "Thumbnail worker count (0 = auto: 2-4 workers based on CPU)")
	flag.Parse()

	portExplicit := false
	dataExplicit := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "port" {
			portExplicit = true
		}
		if f.Name == "data" {
			dataExplicit = true
		}
	})

	// If --data wasn't explicitly passed and ./luma-data doesn't exist in CWD, anchor it next to the binary
	// so restarts, shortcuts, and updates never lose SQLite settings or library state.
	resolvedDataDir := *dataDir
	if !dataExplicit {
		if _, err := os.Stat(resolvedDataDir); os.IsNotExist(err) {
			if exe, err := os.Executable(); err == nil {
				resolvedDataDir = filepath.Join(filepath.Dir(exe), "luma-data")
			}
		}
	}

	conn, err := db.Open(resolvedDataDir)
	if err != nil {
		log.Fatalf("database init failed: %v", err)
	}

	activePort := *portFlag
	if !portExplicit {
		if saved, err := strconv.Atoi(db.GetSetting(conn, "server_port", "")); err == nil && saved >= 1 && saved <= 65535 {
			activePort = saved
		}
	}

	authMgr := auth.New(conn, *noAuth)
	thumbs := media.NewThumbPool(conn, resolvedDataDir, *workers)
	ingestor := media.NewIngestor(conn, resolvedDataDir, thumbs)
	ingestor.PurgeExpiredTrash()
	// Resume any thumbnails/sprites interrupted by a previous restart
	thumbs.RegenerateMissing()
	go ingestor.Backfill360Metadata()
	scanner := media.NewExternalScanner(conn, ingestor)
	scanner.StartPeriodic(15 * time.Minute)

	srv := api.NewServer(conn, authMgr, ingestor, thumbs, scanner, activePort, web.FS(), buildCommit)
	// Retroactively clean up any orphaned plaintext copies in library/ or thumbs/ for vaulted assets
	if n := srv.SweepOrphanedVaultPlaintext(); n > 0 {
		log.Printf("Cleaned up %d orphaned plaintext file(s) from library/thumbs for encrypted vault assets", n)
	}
	// Retroactively encrypt existing managed library files & thumbnails with Post-Quantum ML-KEM-1024 (LUMAV3),
	// then pre-transcode PQ-encrypted HLS ABR segments for existing videos in the background.
	go func() {
		srv.MigrateLibraryToPQ()
		srv.StartHLSPrecacher()
	}()

	addr := fmt.Sprintf("%s:%d", *host, activePort)
	if *host == "0.0.0.0" {
		addr = fmt.Sprintf(":%d", activePort)
	}
	httpServer := &http.Server{
		Addr:              addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
	}

	controlCh := make(chan string, 1)
	srv.SetControlHandler(func(action string) {
		select {
		case controlCh <- action:
		default:
		}
	})

	shouldRestart := false
	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		select {
		case <-sigCh:
			log.Println("Shutting down Luma...")
		case action := <-controlCh:
			if action == "restart" {
				log.Println("Restarting Luma...")
				shouldRestart = true
			} else {
				log.Println("Shutdown requested via Settings...")
			}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(ctx)
	}()

	log.Printf("Luma personal local-cloud running (commit: %s, data: %s, ffmpeg: %v)", buildCommit, resolvedDataDir, thumbs.HasFFmpeg())
	log.Printf("  Local:   http://localhost:%d", activePort)
	for _, u := range api.LANURLs(activePort) {
		log.Printf("  Network: %s", u)
	}

	if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("server error: %v", err)
	}

	// Cleanly flush SQLite WAL & release background workers before exiting or respawning
	scanner.Stop()
	thumbs.Close()
	_, _ = conn.Exec(`PRAGMA wal_checkpoint(TRUNCATE);`)
	conn.Close()

	if shouldRestart {
		exe, err := os.Executable()
		if err != nil {
			log.Fatalf("restart failed (locate exe): %v", err)
		}
		// Strip any prior --port/-port CLI flag so a newly saved Settings port takes effect
		var nextArgs []string
		raw := os.Args[1:]
		for i := 0; i < len(raw); i++ {
			a := raw[i]
			if a == "--port" || a == "-port" {
				i++ // skip value
				continue
			}
			if strings.HasPrefix(a, "--port=") || strings.HasPrefix(a, "-port=") {
				continue
			}
			nextArgs = append(nextArgs, a)
		}
		cmd := exec.Command(exe, nextArgs...)
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		if err := cmd.Start(); err != nil {
			log.Fatalf("restart failed: %v", err)
		}
		log.Printf("Spawned restarted Luma (pid %d)", cmd.Process.Pid)
	}
}
