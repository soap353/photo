package media

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/crypto/argon2"
)

const (
	vaultMagicV1   = "LUMAV1"
	vaultMagicV2   = "LUMAV2"
	vaultChunkSize = 1024 * 1024 // 1 MB chunks for O(1) video seeking
	vaultHeaderLen = 6 + 4 + 8 + 8
)

func IsVaultFile(path string) bool {
	return strings.HasSuffix(path, ".lumaenc")
}

// IsVaultFileV2 checks whether an existing .lumaenc file already uses the LUMAV2 authenticated header.
func IsVaultFileV2(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	var magic [6]byte
	if _, err := io.ReadFull(f, magic[:]); err != nil {
		return false
	}
	return string(magic[:]) == vaultMagicV2
}

// NewVaultSalt returns a 16-byte cryptographically random hex-encoded salt for Argon2id key derivation.
func NewVaultSalt() string {
	var b [16]byte
	_, _ = io.ReadFull(rand.Reader, b[:])
	return hex.EncodeToString(b[:])
}

// DeriveVaultKeyLegacy derives the legacy LUMAV1 SHA-256 key (kept only for seamless migration on unlock).
func DeriveVaultKeyLegacy(albumID, password string) []byte {
	h := sha256.Sum256([]byte("luma-vault-v1:" + albumID + ":" + password))
	return h[:]
}

// DeriveVaultKey derives a 32-byte AES-256 key using Argon2id (64 MB, 2 passes, 4 lanes).
// Runs once per unlock (~50ms) with zero overhead during streaming/decryption.
func DeriveVaultKey(albumID, password, saltHex string) []byte {
	if saltHex == "" {
		return DeriveVaultKeyLegacy(albumID, password)
	}
	salt, err := hex.DecodeString(saltHex)
	if err != nil || len(salt) < 8 {
		salt = []byte("luma-vault-v2:" + albumID + ":" + saltHex)
	}
	return argon2.IDKey([]byte(password), salt, 2, 64*1024, 4, 32)
}

func makeChunkNonce(baseNonce []byte, chunkIdx uint32) []byte {
	var nonce [12]byte
	copy(nonce[:8], baseNonce[:8])
	binary.BigEndian.PutUint32(nonce[8:], chunkIdx)
	return nonce[:]
}

// makeChunkAAD binds the file header, chunk index, and final-chunk flag to prevent truncation, reordering, or cross-file swaps.
func makeChunkAAD(hdr []byte, chunkIdx uint32, isFinal bool) []byte {
	var aad [vaultHeaderLen + 5]byte
	copy(aad[:vaultHeaderLen], hdr[:vaultHeaderLen])
	binary.BigEndian.PutUint32(aad[vaultHeaderLen:vaultHeaderLen+4], chunkIdx)
	if isFinal {
		aad[vaultHeaderLen+4] = 1
	}
	return aad[:]
}

// EncryptFileToVault encrypts srcPath into dstPath using chunked AES-256-GCM with per-chunk AAD (LUMAV2).
func EncryptFileToVault(srcPath, dstPath string, key []byte) error {
	if len(key) != 32 {
		return errors.New("invalid vault key length")
	}
	inFile, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer inFile.Close()

	info, err := inFile.Stat()
	if err != nil {
		return err
	}
	origSize := info.Size()

	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}

	var baseNonce [8]byte
	if _, err := io.ReadFull(rand.Reader, baseNonce[:]); err != nil {
		return err
	}

	if err := os.MkdirAll(filepath.Dir(dstPath), 0o700); err != nil {
		return err
	}
	tmpPath := dstPath + ".tmp"
	outFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = outFile.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	var hdr [vaultHeaderLen]byte
	copy(hdr[:6], vaultMagicV2)
	binary.BigEndian.PutUint32(hdr[6:10], vaultChunkSize)
	binary.BigEndian.PutUint64(hdr[10:18], uint64(origSize))
	copy(hdr[18:26], baseNonce[:])
	if _, err := outFile.Write(hdr[:]); err != nil {
		return err
	}

	bufSize := int64(vaultChunkSize)
	if origSize > 0 && origSize < bufSize {
		bufSize = origSize
	}
	buf := make([]byte, bufSize)
	sealDst := make([]byte, 0, int(bufSize)+gcm.Overhead())
	var chunkIdx uint32
	var written int64
	for {
		n, readErr := io.ReadFull(inFile, buf)
		if n > 0 {
			written += int64(n)
			isFinal := written >= origSize || errors.Is(readErr, io.EOF) || errors.Is(readErr, io.ErrUnexpectedEOF)
			nonce := makeChunkNonce(baseNonce[:], chunkIdx)
			aad := makeChunkAAD(hdr[:], chunkIdx, isFinal)
			sealed := gcm.Seal(sealDst[:0], nonce, buf[:n], aad)
			if _, err := outFile.Write(sealed); err != nil {
				return err
			}
			chunkIdx++
		}
		if errors.Is(readErr, io.EOF) || errors.Is(readErr, io.ErrUnexpectedEOF) {
			break
		}
		if readErr != nil {
			return readErr
		}
	}
	if err := outFile.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// ReencryptVaultFile migrates an existing vault file (e.g. LUMAV1 -> LUMAV2) atomically using oldKey -> newKey.
