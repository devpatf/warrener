// Package update offers Warrener Desktop updates from the user's own Warrener server: its
// /downloads/manifest.json (docs/contracts.md §7) names the version the server ships and the
// packages with their SHA-256. Following the server (not GitHub) keeps clients in step with it.
package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// File is one entry of the download manifest.
type File struct {
	Name   string `json:"name"`
	Kind   string `json:"kind"`
	OS     string `json:"os"`
	Arch   string `json:"arch"`
	Format string `json:"format"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// Manifest is GET /downloads/manifest.json.
type Manifest struct {
	Version string `json:"version"`
	Files   []File `json:"files"`
}

// ErrNoManifest: the server ships no downloads (dev server, DESKTOP=none builds).
var ErrNoManifest = errors.New("the server offers no downloads")

// Fetch reads the server's manifest.
func Fetch(ctx context.Context, hc *http.Client, server string) (*Manifest, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(server, "/")+"/downloads/manifest.json", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Cache-Control", "no-cache")
	res, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound || !strings.Contains(res.Header.Get("Content-Type"), "json") {
		return nil, ErrNoManifest
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("download manifest: HTTP %d", res.StatusCode)
	}
	var m Manifest
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&m); err != nil {
		return nil, fmt.Errorf("download manifest: %w", err)
	}
	return &m, nil
}

// Pick returns the desktop package for goos/goarch in the first of formats the manifest has. The manifest
// names macOS "macos" and its universal package "universal".
func Pick(m *Manifest, goos, goarch string, formats []string) *File {
	if goos == "darwin" {
		goos = "macos"
	}
	for _, f := range formats {
		for i := range m.Files {
			x := &m.Files[i]
			if x.Kind == "desktop" && x.OS == goos && (x.Arch == goarch || x.Arch == "universal") && x.Format == f {
				return x
			}
		}
	}
	return nil
}

var numRE = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)`)

func parse(v string) (out [3]int, ok bool) {
	m := numRE.FindStringSubmatch(strings.TrimSpace(v))
	if m == nil {
		return out, false
	}
	for i := range 3 {
		out[i], _ = strconv.Atoi(m[i+1])
	}
	return out, true
}

// Newer reports whether the server's version is newer than the running one. Development builds
// ("dev", "0.1.0~git1a2b3c") never ask for updates.
func Newer(server, current string) bool {
	if strings.Contains(current, "~") {
		return false
	}
	s, ok1 := parse(server)
	c, ok2 := parse(current)
	if !ok1 || !ok2 {
		return false
	}
	for i := range 3 {
		if s[i] != c[i] {
			return s[i] > c[i]
		}
	}
	return false
}

// Download fetches url into dir/name and verifies its SHA-256; a mismatch removes the file.
func Download(ctx context.Context, hc *http.Client, url, sum, dir, name string) (string, error) {
	if len(sum) != 64 {
		return "", errors.New("the manifest has no checksum for this file")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	res, err := hc.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("download %s: HTTP %d", filepath.Base(url), res.StatusCode)
	}
	path := filepath.Join(dir, filepath.Base(name))
	f, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(f, h), io.LimitReader(res.Body, 512<<20))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), sum) {
		err = errors.New("the downloaded update does not match its checksum")
	}
	if err != nil {
		os.Remove(path)
		return "", err
	}
	return path, nil
}
