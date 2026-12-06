package tools

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

// DenoReleaseAPI: yt-dlp needs a JavaScript runtime to solve YouTube's signature challenges, and
// Deno is the one it enables by default.
const DenoReleaseAPI = "https://api.github.com/repos/denoland/deno/releases/latest"

// FirstSHA256 returns the first SHA-256 hex digest in a checksum file. It accepts both
// "<hex>  <file>" lines and PowerShell's "Hash : <HEX>" output (Deno's Windows checksums).
func FirstSHA256(body string) (string, bool) {
	for _, tok := range strings.FieldsFunc(body, func(r rune) bool {
		return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == ':'
	}) {
		if len(tok) == 64 {
			if _, err := hex.DecodeString(tok); err == nil {
				return strings.ToLower(tok), true
			}
		}
	}
	return "", false
}

// DenoAsset is the release zip for a platform, or "".
func DenoAsset(goos, goarch string) string {
	arch := map[string]string{"amd64": "x86_64", "arm64": "aarch64"}[goarch]
	triple := map[string]string{"darwin": "apple-darwin", "linux": "unknown-linux-gnu", "windows": "pc-windows-msvc"}[goos]
	if arch == "" || triple == "" {
		return ""
	}
	return fmt.Sprintf("deno-%s-%s.zip", arch, triple)
}

// Deno manages SideKick's private Deno, used only as yt-dlp's JavaScript runtime.
type Deno struct {
	fetcher
	Dir     string
	API     string
	GOOS    string
	GOARCH  string
	mu      sync.Mutex
	version string
}

func NewDeno() *Deno {
	dir, _ := DataDir()
	return &Deno{Dir: dir, API: DenoReleaseAPI, GOOS: runtime.GOOS, GOARCH: runtime.GOARCH}
}

func (d *Deno) binName() string {
	if d.GOOS == "windows" {
		return "deno.exe"
	}
	return "deno"
}

func (d *Deno) ManagedPath() string {
	if d.Dir == "" {
		return ""
	}
	return filepath.Join(d.Dir, d.binName())
}

// Resolve prefers a user install, then the managed copy. "" if neither exists.
func (d *Deno) Resolve() string {
	if p := FindSystem("deno"); p != "" {
		return p
	}
	if p := d.ManagedPath(); p != "" && isExecutable(p) {
		return p
	}
	return ""
}

func (d *Deno) Version() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.version == "" {
		d.version = readVersionFile(d.ManagedPath())
	}
	return d.version
}

// Install downloads the latest Deno release zip, verifies it against its .sha256sum, and places
// the binary. A no-op when a managed copy already exists.
func (d *Deno) Install(ctx context.Context) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	final := d.ManagedPath()
	if final == "" {
		return "", errors.New("no data folder for SideKick")
	}
	if isExecutable(final) {
		return final, nil
	}
	asset := DenoAsset(d.GOOS, d.GOARCH)
	if asset == "" {
		return "", errors.New("no ready-made Deno build for this platform")
	}
	var rel release
	if err := d.getJSON(ctx, d.API, &rel); err != nil {
		return "", fmt.Errorf("couldn't reach GitHub to get Deno: %w", err)
	}
	urls := rel.assetURLs()
	if urls[asset] == "" || urls[asset+".sha256sum"] == "" {
		return "", errors.New("Deno release is missing its build or checksum")
	}
	body, err := d.getSmall(ctx, urls[asset+".sha256sum"])
	if err != nil {
		return "", err
	}
	sum, ok := FirstSHA256(string(body))
	if !ok {
		return "", errors.New("Deno checksum file is unreadable")
	}
	zipPath, err := d.downloadVerified(ctx, urls[asset], sum, d.Dir, maxFfmpegZipBytes)
	if err != nil {
		return "", fmt.Errorf("deno: %w", err)
	}
	defer os.Remove(zipPath)
	bin, err := ExtractBinary(zipPath, d.binName(), d.Dir)
	if err != nil {
		return "", err
	}
	if err := placeExecutable(bin, final); err != nil {
		os.Remove(bin)
		return "", err
	}
	_ = os.WriteFile(final+".version", []byte(rel.TagName+"\n"), 0o644)
	d.version = rel.TagName
	return final, nil
}
