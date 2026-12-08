package media

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/mlkem"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/crypto/argon2"
)

const (
	vaultMagicV1   = "LUMAV1"
	vaultMagicV2   = "LUMAV2"
	vaultMagicV3   = "LUMAV3" // Hybrid Post-Quantum: ML-KEM-1024 (FIPS 203) + AES-256-GCM-AAD
	vaultChunkSize = 1024 * 1024 // 1 MB chunks for O(1) video seeking
	vaultHeaderLen = 6 + 4 + 8 + 8
	vaultV3HdrLen  = vaultHeaderLen + mlkem.CiphertextSize1024 // 26 + 1568 = 1594 bytes
)

// VaultKey holds both the classical 32-byte AES/Argon2id key and the ML-KEM-1024 PQ keypair.
type VaultKey struct {
	Classic []byte // 32 bytes
	DK      *mlkem.DecapsulationKey1024
	EK      *mlkem.EncapsulationKey1024
}

func (vk *VaultKey) Valid() bool {
	return vk != nil && len(vk.Classic) == 32
}

func (vk *VaultKey) HasPQ() bool {
	return vk != nil && len(vk.Classic) == 32 && vk.DK != nil && vk.EK != nil
}

func (vk *VaultKey) Zeroize() {
	if vk == nil {
		return
	}
	clear(vk.Classic)
	vk.DK = nil
	vk.EK = nil
}

// LoadOrCreateMasterPQKey loads or generates the host's ML-KEM-1024 + classical master key at <dataDir>/.luma.key (0600).
// Layout: 32-byte classical key || 64-byte ML-KEM-1024 seed (96 bytes total).
func LoadOrCreateMasterPQKey(dataDir string) (*VaultKey, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}
	keyPath := filepath.Join(dataDir, ".luma.key")
	raw, err := os.ReadFile(keyPath)
	if err != nil {
		if !os.IsNotExist(err) {
			return nil, err
		}
		raw = make([]byte, 32+mlkem.SeedSize)
		if _, err := io.ReadFull(rand.Reader, raw); err != nil {
			return nil, err
		}
		if err := os.WriteFile(keyPath, raw, 0o600); err != nil {
			return nil, err
		}
	}
	if len(raw) != 32+mlkem.SeedSize {
		return nil, errors.New("corrupt master key file")
	}
	dk, err := mlkem.NewDecapsulationKey1024(raw[32:])
	if err != nil {
		return nil, err
	}
	classic := make([]byte, 32)
	copy(classic, raw[:32])
	clear(raw)
	return &VaultKey{
		Classic: classic,
		DK:      dk,
		EK:      dk.EncapsulationKey(),
	}, nil
}

// GenerateEncryptedPQSeed creates a fresh ML-KEM-1024 keypair and wraps its 64-byte seed using AES-256-GCM under classicKey.
func GenerateEncryptedPQSeed(classicKey []byte) (string, *mlkem.DecapsulationKey1024, error) {
	if len(classicKey) != 32 {
		return "", nil, errors.New("invalid key length")
	}
	seed := make([]byte, mlkem.SeedSize)
	if _, err := io.ReadFull(rand.Reader, seed); err != nil {
		return "", nil, err
	}
	dk, err := mlkem.NewDecapsulationKey1024(seed)
	if err != nil {
		clear(seed)
		return "", nil, err
	}
	block, err := aes.NewCipher(classicKey)
	if err != nil {
		clear(seed)
		return "", nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		clear(seed)
		return "", nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		clear(seed)
		return "", nil, err
	}
	sealed := gcm.Seal(nonce, nonce, seed, []byte("luma-pq-seed-v3"))
	clear(seed)
	return base64.StdEncoding.EncodeToString(sealed), dk, nil
}

// DecryptPQSeed unwraps an album's encrypted ML-KEM-1024 seed using its Argon2id classicKey.
func DecryptPQSeed(encB64 string, classicKey []byte) (*mlkem.DecapsulationKey1024, error) {
	if encB64 == "" || len(classicKey) != 32 {
		return nil, errors.New("missing encrypted PQ seed")
	}
	raw, err := base64.StdEncoding.DecodeString(encB64)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(classicKey)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	ns := gcm.NonceSize()
	if len(raw) <= ns {
		return nil, errors.New("invalid encrypted PQ seed")
	}
	seed, err := gcm.Open(nil, raw[:ns], raw[ns:], []byte("luma-pq-seed-v3"))
	if err != nil {
		return nil, err
	}
	defer clear(seed)
	return mlkem.NewDecapsulationKey1024(seed)
}

