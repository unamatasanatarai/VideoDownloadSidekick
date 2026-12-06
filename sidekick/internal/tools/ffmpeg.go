package tools

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	// Static macOS/Linux builds by Martin Riedl, one zip per build with a ".sha256" next to it.
	RiedlBase = "https://ffmpeg.martin-riedl.de"
	// Windows builds maintained by the yt-dlp project, with a checksums.sha256 asset.
	WindowsFfmpegAPI = "https://api.github.com/repos/yt-dlp/FFmpeg-Builds/releases/latest"

	maxFfmpegZipBytes = 512 << 20
	maxFfmpegBinBytes = 512 << 20
)

// Ffmpeg manages SideKick's private ffmpeg, used when the user has none installed.
type Ffmpeg struct {
	fetcher
	Dir        string
	RiedlBase  string
	WindowsAPI string
	GOOS       string
	GOARCH     string
	mu         sync.Mutex
	version    string
}

func NewFfmpeg() *Ffmpeg {
	dir, _ := DataDir()
	return &Ffmpeg{Dir: dir, RiedlBase: RiedlBase, WindowsAPI: WindowsFfmpegAPI, GOOS: runtime.GOOS, GOARCH: runtime.GOARCH}
}

func (f *Ffmpeg) binName() string {
	if f.GOOS == "windows" {
		return "ffmpeg.exe"
	}
	return "ffmpeg"
}

func (f *Ffmpeg) ManagedPath() string {
	if f.Dir == "" {
		return ""
	}
	return filepath.Join(f.Dir, f.binName())
}

// Resolve prefers the user's own ffmpeg (it may have hardware encoders), then the managed copy.
func (f *Ffmpeg) Resolve() (path string, managed bool) {
	if p := FindSystem("ffmpeg"); p != "" {
		return p, false
	}
	if p := f.ManagedPath(); p != "" && isExecutable(p) {
		return p, true
	}
	return "", false
}

func (f *Ffmpeg) Version() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.version == "" {
		f.version = readVersionFile(f.ManagedPath())
	}
	return f.version
}

// Supported reports whether a ready-made build exists for this platform.
func (f *Ffmpeg) Supported() bool {
	switch f.GOOS {
	case "darwin", "linux":
		return f.GOARCH == "amd64" || f.GOARCH == "arm64"
	case "windows":
		return f.GOARCH == "amd64" || f.GOARCH == "arm64"
	}
	return false
}

// source finds the zip to download, its expected SHA-256 and a version label.
func (f *Ffmpeg) source(ctx context.Context) (zipURL, sum, version string, err error) {
	switch f.GOOS {
	case "darwin", "linux":
		osName := map[string]string{"darwin": "macos", "linux": "linux"}[f.GOOS]
		latest := fmt.Sprintf("%s/redirect/latest/%s/%s/release/ffmpeg.zip", strings.TrimRight(f.RiedlBase, "/"), osName, f.GOARCH)
		zipURL, err = f.redirectTarget(ctx, latest)
		if err != nil {
			return "", "", "", fmt.Errorf("couldn't find the latest ffmpeg build: %w", err)
		}
		body, err := f.getSmall(ctx, zipURL+".sha256")
		if err != nil {
			return "", "", "", err
		}
		fields := strings.Fields(string(body))
		if len(fields) == 0 || len(fields[0]) != 64 {
			return "", "", "", errors.New("ffmpeg build has no usable checksum")
		}
		// .../download/macos/arm64/1795207104_9.1/ffmpeg.zip -> "9.1"
		dirName := path.Base(path.Dir(zipURL))
		if _, v, ok := strings.Cut(dirName, "_"); ok {
			version = v
		}
		return zipURL, strings.ToLower(fields[0]), version, nil
	case "windows":
		asset := map[string]string{"amd64": "ffmpeg-master-latest-win64-gpl.zip", "arm64": "ffmpeg-master-latest-winarm64-gpl.zip"}[f.GOARCH]
		if asset == "" {
			return "", "", "", errors.New("no ready-made ffmpeg build for this platform")
		}
		var rel release
		if err := f.getJSON(ctx, f.WindowsAPI, &rel); err != nil {
			return "", "", "", fmt.Errorf("couldn't reach GitHub to get ffmpeg: %w", err)
		}
		urls := rel.assetURLs()
		if urls[asset] == "" || urls["checksums.sha256"] == "" {
			return "", "", "", errors.New("ffmpeg release is missing its build or checksums")
		}
		sums, err := f.getSmall(ctx, urls["checksums.sha256"])
		if err != nil {
			return "", "", "", err
		}
		sum, ok := ParseSums(strings.NewReader(string(sums)), asset)
		if !ok {
			return "", "", "", fmt.Errorf("no checksum for %s", asset)
		}
		return urls[asset], sum, "master " + time.Now().Format("2006-01-02"), nil
	}
	return "", "", "", errors.New("no ready-made ffmpeg build for this platform")
}

// ExtractBinary copies the ffmpeg executable (found by name anywhere in the archive) out of a zip
// into a new temp file in dir.
func ExtractBinary(zipPath, binName, dir string) (string, error) {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return "", fmt.Errorf("downloaded archive is unreadable: %w", err)
	}
	defer zr.Close()
	for _, zf := range zr.File {
		// Only the base name is used: archive paths never reach the filesystem.
		if zf.FileInfo().IsDir() || !strings.EqualFold(path.Base(zf.Name), binName) {
			continue
		}
		rc, err := zf.Open()
		if err != nil {
			return "", err
		}
		defer rc.Close()
		out, err := os.CreateTemp(dir, ".extract-*")
		if err != nil {
			return "", err
		}
		n, err := io.Copy(out, io.LimitReader(rc, maxFfmpegBinBytes+1))
		closeErr := out.Close()
		if err == nil {
			err = closeErr
		}
		if err == nil && n > maxFfmpegBinBytes {
			err = errors.New("archived program is unexpectedly large")
		}
		if err != nil {
			os.Remove(out.Name())
			return "", err
		}
		return out.Name(), nil
	}
	return "", fmt.Errorf("%s not found in the downloaded archive", binName)
}

// Install downloads a static ffmpeg build, verifies the archive's SHA-256, extracts the binary and
// atomically replaces the managed copy.
func (f *Ffmpeg) Install(ctx context.Context) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	final := f.ManagedPath()
	if final == "" {
		return "", errors.New("no data folder for SideKick")
	}
	if isExecutable(final) {
		return final, nil
	}
	zipURL, sum, version, err := f.source(ctx)
	if err != nil {
		return "", err
	}
	zipPath, err := f.downloadVerified(ctx, zipURL, sum, f.Dir, maxFfmpegZipBytes)
	if err != nil {
		return "", fmt.Errorf("ffmpeg: %w", err)
	}
	defer os.Remove(zipPath)
	bin, err := ExtractBinary(zipPath, f.binName(), f.Dir)
	if err != nil {
		return "", err
	}
	if err := placeExecutable(bin, final); err != nil {
		os.Remove(bin)
		return "", err
	}
	_ = os.WriteFile(final+".version", []byte(version+"\n"), 0o644)
	f.version = version
	return final, nil
}
