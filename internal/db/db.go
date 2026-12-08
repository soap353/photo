package db

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite"
)

// Open initializes the embedded SQLite database in WAL mode and runs idempotent migrations.
func Open(dataDir string) (*sql.DB, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, fmt.Errorf("create data dir: %w", err)
	}
	dbPath := filepath.Join(dataDir, "luma.db")
	// shortcut: single SQLite writer connection keeps memory low and avoids SQLITE_BUSY under burst uploads; upgrade to separate read pool if >20 concurrent LAN clients.
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)&_pragma=synchronous(NORMAL)", filepath.ToSlash(dbPath))
	conn, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	conn.SetMaxOpenConns(1)
	if err := conn.Ping(); err != nil {
		conn.Close()
		return nil, fmt.Errorf("ping sqlite: %w", err)
	}
	if err := migrate(conn); err != nil {
		conn.Close()
		return nil, fmt.Errorf("migrate sqlite: %w", err)
	}
	return conn, nil
}

const schema = `
CREATE TABLE IF NOT EXISTS settings (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
	token           TEXT PRIMARY KEY,
	expires_at      DATETIME NOT NULL,
	unlocked_albums TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS external_folders (
	id              TEXT PRIMARY KEY,
	path            TEXT UNIQUE NOT NULL,
	label           TEXT NOT NULL,
	last_scanned_at DATETIME
);

CREATE TABLE IF NOT EXISTS assets (
	id                 TEXT PRIMARY KEY,
	sha256             TEXT UNIQUE NOT NULL,
	kind               TEXT NOT NULL, -- 'image' | 'video' | 'file'
	orig_name          TEXT NOT NULL,
	mime               TEXT NOT NULL,
	size_bytes         INTEGER NOT NULL,
	storage_path       TEXT NOT NULL,
	external_folder_id TEXT REFERENCES external_folders(id) ON DELETE CASCADE,
	thumb_path         TEXT NOT NULL DEFAULT '',
	width              INTEGER NOT NULL DEFAULT 0,
	height             INTEGER NOT NULL DEFAULT 0,
	duration_sec       REAL NOT NULL DEFAULT 0,
	taken_at           DATETIME NOT NULL,
	camera_model       TEXT NOT NULL DEFAULT '',
	exif_json          TEXT NOT NULL DEFAULT '{}',
	is_favorite        INTEGER NOT NULL DEFAULT 0,
	live_video_id      TEXT NOT NULL DEFAULT '',
	sprite_path        TEXT NOT NULL DEFAULT '',
	dhash              TEXT NOT NULL DEFAULT '',
	deleted_at         DATETIME,
	created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_assets_taken_at ON assets(taken_at DESC);
CREATE INDEX IF NOT EXISTS idx_assets_kind ON assets(kind);
CREATE INDEX IF NOT EXISTS idx_assets_fav ON assets(is_favorite);
CREATE INDEX IF NOT EXISTS idx_assets_ext ON assets(external_folder_id);

CREATE TABLE IF NOT EXISTS albums (
	id                 TEXT PRIMARY KEY,
	name               TEXT NOT NULL,
	description        TEXT NOT NULL DEFAULT '',
	cover_asset_id     TEXT NOT NULL DEFAULT '',
	password_hash      TEXT NOT NULL DEFAULT '',
	hide_from_timeline INTEGER NOT NULL DEFAULT 0,
	created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS album_assets (
	album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
	asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
	added_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
	PRIMARY KEY (album_id, asset_id)
);

CREATE TABLE IF NOT EXISTS tags (
	id   TEXT PRIMARY KEY,
	name TEXT UNIQUE NOT NULL
);

CREATE TABLE IF NOT EXISTS asset_tags (
	asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
	tag_id   TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
	PRIMARY KEY (asset_id, tag_id)
);

CREATE TABLE IF NOT EXISTS shares (
	token         TEXT PRIMARY KEY,
	target_type   TEXT NOT NULL, -- 'album' | 'asset'
	target_id     TEXT NOT NULL,
	password_hash TEXT NOT NULL DEFAULT '',
	expires_at    DATETIME,
	created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`

func migrate(conn *sql.DB) error {
	if _, err := conn.Exec(schema); err != nil {
		return err
	}
	// Idempotent column migrations for existing databases
	alters := []string{
		`ALTER TABLE assets ADD COLUMN live_video_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE assets ADD COLUMN sprite_path TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE assets ADD COLUMN dhash TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE assets ADD COLUMN deleted_at DATETIME`,
		`ALTER TABLE assets ADD COLUMN batch_ts INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE assets ADD COLUMN batch_seq INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE assets ADD COLUMN custom_order REAL NOT NULL DEFAULT 0`,
		`ALTER TABLE album_assets ADD COLUMN custom_order REAL NOT NULL DEFAULT 0`,
		`ALTER TABLE albums ADD COLUMN vault_salt TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE albums ADD COLUMN pq_key_enc TEXT NOT NULL DEFAULT ''`,
		`CREATE INDEX IF NOT EXISTS idx_assets_deleted ON assets(deleted_at)`,
		`CREATE INDEX IF NOT EXISTS idx_assets_batch ON assets(batch_ts DESC, batch_seq ASC)`,
		`CREATE INDEX IF NOT EXISTS idx_assets_custom ON assets(custom_order DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_album_assets_custom ON album_assets(album_id, custom_order DESC)`,
		`UPDATE assets SET batch_ts = CAST(strftime('%s', created_at) AS INTEGER) * 1000, batch_seq = rowid WHERE batch_ts = 0`,
		`UPDATE assets SET custom_order = ((batch_ts - 1700000000000) * 100.0) - batch_seq WHERE custom_order = 0 OR ABS(custom_order) > 1e14`,
		`UPDATE album_assets SET custom_order = COALESCE((SELECT custom_order FROM assets WHERE assets.id = album_assets.asset_id), 0) WHERE custom_order = 0 OR ABS(custom_order) > 1e14`,
	}
	for _, stmt := range alters {
		_, _ = conn.Exec(stmt)
	}
	return nil
}

func GetSetting(conn *sql.DB, key, def string) string {
	var val string
	if err := conn.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&val); err != nil || val == "" {
		return def
	}
	return val
}

func SetSetting(conn *sql.DB, key, val string) error {
	_, err := conn.Exec(`INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)`, key, val)
	return err
}
