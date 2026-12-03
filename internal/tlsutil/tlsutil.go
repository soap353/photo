package tlsutil

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// EnsureCerts creates (or reuses) a local Luma Root CA and a server leaf certificate covering
// localhost, 127.0.0.1, ::1, the host's hostname, and all current LAN IPv4 addresses.
func EnsureCerts(certDir string, lanIPs []net.IP) (caCertPath, serverCertPath, serverKeyPath string, err error) {
	if err = os.MkdirAll(certDir, 0o700); err != nil {
		return "", "", "", fmt.Errorf("mkdir certs: %w", err)
	}
	caCertPath = filepath.Join(certDir, "luma-ca.crt")
	caKeyPath := filepath.Join(certDir, "luma-ca.key")
	serverCertPath = filepath.Join(certDir, "server.crt")
	serverKeyPath = filepath.Join(certDir, "server.key")

	caCert, caKey, err := loadOrCreateCA(caCertPath, caKeyPath)
	if err != nil {
		return "", "", "", err
	}

	wantIPs := collectIPs(lanIPs)
	if leafValidForIPs(serverCertPath, serverKeyPath, wantIPs) {
		return caCertPath, serverCertPath, serverKeyPath, nil
	}

	if err = createLeafCert(caCert, caKey, serverCertPath, serverKeyPath, wantIPs); err != nil {
		return "", "", "", err
	}
	return caCertPath, serverCertPath, serverKeyPath, nil
}

func collectIPs(lanIPs []net.IP) []net.IP {
	seen := map[string]net.IP{
		"127.0.0.1": net.ParseIP("127.0.0.1"),
		"::1":       net.ParseIP("::1"),
	}
	for _, ip := range lanIPs {
		if ip != nil {
			seen[ip.String()] = ip
		}
	}
	keys := make([]string, 0, len(seen))
	for k := range seen {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]net.IP, 0, len(keys))
	for _, k := range keys {
		out = append(out, seen[k])
	}
	return out
}

func loadOrCreateCA(certPath, keyPath string) (*x509.Certificate, *ecdsa.PrivateKey, error) {
	if certPEM, err1 := os.ReadFile(certPath); err1 == nil {
		if keyPEM, err2 := os.ReadFile(keyPath); err2 == nil {
			cb, _ := pem.Decode(certPEM)
			kb, _ := pem.Decode(keyPEM)
			if cb != nil && kb != nil {
				if c, err := x509.ParseCertificate(cb.Bytes); err == nil && time.Now().Add(30*24*time.Hour).Before(c.NotAfter) {
					if k, err := x509.ParseECPrivateKey(kb.Bytes); err == nil {
						return c, k, nil
					}
				}
			}
		}
	}

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   "Luma Local Root CA",
			Organization: []string{"Luma Personal Cloud"},
		},
		NotBefore:             time.Now().Add(-1 * time.Hour),
		NotAfter:              time.Now().Add(10 * 365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            1,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, err
	}
	if err := writePEM(certPath, "CERTIFICATE", der, 0o644); err != nil {
		return nil, nil, err
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, nil, err
	}
	if err := writePEM(keyPath, "EC PRIVATE KEY", keyDER, 0o600); err != nil {
		return nil, nil, err
	}
	cert, err := x509.ParseCertificate(der)
	return cert, key, err
}

func leafValidForIPs(certPath, keyPath string, wantIPs []net.IP) bool {
	if _, err := os.Stat(keyPath); err != nil {
		return false
	}
	certPEM, err := os.ReadFile(certPath)
	if err != nil {
		return false
	}
	b, _ := pem.Decode(certPEM)
	if b == nil {
		return false
	}
	c, err := x509.ParseCertificate(b.Bytes)
	if err != nil || time.Now().Add(30*24*time.Hour).After(c.NotAfter) {
		return false
	}
	have := map[string]bool{}
	for _, ip := range c.IPAddresses {
		have[ip.String()] = true
	}
	for _, ip := range wantIPs {
		if !have[ip.String()] {
			return false
		}
	}
	return true
}

func createLeafCert(caCert *x509.Certificate, caKey *ecdsa.PrivateKey, certPath, keyPath string, ips []net.IP) error {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	dnsNames := []string{"localhost"}
	if hn, err := os.Hostname(); err == nil && hn != "" {
		dnsNames = append(dnsNames, hn)
		if !strings.HasSuffix(hn, ".local") {
			dnsNames = append(dnsNames, hn+".local")
		}
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   "Luma Local Server",
			Organization: []string{"Luma Personal Cloud"},
		},
		NotBefore:   time.Now().Add(-1 * time.Hour),
		NotAfter:    time.Now().Add(825 * 24 * time.Hour), // <= 825 days for Apple iOS/macOS TLS trust compliance
		KeyUsage:    x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:    dnsNames,
		IPAddresses: ips,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, caCert, &key.PublicKey, caKey)
	if err != nil {
		return err
	}
	if err := writePEM(certPath, "CERTIFICATE", der, 0o644); err != nil {
		return err
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return err
	}
	return writePEM(keyPath, "EC PRIVATE KEY", keyDER, 0o600)
}

func writePEM(path, typ string, der []byte, perm os.FileMode) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	defer f.Close()
	return pem.Encode(f, &pem.Block{Type: typ, Bytes: der})
}
