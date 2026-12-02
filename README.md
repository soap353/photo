<p align="left">
  <img src="web/public/icon.svg" alt="Luma Logo" width="64" height="64" />
</p>

# Luma — Personal Local-Cloud

Luma is a lightweight, self-hosted personal local-cloud for photos, videos, and general files inspired by Immich, packaged as a single cross-platform binary with embedded SQLite and an adaptive frosted-glass desktop and mobile web interface. Engineered to run effortlessly on low-RAM hardware (~53 MB idle RAM on 4GB+ machines including Windows PCs, Linux servers, and Raspberry Pi 5), Luma keeps your originals untouched with full EXIF/FFprobe metadata, offers a smoothly zoomable dense square gallery backed by 2-tier thumbnails, password-locked albums, 30-day Trash recovery, batch ZIP downloads, Live Photos, video hover scrubbing, custom storage folders, optional RAID-1 drive mirroring, and instant local-network access from phones via QR code.

---

## Easy Download & Run

Grab the latest prebuilt single binary for your system from [GitHub Releases (`latest`)](https://github.com/soap353/photo/releases/tag/latest) — no Docker, database, or runtime setup required.

### Windows (x64)
Run in PowerShell:
```powershell
Invoke-WebRequest -Uri "https://github.com/soap353/photo/releases/download/latest/luma-windows-amd64.exe" -OutFile "luma.exe"
.\luma.exe
```

### Linux (x86_64)
```bash
curl -fL https://github.com/soap353/photo/releases/download/latest/luma-linux-amd64 -o luma
chmod +x luma
./luma
```

### Raspberry Pi 5 / ARM64 Linux (`linux/arm64`)
```bash
curl -fL https://github.com/soap353/photo/releases/download/latest/luma-linux-arm64 -o luma
chmod +x luma
./luma
```

Once started, open `http://localhost:8080` on the host machine—or open **Settings → Connect on Local Network** and scan the QR code from your phone on the same Wi-Fi.

---

## Minimum System Requirements

| Requirement | Minimum | Recommended |
| :--- | :--- | :--- |
| **OS / Platform** | Windows 10/11 (`amd64`), Linux (`amd64` / `arm64`, e.g. Raspberry Pi 5) | Same |
| **RAM** | **512 MB** free (**4 GB** total system RAM tested — idles at ~53 MB) | 4 GB+ |
| **CPU** | Any 64-bit dual-core CPU (x86_64 or ARM64) | Quad-core (e.g. Raspberry Pi 5 Cortex-A76) |
| **Disk Space** | ~25 MB for binary + space for your media & thumbnails (~30 MB per 1,000 photos) | SSD/NVMe or external USB drive (+ optional 2nd drive for RAID-1 mirror) |
| **Optional Dependency** | None (pure-Go binary + embedded SQLite) | `ffmpeg` & `ffprobe` on `PATH` for video thumbnails, hover scrub sprites & stream metadata |

---

## Updating Safely from GitHub

Luma stores all database state (`luma.db`), thumbnails, and media separately from the executable, so updating **never touches or risks your existing library**:

- **In-App Updater**: Open **Settings → General → Updates (GitHub)**, click **Check for Updates**, then **Install Update Now**, and restart Luma.
- **Linux / Raspberry Pi 5 CLI**:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/soap353/photo/main/scripts/update.sh | bash
  ```
- **Windows PowerShell**:
  ```powershell
  irm https://raw.githubusercontent.com/soap353/photo/main/scripts/update.ps1 | iex
  ```

---

## CLI Flags

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--host` | `0.0.0.0` | Bind address (`0.0.0.0` exposes Luma on your local Wi-Fi/LAN) |
| `--port` | `8080` | HTTP server port |
| `--data` | `./luma-data` | Directory for `luma.db`, default library, and thumbnails |
| `--no-auth` | `false` | Trusted LAN mode (skips master login; password-locked albums still require unlock) |
| `--workers` | `2` | Max concurrent thumbnail workers (keeps RAM low on 4GB systems) |

---

## Build from Source

Requires Go 1.24+ and Node.js 20+:

```bash
git clone https://github.com/soap353/photo.git
cd photo
cd web && npm ci && npm run build && cd ..
go build -ldflags="-s -w" -o luma .
```