func ReencryptVaultFile(vaultPath string, oldKey, newKey []byte) error {
	tmpPlain := vaultPath + ".mig.plain"
	defer os.Remove(tmpPlain)
	if err := DecryptVaultToFile(vaultPath, tmpPlain, oldKey); err != nil {
		return err
	}
	return EncryptFileToVault(tmpPlain, vaultPath, newKey)
}

// DecryptVaultToFile decrypts a .lumaenc file (LUMAV1 or LUMAV2) back to dstPath.
func DecryptVaultToFile(srcPath, dstPath string, key []byte) error {
	vr, _, err := OpenVaultReader(srcPath, key)
	if err != nil {
		return err
	}
	defer vr.Close()

	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	tmpPath := dstPath + ".tmp"
	outFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = outFile.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := io.Copy(outFile, vr); err != nil {
		return err
	}
	if err := outFile.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// VaultReader provides io.ReadSeekCloser over a chunked AES-256-GCM vault file (LUMAV1 or LUMAV2) for HTTP Range streaming.
type VaultReader struct {
	f         *os.File
	gcm       cipher.AEAD
	hdr       [vaultHeaderLen]byte
	isV2      bool
	chunkSize int64
	origSize  int64
	baseNonce [8]byte
	offset    int64
	curChunk  int64
	encBuf    []byte
	curPlain  []byte
}

func OpenVaultReader(vaultPath string, key []byte) (*VaultReader, int64, error) {
	if len(key) != 32 {
		return nil, 0, errors.New("invalid vault key")
	}
	f, err := os.Open(vaultPath)
	if err != nil {
		return nil, 0, err
	}
	var hdr [vaultHeaderLen]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		_ = f.Close()
		return nil, 0, err
	}
	magic := string(hdr[:6])
	if magic != vaultMagicV1 && magic != vaultMagicV2 {
		_ = f.Close()
		return nil, 0, errors.New("invalid vault header")
	}
	chunkSize := int64(binary.BigEndian.Uint32(hdr[6:10]))
	origSize := int64(binary.BigEndian.Uint64(hdr[10:18]))
	if chunkSize <= 0 || origSize < 0 {
		_ = f.Close()
		return nil, 0, errors.New("corrupt vault header")
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		_ = f.Close()
		return nil, 0, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		_ = f.Close()
		return nil, 0, err
	}

	vr := &VaultReader{
		f:         f,
		gcm:       gcm,
		hdr:       hdr,
		isV2:      magic == vaultMagicV2,
		chunkSize: chunkSize,
		origSize:  origSize,
		curChunk:  -1,
	}
	copy(vr.baseNonce[:], hdr[18:26])
	return vr, origSize, nil
}

func (vr *VaultReader) loadChunk(idx int64) error {
	if vr.curChunk == idx {
		return nil
	}
	plainLen := vr.chunkSize
	isFinal := false
	if (idx+1)*vr.chunkSize >= vr.origSize {
		plainLen = vr.origSize - idx*vr.chunkSize
		isFinal = true
	}
	if plainLen <= 0 {
		vr.curChunk = idx
		vr.curPlain = nil
		return io.EOF
	}
	overhead := int64(vr.gcm.Overhead())
	encLen := int(plainLen + overhead)
	if cap(vr.encBuf) < encLen {
		vr.encBuf = make([]byte, encLen)
	}
	encSlice := vr.encBuf[:encLen]
	encOff := int64(vaultHeaderLen) + idx*(vr.chunkSize+overhead)
	if _, err := vr.f.ReadAt(encSlice, encOff); err != nil {
		return err
	}
	nonce := makeChunkNonce(vr.baseNonce[:], uint32(idx))
	var aad []byte
	if vr.isV2 {
		aad = makeChunkAAD(vr.hdr[:], uint32(idx), isFinal)
	}
	plain, err := vr.gcm.Open(vr.curPlain[:0], nonce, encSlice, aad)
	if err != nil {
		return fmt.Errorf("vault decrypt: %w", err)
	}
	vr.curChunk = idx
	vr.curPlain = plain
	return nil
}

func (vr *VaultReader) Read(p []byte) (int, error) {
	if vr.offset >= vr.origSize {
		return 0, io.EOF
	}
	total := 0
	for len(p) > 0 && vr.offset < vr.origSize {
		chunkIdx := vr.offset / vr.chunkSize
		inChunkOff := vr.offset % vr.chunkSize
		if err := vr.loadChunk(chunkIdx); err != nil {
			return total, err
		}
		n := copy(p, vr.curPlain[inChunkOff:])
		vr.offset += int64(n)
		p = p[n:]
		total += n
	}
	return total, nil
}

func (vr *VaultReader) Seek(offset int64, whence int) (int64, error) {
	var next int64
	switch whence {
	case io.SeekStart:
		next = offset
	case io.SeekCurrent:
		next = vr.offset + offset
	case io.SeekEnd:
		next = vr.origSize + offset
	default:
		return 0, errors.New("invalid whence")
	}
	if next < 0 {
		return 0, errors.New("negative seek")
	}
	vr.offset = next
	return next, nil
}

func (vr *VaultReader) Close() error {
	clear(vr.curPlain)
	return vr.f.Close()
}
