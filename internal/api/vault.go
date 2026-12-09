package api

import (
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/soap353/photo/internal/media"
)

func (s *Server) setVaultKey(albumID string, vk *media.VaultKey) {
	s.vaultMu.Lock()
	if s.vaultKeys == nil {
		s.vaultKeys = make(map[string]*media.VaultKey)
	}
	if old, ok := s.vaultKeys[albumID]; ok {
		old.Zeroize()
	}
	s.vaultKeys[albumID] = vk
	s.vaultMu.Unlock()
}

func (s *Server) clearVaultKey(albumID string) {
	s.vaultMu.Lock()
	if old, ok := s.vaultKeys[albumID]; ok {
		old.Zeroize()
		delete(s.vaultKeys, albumID)
	}
	s.vaultMu.Unlock()
}

func (s *Server) getVaultKey(albumID string) *media.VaultKey {
	s.vaultMu.RLock()
	k := s.vaultKeys[albumID]
	s.vaultMu.RUnlock()
	return k
}

func (s *Server) assetInLockedAlbum(assetID string) bool {
	var cnt int
	if err := s.db.QueryRow(`
		SELECT COUNT(*) FROM albums al
		JOIN album_assets aa ON aa.album_id = al.id
		WHERE aa.asset_id = ? AND al.password_hash != ''`, assetID).Scan(&cnt); err == nil && cnt > 0 {
		return true
	}
	return false
}

func (s *Server) findAssetVaultKey(assetID string) *media.VaultKey {
	rows, err := s.db.Query(`
		SELECT al.id FROM albums al
		JOIN album_assets aa ON aa.album_id = al.id
		WHERE aa.asset_id = ? AND al.password_hash != ''`, assetID)
	if err != nil {
		return nil
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	for _, id := range ids {
		if k := s.getVaultKey(id); k.Valid() {
			return k
		}
	}
	return nil
}

// resolveAssetKey returns the decryption key for an encrypted (.lumaenc) asset and whether it belongs to a locked album.
// Locked-album assets strictly require their unlocked album key; main-library assets use the host master PQ key.
func (s *Server) resolveAssetKey(assetID string) (*media.VaultKey, bool) {
	if s.assetInLockedAlbum(assetID) {
		return s.findAssetVaultKey(assetID), true
	}
	return s.masterPQ, false
}

func (s *Server) isAlbumLocked(albumID string) bool {
	var pwHash string
	if err := s.db.QueryRow(`SELECT password_hash FROM albums WHERE id = ?`, albumID).Scan(&pwHash); err != nil {
		return false
	}
	return pwHash != ""
}

// onThumbAssetDone is called whenever ThumbPool finishes a thumbnail; it immediately encrypts the asset &
// thumbnails with either the locked album's PQ key or the main library's master PQ key.
func (s *Server) onThumbAssetDone(assetID string) {
	rows, err := s.db.Query(`
		SELECT al.id FROM albums al
		JOIN album_assets aa ON aa.album_id = al.id
		WHERE aa.asset_id = ? AND al.password_hash != ''`, assetID)
	if err == nil {
		var albumIDs []string
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				albumIDs = append(albumIDs, id)
			}
		}
		rows.Close()
		if len(albumIDs) > 0 {
			for _, aid := range albumIDs {
				if s.getVaultKey(aid).Valid() {
					s.lockAssetInAlbum(aid, assetID)
					s.EnqueueHLSPrecache(assetID)
					return
				}
			}
			return
		}
	}
	s.encryptAssetWithMasterPQ(assetID)
	s.EnqueueHLSPrecache(assetID)
}