func combineHybridKey(classicKey, pqShared []byte) []byte {
	h := sha256.New()
	h.Write([]byte("luma-pq-v3:"))
	h.Write(classicKey)
	h.Write(pqShared)
	return h.Sum(nil)
}

func IsVaultFile(path string) bool {
	return strings.HasSuffix(path, ".lumaenc")
}

// IsVaultFileV3 checks whether an existing .lumaenc file already uses the LUMAV3 PQ header.
func IsVaultFileV3(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	var magic [6]byte
	if _, err := io.ReadFull(f, magic[:]); err != nil {
		return false
	}
	return string(magic[:]) == vaultMagicV3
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

// EncryptFileToVaultPQ encrypts srcPath into dstPath using Hybrid Post-Quantum LUMAV3
// (ML-KEM-1024 per-file encapsulation + AES-256-GCM-AAD). Falls back to LUMAV2 if PQ key is nil.
func EncryptFileToVaultPQ(srcPath, dstPath string, vk *VaultKey) error {
	if !vk.Valid() {
		return errors.New("invalid vault key")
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

	fileKey := vk.Classic
	magic := vaultMagicV2
	var pqCT []byte
	if vk.HasPQ() {
		shared, ct := vk.EK.Encapsulate()
		fileKey = combineHybridKey(vk.Classic, shared)
		clear(shared)
		defer clear(fileKey)
		pqCT = ct
		magic = vaultMagicV3
	}

	block, err := aes.NewCipher(fileKey)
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
	copy(hdr[:6], magic)
	binary.BigEndian.PutUint32(hdr[6:10], vaultChunkSize)
	binary.BigEndian.PutUint64(hdr[10:18], uint64(origSize))
	copy(hdr[18:26], baseNonce[:])
	if _, err := outFile.Write(hdr[:]); err != nil {
		return err
	}
	if len(pqCT) > 0 {
		if _, err := outFile.Write(pqCT); err != nil {
			return err
		}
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
	_ = inFile.Close()
	if err := outFile.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// EncryptFileToVault encrypts srcPath into dstPath using classical LUMAV2 (kept for compatibility).
func EncryptFileToVault(srcPath, dstPath string, key []byte) error {
	return EncryptFileToVaultPQ(srcPath, dstPath, &VaultKey{Classic: key})
}

// ReencryptVaultFilePQ migrates an existing vault file (LUMAV1/V2 -> LUMAV3 PQ) atomically.
func ReencryptVaultFilePQ(vaultPath string, oldKey, newKey *VaultKey) error {
	tmpPlain := vaultPath + ".mig.plain"
	defer os.Remove(tmpPlain)
	if err := DecryptVaultToFilePQ(vaultPath, tmpPlain, oldKey); err != nil {
		return err
	}
	return EncryptFileToVaultPQ(tmpPlain, vaultPath, newKey)
}

// DecryptVaultToFilePQ decrypts a .lumaenc file (LUMAV1, LUMAV2, or LUMAV3 PQ) back to dstPath.
func DecryptVaultToFilePQ(srcPath, dstPath string, vk *VaultKey) error {
	vr, _, err := OpenVaultReaderPQ(srcPath, vk)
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
	_ = vr.Close()
	if err := outFile.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// VaultReader provides io.ReadSeekCloser over a chunked AES-256-GCM vault file (LUMAV1, LUMAV2, or LUMAV3 PQ)
// with asynchronous 1-chunk read-ahead prefetching for smooth high-bitrate video streaming.
type VaultReader struct {
	f         *os.File
	gcm       cipher.AEAD
	hdr       [vaultHeaderLen]byte
	dataOff   int64
	useAAD    bool
	chunkSize int64
	origSize  int64
	baseNonce [8]byte
	offset    int64
	curChunk  int64
	encBuf    []byte
	curPlain  []byte

	// Async read-ahead state for chunk N+1
	pfMu    sync.Mutex
	pfDone  chan struct{}
	pfIdx   int64
	pfEnc   []byte
	pfPlain []byte
	pfErr   error
}

func OpenVaultReaderPQ(vaultPath string, vk *VaultKey) (*VaultReader, int64, error) {
	if !vk.Valid() {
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
	if magic != vaultMagicV1 && magic != vaultMagicV2 && magic != vaultMagicV3 {
		_ = f.Close()
		return nil, 0, errors.New("invalid vault header")
	}
	chunkSize := int64(binary.BigEndian.Uint32(hdr[6:10]))
	origSize := int64(binary.BigEndian.Uint64(hdr[10:18]))
	if chunkSize <= 0 || origSize < 0 {
		_ = f.Close()
		return nil, 0, errors.New("corrupt vault header")
	}

	fileKey := vk.Classic
	dataOff := int64(vaultHeaderLen)
	if magic == vaultMagicV3 {
		if !vk.HasPQ() {
			_ = f.Close()
			return nil, 0, errors.New("missing PQ decapsulation key for LUMAV3 file")
		}
		pqCT := make([]byte, mlkem.CiphertextSize1024)
		if _, err := io.ReadFull(f, pqCT); err != nil {
			_ = f.Close()
			return nil, 0, err
		}
		shared, err := vk.DK.Decapsulate(pqCT)
		if err != nil {
			_ = f.Close()
			return nil, 0, fmt.Errorf("ml-kem decapsulate: %w", err)
		}
		fileKey = combineHybridKey(vk.Classic, shared)
		clear(shared)
		defer clear(fileKey)
		dataOff = int64(vaultV3HdrLen)
	}

	block, err := aes.NewCipher(fileKey)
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
		dataOff:   dataOff,
		useAAD:    magic == vaultMagicV2 || magic == vaultMagicV3,
		chunkSize: chunkSize,
		origSize:  origSize,
		curChunk:  -1,
		pfIdx:     -1,
	}
	copy(vr.baseNonce[:], hdr[18:26])
	return vr, origSize, nil
}

func OpenVaultReader(vaultPath string, key []byte) (*VaultReader, int64, error) {
	return OpenVaultReaderPQ(vaultPath, &VaultKey{Classic: key})
}

func (vr *VaultReader) decryptChunkInto(idx int64, encBuf, plainBuf []byte) ([]byte, []byte, error) {
	plainLen := vr.chunkSize
	isFinal := false
	if (idx+1)*vr.chunkSize >= vr.origSize {
		plainLen = vr.origSize - idx*vr.chunkSize
		isFinal = true
	}
	if plainLen <= 0 {
		return encBuf, nil, io.EOF
	}
	overhead := int64(vr.gcm.Overhead())
	encLen := int(plainLen + overhead)
	if cap(encBuf) < encLen {
		encBuf = make([]byte, encLen)
	}
	encSlice := encBuf[:encLen]
	encOff := vr.dataOff + idx*(vr.chunkSize+overhead)
	if _, err := vr.f.ReadAt(encSlice, encOff); err != nil {
		return encBuf, nil, err
	}
	nonce := makeChunkNonce(vr.baseNonce[:], uint32(idx))
	var aad []byte
	if vr.useAAD {
		aad = makeChunkAAD(vr.hdr[:], uint32(idx), isFinal)
	}
	plain, err := vr.gcm.Open(plainBuf[:0], nonce, encSlice, aad)
	if err != nil {
		return encBuf, nil, fmt.Errorf("vault decrypt: %w", err)
	}
	return encBuf, plain, nil
}

func (vr *VaultReader) waitPrefetch() {
	vr.pfMu.Lock()
	ch := vr.pfDone
	vr.pfMu.Unlock()
	if ch != nil {
		<-ch
	}
}

func (vr *VaultReader) startPrefetch(nextIdx int64) {
	if nextIdx*vr.chunkSize >= vr.origSize {
		return
	}
	vr.waitPrefetch()
	ch := make(chan struct{})
	vr.pfMu.Lock()
	vr.pfIdx = nextIdx
	vr.pfDone = ch
	vr.pfErr = nil
	vr.pfMu.Unlock()
	go func() {
		defer close(ch)
		enc, plain, err := vr.decryptChunkInto(nextIdx, vr.pfEnc, vr.pfPlain)
		vr.pfMu.Lock()
		vr.pfEnc = enc
		vr.pfPlain = plain
		vr.pfErr = err
		vr.pfMu.Unlock()
	}()
}

func (vr *VaultReader) loadChunk(idx int64) error {
	if vr.curChunk == idx {
		return nil
	}
	// Check if chunk idx was already prefetched asynchronously
	if vr.pfIdx == idx {
		vr.waitPrefetch()
		vr.pfMu.Lock()
		err := vr.pfErr
		if err == nil {
			vr.curPlain, vr.pfPlain = vr.pfPlain, vr.curPlain
			vr.curChunk = idx
			vr.pfIdx = -1
		}
		vr.pfMu.Unlock()
		if err == nil {
			vr.startPrefetch(idx + 1)
			return nil
		}
		return err
	}

	enc, plain, err := vr.decryptChunkInto(idx, vr.encBuf, vr.curPlain)
	vr.encBuf = enc
	if err != nil {
		return err
	}
	vr.curChunk = idx
	vr.curPlain = plain
	vr.startPrefetch(idx + 1)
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
	vr.waitPrefetch()
	clear(vr.curPlain)
	clear(vr.pfPlain)
	return vr.f.Close()
}
