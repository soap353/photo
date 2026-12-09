package media

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"image"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

var rawExtensions = map[string]bool{
	".dng": true, ".cr2": true, ".cr3": true, ".nef": true, ".nrw": true,
	".arw": true, ".sr2": true, ".srf": true, ".raf": true, ".orf": true,
	".rw2": true, ".rwl": true, ".pef": true, ".srw": true, ".x3f": true,
	".3fr": true, ".iiq": true, ".erf": true, ".kdc": true, ".mrw": true,
	".mos": true, ".raw": true,
}

// IsRawAsset reports whether a filename or MIME type represents a camera RAW image.
func IsRawAsset(mimeType, origName string) bool {
	if strings.EqualFold(mimeType, "image/x-raw") {
		return true
	}
	ext := strings.ToLower(filepath.Ext(origName))
	return rawExtensions[ext]
}

// DecodeRawPreviewJPEG extracts the highest-resolution embedded JPEG preview from a camera RAW file
// (supporting CR2, CR3, NEF, ARW, DNG, RAF, ORF, RW2, PEF, SRW, etc.) and falls back to
// dcraw / magick / ffmpeg if no suitable embedded JPEG exists.
func DecodeRawPreviewJPEG(rawPath, ffmpegPath string) ([]byte, int, int, error) {
	data, err := os.ReadFile(rawPath)
	if err != nil {
		return nil, 0, 0, err
	}

	// 1. Fujifilm .RAF exact embedded JPEG header (offset @ 84, len @ 88)
	if len(data) > 96 && bytes.HasPrefix(data, []byte("FUJIFILMCCD-RAW")) {
		off := int(binary.BigEndian.Uint32(data[84:88]))
		ln := int(binary.BigEndian.Uint32(data[88:92]))
		if off > 0 && ln > 0 && off+ln <= len(data) {
			slice := data[off : off+ln]
			if cfg, err := jpeg.DecodeConfig(bytes.NewReader(slice)); err == nil && cfg.Width >= 320 && cfg.Height >= 240 {
				return slice, cfg.Width, cfg.Height, nil
			}
		}
	}

	// 2. Scan for largest valid embedded JPEG (CR2, CR3, NEF, ARW, DNG, ORF, RW2, PEF, SRW, etc.)
	var best []byte
	var bestW, bestH int
	bestPixels := 0
	for i := 0; i+4 < len(data); i++ {
		if data[i] != 0xFF || data[i+1] != 0xD8 || data[i+2] != 0xFF {
			continue
		}
		marker := data[i+3]
		// Standard JPEG start markers after SOI: APP0..APP15 (E0..EF), DQT (DB), SOF0 (C0), DHT (C4)
		if (marker < 0xE0 || marker > 0xEF) && marker != 0xDB && marker != 0xC0 && marker != 0xC4 {
			continue
		}
		// Find matching EOI (FF D9); verify config before committing
		cfg, err := jpeg.DecodeConfig(bytes.NewReader(data[i:]))
		if err != nil || cfg.Width < 160 || cfg.Height < 120 {
			continue
		}
		// Locate EOI starting past header
		end := findJPEGEOI(data, i+4)
		if end <= i {
			continue
		}
		cand := data[i:end]
		// Validate full decode on the best-looking candidate so truncated matches are skipped
		pixels := cfg.Width * cfg.Height
		if pixels > bestPixels || (pixels == bestPixels && len(cand) > len(best)) {
			if _, decErr := jpeg.Decode(bytes.NewReader(cand)); decErr == nil {
				best = cand
				bestW = cfg.Width
				bestH = cfg.Height
				bestPixels = pixels
			}
		}
		i = end - 1
	}
	if len(best) > 0 {
		out := make([]byte, len(best))
		copy(out, best)
		return out, bestW, bestH, nil
	}

	// 3. Fallback: try dcraw, ImageMagick, or FFmpeg to demosaic bare RAW sensor data
	if dcraw := FindBestTool("dcraw"); dcraw != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		ppmBytes, err := exec.CommandContext(ctx, dcraw, "-c", "-w", rawPath).Output()
		if err == nil && len(ppmBytes) > 0 {
			if jpg, w, h, convErr := encodePPMToJPEG(ppmBytes); convErr == nil {
				return jpg, w, h, nil
			}
		}
	}

	for _, tool := range []string{"magick", "convert"} {
		if bin := FindBestTool(tool); bin != "" {
			tmpOut, err := os.CreateTemp("", "rawdec-*.jpg")
			if err == nil {
				tmpPath := tmpOut.Name()
				_ = tmpOut.Close()
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				runErr := exec.CommandContext(ctx, bin, rawPath+"[0]", "-auto-orient", "-quality", "92", tmpPath).Run()
				cancel()
				if runErr == nil {
					if jpg, rErr := os.ReadFile(tmpPath); rErr == nil {
						_ = os.Remove(tmpPath)
						if cfg, cErr := jpeg.DecodeConfig(bytes.NewReader(jpg)); cErr == nil {
							return jpg, cfg.Width, cfg.Height, nil
						}
					}
				}
				_ = os.Remove(tmpPath)
			}
		}
	}

	if ffmpegPath != "" {
		tmpOut, err := os.CreateTemp("", "rawff-*.jpg")
		if err == nil {
			tmpPath := tmpOut.Name()
			_ = tmpOut.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
			runErr := exec.CommandContext(ctx, ffmpegPath, "-y", "-loglevel", "error", "-i", rawPath, "-vframes", "1", "-q:v", "2", tmpPath).Run()
			cancel()
			if runErr == nil {
				if jpg, rErr := os.ReadFile(tmpPath); rErr == nil {
					_ = os.Remove(tmpPath)
					if cfg, cErr := jpeg.DecodeConfig(bytes.NewReader(jpg)); cErr == nil {
						return jpg, cfg.Width, cfg.Height, nil
					}
				}
			}
			_ = os.Remove(tmpPath)
		}
	}

	return nil, 0, 0, errors.New("could not decode camera RAW preview")
}

