package media

import (
	"database/sql"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type ExternalScanner struct {
	db       *sql.DB
	ingestor *Ingestor
	mu       sync.Mutex
	stop     chan struct{}
}

func NewExternalScanner(db *sql.DB, ingestor *Ingestor) *ExternalScanner {
	return &ExternalScanner{
		db:       db,
		ingestor: ingestor,
		stop:     make(chan struct{}),
	}
}

// StartPeriodic scans registered external folders every 15 minutes in the background.
// shortcut: periodic walk avoids recursive fsnotify handle limits on Windows/Linux for huge trees; upgrade to fsnotify watcher if sub-second external detection is needed.
func (s *ExternalScanner) StartPeriodic(interval time.Duration) {
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				s.ScanAll()
			case <-s.stop:
				return
			}
		}
	}()
}

func (s *ExternalScanner) Stop() {
	close(s.stop)
}

func (s *ExternalScanner) ScanAll() {
	rows, err := s.db.Query(`SELECT id, path FROM external_folders`)
	if err != nil {
		return
	}
	type folder struct{ id, path string }
	var folders []folder
	for rows.Next() {
		var f folder
		if err := rows.Scan(&f.id, &f.path); err == nil {
			folders = append(folders, f)
		}
	}
	rows.Close()

	for _, f := range folders {
		if _, err := s.ScanFolder(f.id, f.path); err != nil {
			log.Printf("external scan error (%s): %v", f.path, err)
		}
	}
}

func (s *ExternalScanner) ScanFolder(folderID, root string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if _, err := os.Stat(root); err != nil {
		return 0, err
	}

	seen := map[string]bool{}
	added := 0

	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		name := d.Name()
		if strings.HasPrefix(name, ".") {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		info, err := d.Info()
		if err != nil || info.Size() == 0 {
			return nil
		}
		seen[path] = true

		// Skip already-indexed path for fast rescans
		var exists int
		if err := s.db.QueryRow(`SELECT 1 FROM assets WHERE storage_path = ? AND external_folder_id = ?`, path, folderID).Scan(&exists); err == nil {
			return nil
		}

		isNew, err := s.ingestor.IndexExternalFile(path, folderID, info)
		if err == nil && isNew {
			added++
		}
		return nil
	})
	if err != nil {
		return added, err
	}

	// Prune deleted external files
	rows, err := s.db.Query(`SELECT id, storage_path FROM assets WHERE external_folder_id = ?`, folderID)
	if err == nil {
		var toDelete []string
		for rows.Next() {
			var id, p string
			if err := rows.Scan(&id, &p); err == nil && !seen[p] {
				toDelete = append(toDelete, id)
			}
		}
		rows.Close()
		for _, id := range toDelete {
			_, _ = s.db.Exec(`DELETE FROM assets WHERE id = ?`, id)
		}
	}

	_, _ = s.db.Exec(`UPDATE external_folders SET last_scanned_at = ? WHERE id = ?`, time.Now().UTC(), folderID)
	return added, nil
}
