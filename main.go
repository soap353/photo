package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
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
	port := flag.Int("port", 8080, "HTTP port")
	dataDir := flag.String("data", "./luma-data", "Data directory for SQLite, library (MM/DD/YYYY), and thumbnails")
	noAuth := flag.Bool("no-auth", false, "Trusted LAN mode: disable master login (password-locked albums still require unlock)")
	workers := flag.Int("workers", 2, "Thumbnail worker count (keep low on 4GB RAM systems)")
	flag.Parse()

	conn, err := db.Open(*dataDir)
	if err != nil {
		log.Fatalf("database init failed: %v", err)
	}
	defer conn.Close()

	authMgr := auth.New(conn, *noAuth)
	thumbs := media.NewThumbPool(conn, *dataDir, *workers)
	defer thumbs.Close()

	ingestor := media.NewIngestor(conn, *dataDir, thumbs)
	ingestor.PurgeExpiredTrash()
	scanner := media.NewExternalScanner(conn, ingestor)
	scanner.StartPeriodic(15 * time.Minute)
	defer scanner.Stop()

	srv := api.NewServer(conn, authMgr, ingestor, thumbs, scanner, *port, web.FS(), buildCommit)
	addr := fmt.Sprintf("%s:%d", *host, *port)
	if *host == "0.0.0.0" {
		addr = fmt.Sprintf(":%d", *port)
	}
	httpServer := &http.Server{
		Addr:              addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
	}

	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		<-sigCh
		log.Println("Shutting down Luma...")
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(ctx)
	}()

	log.Printf("Luma personal local-cloud running (data: %s, ffmpeg: %v)", *dataDir, thumbs.HasFFmpeg())
	log.Printf("  Local:   http://localhost:%d", *port)
	for _, u := range api.LANURLs(*port) {
		log.Printf("  Network: %s", u)
	}

	if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("server error: %v", err)
	}
}
