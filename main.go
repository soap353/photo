package main

import (
	"context"
	"crypto/tls"
	"flag"
	"fmt"
	"log"
	"net"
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
	"github.com/soap353/photo/internal/tlsutil"
	"github.com/soap353/photo/internal/web"
)

var buildCommit = "dev"

func main() {
	host := flag.String("host", "0.0.0.0", "Bind host (0.0.0.0 exposes Luma on your local network)")
	portFlag := flag.Int("port", 8080, "Server port")
	dataDir := flag.String("data", "./luma-data", "Data directory for SQLite, library (MM/DD/YYYY), and thumbnails")
	noAuth := flag.Bool("no-auth", false, "Trusted LAN mode: disable master login (password-locked albums still require unlock)")
	workers := flag.Int("workers", 0, "Thumbnail worker count (0 = auto: 2-4 workers based on CPU)")
	httpOnly := flag.Bool("http", false, "Disable HTTPS and serve plain HTTP instead")
	tlsCert := flag.String("tls-cert", "", "Path to custom TLS certificate PEM (optional)")
	tlsKey := flag.String("tls-key", "", "Path to custom TLS private key PEM (optional)")
	flag.Parse()

	portExplicit := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "port" {
			portExplicit = true
		}
	})

	conn, err := db.Open(*dataDir)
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
	thumbs := media.NewThumbPool(conn, *dataDir, *workers)
	ingestor := media.NewIngestor(conn, *dataDir, thumbs)
	ingestor.PurgeExpiredTrash()
	// Resume any thumbnails/sprites interrupted by a previous restart
	thumbs.RegenerateMissing()
	scanner := media.NewExternalScanner(conn, ingestor)
	scanner.StartPeriodic(15 * time.Minute)

	srv := api.NewServer(conn, authMgr, ingestor, thumbs, scanner, activePort, web.FS(), buildCommit)

	useTLS := !*httpOnly
	var certPath, keyPath, caCertPath string
	if useTLS {
		if *tlsCert != "" && *tlsKey != "" {
			certPath, keyPath = *tlsCert, *tlsKey
		} else {
			caCertPath, certPath, keyPath, err = tlsutil.EnsureCerts(filepath.Join(*dataDir, "certs"), api.LANIPs())
			if err != nil {
				log.Printf("TLS cert generation failed (%v), falling back to HTTP", err)
				useTLS = false
			}
		}
	}
	srv.SetTLSInfo(useTLS, caCertPath)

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

	scheme := "http"
	if useTLS {
		scheme = "https"
	}
	log.Printf("Luma personal local-cloud running (commit: %s, data: %s, https: %v, ffmpeg: %v)", buildCommit, *dataDir, useTLS, thumbs.HasFFmpeg())
	log.Printf("  Local:   %s://localhost:%d", scheme, activePort)
	for _, u := range api.LANURLs(activePort, useTLS) {
		log.Printf("  Network: %s", u)
	}
	if useTLS && caCertPath != "" {
		log.Printf("  Trust CA once for green padlock: %s://localhost:%d/ca.crt", scheme, activePort)
	}

	if useTLS {
		cert, loadErr := tls.LoadX509KeyPair(certPath, keyPath)
		if loadErr != nil {
			log.Fatalf("load TLS cert failed: %v", loadErr)
		}
		rawLn, listenErr := net.Listen("tcp", addr)
		if listenErr != nil {
			log.Fatalf("listen error: %v", listenErr)
		}
		tlsCfg := &tls.Config{
			Certificates: []tls.Certificate{cert},
			NextProtos:   []string{"h2", "http/1.1"},
		}
		err = httpServer.Serve(tlsutil.NewAutoRedirectTLSListener(rawLn, tlsCfg))
	} else {
		err = httpServer.ListenAndServe()
	}
	if err != nil && err != http.ErrServerClosed {
		log.Fatalf("server error: %v", err)
	}

	// Cleanly release SQLite & background workers before exiting or respawning
	scanner.Stop()
	thumbs.Close()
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
