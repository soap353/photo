package api

import (
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/soap353/photo/internal/media"
)

func (s *Server) setVaultKey(albumID string, key []byte) {
	s.vaultMu.Lock()
	if s.vaultKeys == nil {
		s.vaultKeys = make(map[string][]byte)
	}
	cp := make([]byte, len(key))
	copy(cp, key)
	s.vaultKeys[albumID] = cp
	s.vaultMu.Unlock()
}

func (s *Server) clearVaultKey(albumID string) {
	s.vaultMu.Lock()
	delete(s.vaultKeys, albumID)
	s.vaultMu.Unlock()
}

func (s *Server) getVaultKey(albumID string) []byte {
	s.vaultMu.RLock()
	k := s.vaultKeys[albumID]
	s.vaultMu.RUnlock()
	return k
}

func (s *Server) findAssetVaultKey(assetID string) []byte {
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
		if k := s.getVaultKey(id); len(k) == 32 {
			return k
		}
	}
	return nil
}

func (s *Server) isAlbumLocked(albumID string) bool {
	var pwHash string
	if err := s.db.QueryRow(`SELECT password_hash FROM albums WHERE id = ?`, albumID).Scan(&pwHash); err != nil {
		return false
	}
	return pwHash != ""
}

// lockAssetInAlbum encrypts a managed asset's file and thumbnails into .vault/<albumID>/ and removes plaintext files.
func (s *Server) lockAssetInAlbum(albumID, assetID string) {
	key := s.getVaultKey(albumID)
	if len(key) != 32 {
		return
	}
	var storagePath, thumbPath, extID string
	err := s.db.QueryRow(`SELECT storage_path, thumb_path, COALESCE(external_folder_id, '') FROM assets WHERE id = ? AND deleted_at IS NULL`, assetID).
		Scan(&storagePath, &thumbPath, &extID)
	if err != nil || extID != "" {
		return // never modify read-only external folders
	}
	vaultDir := filepath.Join(s.ingestor.PrimaryStorageDir(), ".vault", albumID)

	if !media.IsVaultFile(storagePath) {
		vaultPath := filepath.Join(vaultDir, assetID+".lumaenc")
		if media.EncryptFileToVault(storagePath, vaultPath, key) == nil {
			_, _ = s.db.Exec(`UPDATE assets SET storage_path = ? WHERE id = ?`, vaultPath, assetID)
			_ = os.Remove(storagePath)
		}
	}

	if thumbPath != "" && !media.IsVaultFile(thumbPath) {
		mdVault := filepath.Join(vaultDir, assetID+"_md.lumaenc")
		smPlain := strings.TrimSuffix(thumbPath, ".jpg") + "_sm.jpg"
		smVault := filepath.Join(vaultDir, assetID+"_sm.lumaenc")
		if _, err := os.Stat(smPlain); err == nil {
			if media.EncryptFileToVault(smPlain, smVault, key) == nil {
				_ = os.Remove(smPlain)
			}
		}
		if media.EncryptFileToVault(thumbPath, mdVault, key) == nil {
			_, _ = s.db.Exec(`UPDATE assets SET thumb_path = ? WHERE id = ?`, mdVault, assetID)
			_ = os.Remove(thumbPath)
		}
	}
}

func (s *Server) lockAllAssetsInAlbum(albumID string) {
	if !s.isAlbumLocked(albumID) || len(s.getVaultKey(albumID)) != 32 {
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
}

// unlockAssetIfNoLockedAlbums decrypts an asset back to the library directory if it is no longer in any locked album.
func (s *Server) unlockAssetIfNoLockedAlbums(assetID string, key []byte) {
	if len(key) != 32 {
		return
	}
	var count int
	if err := s.db.QueryRow(`
		SELECT COUNT(*) FROM album_assets aa
		JOIN albums al ON al.id = aa.album_id
		WHERE aa.asset_id = ? AND al.password_hash != ''`, assetID).Scan(&count); err == nil && count > 0 {
		return
	}
	var storagePath, thumbPath, origName, sha string
	var takenAt time.Time
	err := s.db.QueryRow(`SELECT storage_path, thumb_path, orig_name, sha256, taken_at FROM assets WHERE id = ?`, assetID).
		Scan(&storagePath, &thumbPath, &origName, &sha, &takenAt)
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
		if media.DecryptVaultToFile(storagePath, destPath, key) == nil {
			_, _ = s.db.Exec(`UPDATE assets SET storage_path = ? WHERE id = ?`, destPath, assetID)
			_ = os.Remove(storagePath)
		}
	}

	if media.IsVaultFile(thumbPath) && s.thumbs != nil {
		mdPlain := filepath.Join(s.thumbs.ThumbDir(), sha+".jpg")
		smPlain := filepath.Join(s.thumbs.ThumbDir(), sha+"_sm.jpg")
		smVault := strings.TrimSuffix(thumbPath, "_md.lumaenc") + "_sm.lumaenc"
		if _, err := os.Stat(smVault); err == nil {
			if media.DecryptVaultToFile(smVault, smPlain, key) == nil {
				_ = os.Remove(smVault)
			}
		}
		if media.DecryptVaultToFile(thumbPath, mdPlain, key) == nil {
			_, _ = s.db.Exec(`UPDATE assets SET thumb_path = ? WHERE id = ?`, mdPlain, assetID)
			_ = os.Remove(thumbPath)
		}
	}
}