// removeFileWithRetry deletes a plaintext file, retrying briefly on Windows in case a worker/AV handle just closed.
func removeFileWithRetry(path string) {
	if path == "" {
		return
	}
	for i := 0; i < 8; i++ {
		err := os.Remove(path)
		if err == nil || os.IsNotExist(err) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func (s *Server) removePlaintextIfUnreferenced(path string, isThumb bool) {
	if path == "" || media.IsVaultFile(path) {
		return
	}
	var cnt int
	col := "storage_path"
	if isThumb {
		col = "thumb_path"
	}
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM assets WHERE `+col+` = ? AND deleted_at IS NULL`, path).Scan(&cnt); err == nil && cnt > 0 {
		return
	}
	removeFileWithRetry(path)
}

// encryptAssetWithMasterPQ encrypts a managed unlocked-library asset and its thumbnails in-place using LUMAV3 (ML-KEM-1024 + AES-256-GCM-AAD).
func (s *Server) encryptAssetWithMasterPQ(assetID string) {
	if !s.masterPQ.HasPQ() || s.assetInLockedAlbum(assetID) {
		return
	}
	var storagePath, thumbPath, extID string
	err := s.db.QueryRow(`SELECT storage_path, thumb_path, COALESCE(external_folder_id, '') FROM assets WHERE id = ? AND deleted_at IS NULL`, assetID).
		Scan(&storagePath, &thumbPath, &extID)
	if err != nil || extID != "" {
		return // never modify read-only external folders
	}

	if storagePath != "" && !media.IsVaultFile(storagePath) {
		pqPath := storagePath + ".lumaenc"
		if media.EncryptFileToVaultPQ(storagePath, pqPath, s.masterPQ) == nil {
			_, _ = s.db.Exec(`UPDATE assets SET storage_path = ? WHERE id = ?`, pqPath, assetID)
			s.removePlaintextIfUnreferenced(storagePath, false)
		}
	}

	if thumbPath != "" && !media.IsVaultFile(thumbPath) {
		mdPQ := strings.TrimSuffix(thumbPath, ".jpg") + "_md.lumaenc"
		smPlain := strings.TrimSuffix(thumbPath, ".jpg") + "_sm.jpg"
		smPQ := strings.TrimSuffix(thumbPath, ".jpg") + "_sm.lumaenc"
		if _, err := os.Stat(smPlain); err == nil {
			if media.EncryptFileToVaultPQ(smPlain, smPQ, s.masterPQ) == nil {
				s.removePlaintextIfUnreferenced(smPlain, true)
			}
		}
		if media.EncryptFileToVaultPQ(thumbPath, mdPQ, s.masterPQ) == nil {
			_, _ = s.db.Exec(`UPDATE assets SET thumb_path = ? WHERE id = ?`, mdPQ, assetID)
			s.removePlaintextIfUnreferenced(thumbPath, true)
		}
	}
}

// MigrateLibraryToPQ retroactively encrypts all existing managed plaintext files & thumbnails in the main library
// using Post-Quantum ML-KEM-1024 + AES-256-GCM-AAD (LUMAV3) in the background without blocking startup.
func (s *Server) MigrateLibraryToPQ() {
	if !s.masterPQ.HasPQ() {
		return
	}
	rows, err := s.db.Query(`
		SELECT a.id FROM assets a
		WHERE a.deleted_at IS NULL
		  AND (a.external_folder_id IS NULL OR a.external_folder_id = '')
		  AND (a.storage_path NOT LIKE '%.lumaenc' OR (a.thumb_path != '' AND a.thumb_path NOT LIKE '%.lumaenc'))
		  AND NOT EXISTS (
		      SELECT 1 FROM album_assets aa JOIN albums al ON al.id = aa.album_id
		      WHERE aa.asset_id = a.id AND al.password_hash != ''
		  )`)
	if err != nil {
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	if len(ids) == 0 {
		return
	}
	count := 0
	for _, id := range ids {
		s.encryptAssetWithMasterPQ(id)
		count++
		time.Sleep(10 * time.Millisecond) // gentle pacing so UI & disk stay smooth
	}
	if count > 0 {
		log.Printf("Post-Quantum (ML-KEM-1024) library migration completed for %d asset(s)", count)
	}
}

// lockAssetInAlbum encrypts a managed asset's file, thumbnails (both md & sm), and companion live video
// into .vault/<albumID>/ using LUMAV3 (ML-KEM-1024 + Argon2id + AES-256-GCM-AAD) and deletes all plaintext copies.
func (s *Server) lockAssetInAlbum(albumID, assetID string) {
	key := s.getVaultKey(albumID)
	if !key.Valid() {
		return
	}
	var storagePath, thumbPath, extID, kind, sha, liveVideoID string
	err := s.db.QueryRow(`SELECT storage_path, thumb_path, COALESCE(external_folder_id, ''), kind, sha256, COALESCE(live_video_id, '') FROM assets WHERE id = ? AND deleted_at IS NULL`, assetID).
		Scan(&storagePath, &thumbPath, &extID, &kind, &sha, &liveVideoID)
	if err != nil || extID != "" {
		return // never modify read-only external folders
	}
	vaultDir := filepath.Join(s.ingestor.PrimaryStorageDir(), ".vault", albumID)

	// Ensure thumbnails exist before encrypting the original file so locked assets never lack encrypted thumbs
	if thumbPath == "" && (kind == "image" || kind == "video") && s.thumbs != nil {
		if !media.IsVaultFile(storagePath) {
			_ = s.thumbs.ProcessSync(media.ThumbJob{
				AssetID:     assetID,
				SHA256:      sha,
				Kind:        kind,
				StoragePath: storagePath,
				Orientation: 1,
			})
			_ = s.db.QueryRow(`SELECT thumb_path FROM assets WHERE id = ?`, assetID).Scan(&thumbPath)
		} else {
			// Already encrypted (either by masterPQ or album key) without a thumbnail: decrypt to temp, generate thumb, then delete temp
			srcKey := key
			if !strings.Contains(filepath.ToSlash(storagePath), "/.vault/"+albumID+"/") && s.masterPQ.Valid() {
				srcKey = s.masterPQ
			}
			tmpPlain := filepath.Join(vaultDir, assetID+".thumbgen.tmp")
			if media.DecryptVaultToFilePQ(storagePath, tmpPlain, srcKey) == nil {
				_ = s.thumbs.ProcessSync(media.ThumbJob{
					AssetID:     assetID,
					SHA256:      sha,
					Kind:        kind,
					StoragePath: tmpPlain,
					Orientation: 1,
				})
				removeFileWithRetry(tmpPlain)
				_ = s.db.QueryRow(`SELECT thumb_path FROM assets WHERE id = ?`, assetID).Scan(&thumbPath)
			}
		}
	}

	vaultPath := filepath.Join(vaultDir, assetID+".lumaenc")
	if !media.IsVaultFile(storagePath) {
		if media.EncryptFileToVaultPQ(storagePath, vaultPath, key) == nil {
			_, _ = s.db.Exec(`UPDATE assets SET storage_path = ? WHERE id = ?`, vaultPath, assetID)
			if mDir := s.ingestor.MirrorDir(); mDir != "" {
				if rel, err := filepath.Rel(s.ingestor.PrimaryStorageDir(), storagePath); err == nil && !strings.HasPrefix(rel, "..") {
					removeFileWithRetry(filepath.Join(mDir, rel))
				}
			}
			s.removePlaintextIfUnreferenced(storagePath, false)
		}
	} else if !strings.Contains(filepath.ToSlash(storagePath), "/.vault/"+albumID+"/") && s.masterPQ.Valid() {
		// Re-encrypt from main-library masterPQ into the locked album's password-derived PQ key
		tmpPlain := filepath.Join(vaultDir, assetID+".reenc.tmp")
		if media.DecryptVaultToFilePQ(storagePath, tmpPlain, s.masterPQ) == nil {
			if media.EncryptFileToVaultPQ(tmpPlain, vaultPath, key) == nil {
				_, _ = s.db.Exec(`UPDATE assets SET storage_path = ? WHERE id = ?`, vaultPath, assetID)
				removeFileWithRetry(storagePath)
			}
			removeFileWithRetry(tmpPlain)
		}
	}

	mdVault := filepath.Join(vaultDir, assetID+"_md.lumaenc")
	smVault := filepath.Join(vaultDir, assetID+"_sm.lumaenc")
	if thumbPath != "" && !media.IsVaultFile(thumbPath) {
		smPlain := strings.TrimSuffix(thumbPath, ".jpg") + "_sm.jpg"
		if _, err := os.Stat(smPlain); err == nil {
			if media.EncryptFileToVaultPQ(smPlain, smVault, key) == nil {
				s.removePlaintextIfUnreferenced(smPlain, true)
			}
		}
		if media.EncryptFileToVaultPQ(thumbPath, mdVault, key) == nil {
			_, _ = s.db.Exec(`UPDATE assets SET thumb_path = ? WHERE id = ?`, mdVault, assetID)
			s.removePlaintextIfUnreferenced(thumbPath, true)
		}
	} else if thumbPath != "" && media.IsVaultFile(thumbPath) && !strings.Contains(filepath.ToSlash(thumbPath), "/.vault/"+albumID+"/") && s.masterPQ.Valid() {
		smSrc := strings.TrimSuffix(thumbPath, "_md.lumaenc") + "_sm.lumaenc"
		if _, err := os.Stat(smSrc); err == nil {
			tmpSm := filepath.Join(vaultDir, assetID+"_sm.reenc.tmp")
			if media.DecryptVaultToFilePQ(smSrc, tmpSm, s.masterPQ) == nil {
				if media.EncryptFileToVaultPQ(tmpSm, smVault, key) == nil {
					removeFileWithRetry(smSrc)
				}
				removeFileWithRetry(tmpSm)
			}
		}
		tmpMd := filepath.Join(vaultDir, assetID+"_md.reenc.tmp")
		if media.DecryptVaultToFilePQ(thumbPath, tmpMd, s.masterPQ) == nil {
			if media.EncryptFileToVaultPQ(tmpMd, mdVault, key) == nil {
				_, _ = s.db.Exec(`UPDATE assets SET thumb_path = ? WHERE id = ?`, mdVault, assetID)
				removeFileWithRetry(thumbPath)
			}
			removeFileWithRetry(tmpMd)
		}
	}

	if liveVideoID != "" && liveVideoID != assetID {
		s.lockAssetInAlbum(albumID, liveVideoID)
	}
}

// migrateAlbumVaultToV3 upgrades legacy LUMAV1/LUMAV2 files & thumbnails in a locked album to LUMAV3 (ML-KEM-1024 + Argon2id + AAD).
func (s *Server) migrateAlbumVaultToV3(albumID string, oldKey, newKey *media.VaultKey) {
	s.reencryptAlbumVault(albumID, oldKey, newKey, false)
}

func (s *Server) reencryptAlbumVault(albumID string, oldKey, newKey *media.VaultKey, force bool) {
	if !oldKey.Valid() || !newKey.HasPQ() {
		return
	}
	rows, err := s.db.Query(`
		SELECT a.storage_path, a.thumb_path, COALESCE(a.live_video_id, '')
		FROM assets a
		JOIN album_assets aa ON aa.asset_id = a.id
		WHERE aa.album_id = ? AND a.deleted_at IS NULL`, albumID)
	if err != nil {
		return
	}
	type item struct{ storage, thumb, liveID string }
	var items []item
	for rows.Next() {
		var it item
		if rows.Scan(&it.storage, &it.thumb, &it.liveID) == nil {
			items = append(items, it)
		}
	}
	rows.Close()

	reenc := func(p string) {
		if media.IsVaultFile(p) && (force || !media.IsVaultFileV3(p)) {
			_ = media.ReencryptVaultFilePQ(p, oldKey, newKey)
		}
	}
	for _, it := range items {
		reenc(it.storage)
		if media.IsVaultFile(it.thumb) {
			reenc(it.thumb)
			smVault := strings.TrimSuffix(it.thumb, "_md.lumaenc") + "_sm.lumaenc"
			if _, err := os.Stat(smVault); err == nil {
				reenc(smVault)
			}
		}
		if it.liveID != "" {
			var liveStorage string
			if s.db.QueryRow(`SELECT storage_path FROM assets WHERE id = ?`, it.liveID).Scan(&liveStorage) == nil {
				reenc(liveStorage)
			}
		}
	}
}

func (s *Server) lockAllAssetsInAlbum(albumID string) {
	if !s.isAlbumLocked(albumID) || !s.getVaultKey(albumID).Valid() {
		return
	}
	rows, err := s.db.Query(`SELECT asset_id FROM album_assets WHERE album_id = ?`, albumID)
	if err != nil {
		return
	}
	var assetIDs []string
	for rows.Next() {
		var aid string
		if rows.Scan(&aid) == nil {
			assetIDs = append(assetIDs, aid)
		}
	}
	rows.Close()
	for _, aid := range assetIDs {
		s.lockAssetInAlbum(albumID, aid)
	}
	s.SweepOrphanedVaultPlaintext()
}

// SweepOrphanedVaultPlaintext retroactively finds and removes any leftover plaintext files in library/,
// mirrorDir, or thumbs/ that correspond to assets already encrypted inside .vault/ or .lumaenc.
func (s *Server) SweepOrphanedVaultPlaintext() int {
	primaryRoot := s.ingestor.PrimaryStorageDir()
	mirrorRoot := s.ingestor.MirrorDir()

	activePaths := map[string]bool{}
	activeThumbs := map[string]bool{}
	if rows, err := s.db.Query(`SELECT storage_path, thumb_path FROM assets WHERE deleted_at IS NULL AND storage_path NOT LIKE '%.lumaenc'`); err == nil {
		for rows.Next() {
			var sp, tp string
			if rows.Scan(&sp, &tp) == nil {
				if sp != "" {
					activePaths[filepath.Clean(sp)] = true
				}
				if tp != "" {
					activeThumbs[filepath.Clean(tp)] = true
				}
			}
		}
		rows.Close()
	}

	type vaultRec struct {
		origName string
		sha      string
		takenAt  time.Time
		created  time.Time
	}
	var vaulted []vaultRec
	if rows, err := s.db.Query(`SELECT orig_name, sha256, taken_at, created_at FROM assets WHERE storage_path LIKE '%.lumaenc'`); err == nil {
		for rows.Next() {
			var vr vaultRec
			if rows.Scan(&vr.origName, &vr.sha, &vr.takenAt, &vr.created) == nil {
				vaulted = append(vaulted, vr)
			}
		}
		rows.Close()
	}
	if len(vaulted) == 0 {
		return 0
	}

	vaultedNames := map[string]bool{}
	removed := 0
	for _, vr := range vaulted {
		vaultedNames[strings.ToLower(vr.origName)] = true
		for _, dt := range []time.Time{vr.takenAt, vr.created} {
			if dt.IsZero() {
				continue
			}
			rels := []string{
				filepath.Join(dt.Format("01"), dt.Format("02"), dt.Format("2006"), vr.origName),
				filepath.Join(dt.Format("2006"), dt.Format("01"), vr.origName),
			}
			for _, rel := range rels {
				for _, root := range []string{primaryRoot, mirrorRoot} {
					if root == "" {
						continue
					}
					cand := filepath.Clean(filepath.Join(root, rel))
					if activePaths[cand] {
						continue
					}
					if _, err := os.Stat(cand); err == nil {
						removeFileWithRetry(cand)
						removed++
					}
				}
			}
		}
		if s.thumbs != nil && vr.sha != "" {
			cleanSha := strings.Split(vr.sha, ":")[0]
			mdPlain := filepath.Clean(filepath.Join(s.thumbs.ThumbDir(), cleanSha+".jpg"))
			smPlain := filepath.Clean(filepath.Join(s.thumbs.ThumbDir(), cleanSha+"_sm.jpg"))
			if !activeThumbs[mdPlain] {
				if _, err := os.Stat(mdPlain); err == nil {
					removeFileWithRetry(mdPlain)
					removed++
				}
			}
			if !activeThumbs[smPlain] {
				if _, err := os.Stat(smPlain); err == nil {
					removeFileWithRetry(smPlain)
					removed++
				}
			}
		}
	}

	_ = filepath.WalkDir(primaryRoot, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".vault" || name == ".tmp" || name == ".tracks" {
				return filepath.SkipDir
			}
			return nil
		}
		clean := filepath.Clean(path)
		if activePaths[clean] || media.IsVaultFile(clean) {
			return nil
		}
		if vaultedNames[strings.ToLower(d.Name())] {
			removeFileWithRetry(clean)
			removed++
		}
		return nil
	})
	return removed
}

// unlockAssetIfNoLockedAlbums moves an asset out of .vault/ back into the main library (re-encrypted under masterPQ).
func (s *Server) unlockAssetIfNoLockedAlbums(assetID string, key *media.VaultKey) {
	if !key.Valid() {
		return
	}
	if s.assetInLockedAlbum(assetID) {
		return
	}
	var storagePath, thumbPath, origName, sha, liveVideoID string
	var takenAt time.Time
	err := s.db.QueryRow(`SELECT storage_path, thumb_path, orig_name, sha256, taken_at, COALESCE(live_video_id, '') FROM assets WHERE id = ?`, assetID).
		Scan(&storagePath, &thumbPath, &origName, &sha, &takenAt, &liveVideoID)
	if err != nil {
		return
	}

	if media.IsVaultFile(storagePath) {
		relDir := filepath.Join(takenAt.Format("01"), takenAt.Format("02"), takenAt.Format("2006"))
		destPath := filepath.Join(s.ingestor.PrimaryStorageDir(), relDir, origName)
		if _, err := os.Stat(destPath); err == nil {
			ext := filepath.Ext(origName)
			base := strings.TrimSuffix(origName, ext)
			destPath = filepath.Join(s.ingestor.PrimaryStorageDir(), relDir, base+"_"+assetID+ext)
		}
		if media.DecryptVaultToFilePQ(storagePath, destPath, key) == nil {
			if s.masterPQ.HasPQ() {
				pqDest := destPath + ".lumaenc"
				if media.EncryptFileToVaultPQ(destPath, pqDest, s.masterPQ) == nil {
					_, _ = s.db.Exec(`UPDATE assets SET storage_path = ? WHERE id = ?`, pqDest, assetID)
					removeFileWithRetry(destPath)
					removeFileWithRetry(storagePath)
				} else {
					_, _ = s.db.Exec(`UPDATE assets SET storage_path = ? WHERE id = ?`, destPath, assetID)
					removeFileWithRetry(storagePath)
				}
			} else {
				_, _ = s.db.Exec(`UPDATE assets SET storage_path = ? WHERE id = ?`, destPath, assetID)
				removeFileWithRetry(storagePath)
			}
		}
	}

	if media.IsVaultFile(thumbPath) && s.thumbs != nil {
		cleanSha := strings.Split(sha, ":")[0]
		mdPlain := filepath.Join(s.thumbs.ThumbDir(), cleanSha+".jpg")
		smPlain := filepath.Join(s.thumbs.ThumbDir(), cleanSha+"_sm.jpg")
		smVault := strings.TrimSuffix(thumbPath, "_md.lumaenc") + "_sm.lumaenc"
		if _, err := os.Stat(smVault); err == nil {
			if media.DecryptVaultToFilePQ(smVault, smPlain, key) == nil {
				if s.masterPQ.HasPQ() {
					smPQ := filepath.Join(s.thumbs.ThumbDir(), cleanSha+"_sm.lumaenc")
					if media.EncryptFileToVaultPQ(smPlain, smPQ, s.masterPQ) == nil {
						removeFileWithRetry(smPlain)
					}
				}
				removeFileWithRetry(smVault)
			}
		}
		if media.DecryptVaultToFilePQ(thumbPath, mdPlain, key) == nil {
			if s.masterPQ.HasPQ() {
				mdPQ := filepath.Join(s.thumbs.ThumbDir(), cleanSha+"_md.lumaenc")
				if media.EncryptFileToVaultPQ(mdPlain, mdPQ, s.masterPQ) == nil {
					_, _ = s.db.Exec(`UPDATE assets SET thumb_path = ? WHERE id = ?`, mdPQ, assetID)
					removeFileWithRetry(mdPlain)
				} else {
					_, _ = s.db.Exec(`UPDATE assets SET thumb_path = ? WHERE id = ?`, mdPlain, assetID)
				}
			} else {
				_, _ = s.db.Exec(`UPDATE assets SET thumb_path = ? WHERE id = ?`, mdPlain, assetID)
			}
			removeFileWithRetry(thumbPath)
		}
	}

	if liveVideoID != "" && liveVideoID != assetID {
		s.unlockAssetIfNoLockedAlbums(liveVideoID, key)
	}
}
