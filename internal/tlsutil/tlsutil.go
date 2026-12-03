package tlsutil

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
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

type peekConn struct {
	net.Conn
	r *bufio.Reader
}

func (p *peekConn) Read(b []byte) (int, error) {
	return p.r.Read(b)
}

type autoRedirectTLSListener struct {
	inner  net.Listener
	tlsCfg *tls.Config
	connCh chan net.Conn
	errCh  chan error
	done   chan struct{}
}

// NewAutoRedirectTLSListener wraps a TCP listener so TLS connections are served via HTTPS
// while plain HTTP connections on the same port receive a 301 redirect to https://.
func NewAutoRedirectTLSListener(inner net.Listener, tlsCfg *tls.Config) net.Listener {
	ln := &autoRedirectTLSListener{
		inner:  inner,
		tlsCfg: tlsCfg,
		connCh: make(chan net.Conn, 32),
		errCh:  make(chan error, 1),
		done:   make(chan struct{}),
	}
	go ln.acceptLoop()
	return ln
}

func (l *autoRedirectTLSListener) acceptLoop() {
	for {
		c, err := l.inner.Accept()
		if err != nil {
			select {
			case l.errCh <- err:
			default:
			}
			return
		}
		go l.handleConn(c)
	}
}

func (l *autoRedirectTLSListener) handleConn(c net.Conn) {
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	br := bufio.NewReader(c)
	b, err := br.Peek(1)
	if err != nil {
		_ = c.Close()
		return
	}
	_ = c.SetReadDeadline(time.Time{})

	if b[0] == 0x16 {
		// TLS ClientHello
		tc := tls.Server(&peekConn{Conn: c, r: br}, l.tlsCfg)
		select {
		case l.connCh <- tc:
		case <-l.done:
			_ = tc.Close()
		}
		return
	}

	// Plain HTTP request sent to HTTPS port -> send 301 redirect to https://
	req, err := http.ReadRequest(br)
	if err == nil && req.Host != "" {
		target := "https://" + req.Host + req.URL.RequestURI()
		_, _ = io.WriteString(c, "HTTP/1.1 301 Moved Permanently\r\nLocation: "+target+"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
	} else {
		_, _ = io.WriteString(c, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
	}
	_ = c.Close()
}

func (l *autoRedirectTLSListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.connCh:
		return c, nil
	case err := <-l.errCh:
		return nil, err
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *autoRedirectTLSListener) Close() error {
	select {
	case <-l.done:
	default:
		close(l.done)
	}
	return l.inner.Close()
}

func (l *autoRedirectTLSListener) Addr() net.Addr {
	return l.inner.Addr()
}