// findJPEGEOI scans JPEG entropy/segment boundaries to locate the true EOI (FF D9) offset.
func findJPEGEOI(data []byte, start int) int {
	for i := start; i+1 < len(data); i++ {
		if data[i] != 0xFF {
			continue
		}
		m := data[i+1]
		if m == 0xD9 {
			return i + 2
		}
		// Skip stuffed 0xFF 0x00 and RST0..RST7 (D0..D7) and standalone markers
		if m == 0x00 || (m >= 0xD0 && m <= 0xD8) || m == 0xFF {
			continue
		}
		// Standard marker with 2-byte big-endian length
		if i+3 < len(data) && m != 0xDA {
			segLen := int(binary.BigEndian.Uint16(data[i+2 : i+4]))
			if segLen >= 2 && i+2+segLen <= len(data) {
				i += 1 + segLen
			}
		}
	}
	return -1
}

// encodePPMToJPEG decodes a binary P6 PPM buffer from dcraw into a high-quality JPEG.
func encodePPMToJPEG(ppm []byte) ([]byte, int, int, error) {
	if !bytes.HasPrefix(ppm, []byte("P6")) {
		return nil, 0, 0, errors.New("unsupported ppm")
	}
	idx := 2
	readToken := func() string {
		for idx < len(ppm) {
			b := ppm[idx]
			if b == '#' {
				for idx < len(ppm) && ppm[idx] != '\n' {
					idx++
				}
			} else if b == ' ' || b == '\t' || b == '\r' || b == '\n' {
				idx++
			} else {
				break
			}
		}
		start := idx
		for idx < len(ppm) && ppm[idx] > ' ' {
			idx++
		}
		return string(ppm[start:idx])
	}
	var w, h, maxVal int
	_, _ = fmtSscanfInt(readToken(), &w)
	_, _ = fmtSscanfInt(readToken(), &h)
	_, _ = fmtSscanfInt(readToken(), &maxVal)
	if idx < len(ppm) {
		idx++ // single whitespace byte after maxVal
	}
	if w <= 0 || h <= 0 || maxVal <= 0 || idx+w*h*3 > len(ppm) {
		return nil, 0, 0, errors.New("invalid ppm dimensions")
	}
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	pix := img.Pix
	src := ppm[idx:]
	for p := 0; p < w*h; p++ {
		s := p * 3
		d := p * 4
		pix[d] = src[s]
		pix[d+1] = src[s+1]
		pix[d+2] = src[s+2]
		pix[d+3] = 255
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 92}); err != nil {
		return nil, 0, 0, err
	}
	return buf.Bytes(), w, h, nil
}

func fmtSscanfInt(s string, out *int) (int, error) {
	v := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, errors.New("not int")
		}
		v = v*10 + int(c-'0')
	}
	*out = v
	return 1, nil
}
