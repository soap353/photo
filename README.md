# Luma — Personal Local-Cloud for Photos, Videos & Files

**Luma** is a lightweight, self-hosted personal local-cloud inspired by [Immich](https://immich.app), built as a **single cross-platform binary** (Windows & Linux) with embedded SQLite and an adaptive frosted-glass Desktop & Mobile PWA interface.

Designed to run smoothly on **4GB+ RAM** machines (~30–60MB idle RAM) with zero Docker, PostgreSQL, or heavy ML containers required.

## Highlights

- **Single Binary, Zero Setup**: Go + pure-Go embedded SQLite (`modernc.org/sqlite`, WAL mode) + embedded React PWA (`//go:embed`). Runs natively on Windows (`amd64`) and Linux (`amd64`/`arm64`).
- **Media-First + Any File**:
  - Chronological photo & video timeline grouped by `MM/DD/YYYY`
  - EXIF metadata extraction (camera, lens/focal length, aperture, shutter, ISO, GPS)
  - Smooth HTTP Range video streaming + optional FFmpeg poster thumbnails & duration probing
  - SHA-256 deduplication on upload
  - Dedicated **Files** tab for PDFs, archives, audio, documents, and any other file type
- **Managed `MM/DD/YYYY` Storage + External Folders**:
  - Uploads are neatly stored in `<data>/library/MM/DD/YYYY/<filename>`
  - Register existing folders on your PC or drive as read-only **Watched External Folders** without copying files
- **Albums, Password-Locked Vaults & Share Links**:
  - Lock private albums with a bcrypt-hashed password (and optionally hide their items from the main Photos timeline while locked)
  - Create shareable public links for albums or individual files
- **Local Network & Mobile PWA**:
  - Binds to `0.0.0.0:8080` so phones and laptops on your Wi-Fi can connect immediately
  - Built-in **QR Code** in Settings to open on your phone in one scan and "Add to Home Screen"
- **Adaptive Frosted Glass UI**:
  - Spacious, non-dense layout that defaults to **Dark Obsidian Glass** with a 1-tap toggle to **Light Airy Glass**

## Quick Start

### Run from Source
```bash
# 1. Build the embedded web UI
cd web && npm install && npm run build && cd ..

# 2. Build & run Luma
go build -o luma .
./luma
```

On Windows PowerShell:
```powershell
cd web; npm install; npm run build; cd ..
go build -o luma.exe .
.\luma.exe
```

### CLI Flags
| Flag | Default | Description |
| :--- | :--- | :--- |
| `--host` | `0.0.0.0` | Bind address (`0.0.0.0` allows LAN access from phones/tablets) |
| `--port` | `8080` | HTTP server port |
| `--data` | `./luma-data` | Directory for SQLite DB, `library/MM/DD/YYYY/`, and thumbnails |
| `--no-auth` | `false` | Trusted LAN mode (skips master login; password-locked albums still require unlock) |
| `--workers` | `2` | Max concurrent thumbnail workers (keeps RAM low on 4GB systems) |

## Cross-Compiling (Windows & Linux)

Because Luma uses pure-Go SQLite (zero CGO), you can cross-compile from any OS:

```bash
# Linux amd64
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -ldflags="-s -w" -o dist/luma-linux-amd64 .

# Linux arm64 (Raspberry Pi / ARM mini-PCs)
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -ldflags="-s -w" -o dist/luma-linux-arm64 .

# Windows amd64
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -ldflags="-s -w" -o dist/luma-windows-amd64.exe .
```
