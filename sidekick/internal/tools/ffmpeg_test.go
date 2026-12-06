package tools

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func makeZip(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte(body))
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func sha(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// fakeRiedl mimics ffmpeg.martin-riedl.de: a "latest" redirect to a versioned build folder.
func fakeRiedl(t *testing.T, zipBody []byte, sum string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect/latest/macos/arm64/release/ffmpeg.zip":
			http.Redirect(w, r, "/download/macos/arm64/1795207104_9.1/ffmpeg.zip", http.StatusTemporaryRedirect)
		case "/download/macos/arm64/1795207104_9.1/ffmpeg.zip":
			_, _ = w.Write(zipBody)
		case "/download/macos/arm64/1795207104_9.1/ffmpeg.zip.sha256":
			fmt.Fprintf(w, "%s  ffmpeg.zip\n", sum)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestFfmpegInstallMac(t *testing.T) {
	body := makeZip(t, map[string]string{"ffmpeg": "#!/bin/sh\necho ffmpeg\n"})
	srv := fakeRiedl(t, body, sha(body))
	f := &Ffmpeg{fetcher: fetcher{Client: srv.Client(), allowHTTP: true}, Dir: t.TempDir(), RiedlBase: srv.URL, GOOS: "darwin", GOARCH: "arm64"}
	p, err := f.Install(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(p); !strings.Contains(string(got), "echo ffmpeg") || !isExecutable(p) {
		t.Fatalf("bad install: %q", got)
	}
	if f.Version() != "9.1" {
		t.Fatalf("version %q", f.Version())
	}
	// Only the binary (and its version note) is left: the archive is removed.
	entries, _ := os.ReadDir(f.Dir)
	if len(entries) != 2 {
		t.Fatalf("unexpected leftovers: %v", entries)
	}
}

func TestFfmpegRejectsBadChecksum(t *testing.T) {
	body := makeZip(t, map[string]string{"ffmpeg": "x"})
	srv := fakeRiedl(t, body, strings.Repeat("0", 64))
	f := &Ffmpeg{fetcher: fetcher{Client: srv.Client(), allowHTTP: true}, Dir: t.TempDir(), RiedlBase: srv.URL, GOOS: "darwin", GOARCH: "arm64"}
	if _, err := f.Install(context.Background()); err == nil || !strings.Contains(err.Error(), "checksum") {
		t.Fatalf("expected checksum failure, got %v", err)
	}
	if entries, _ := os.ReadDir(f.Dir); len(entries) != 0 {
		t.Fatalf("a failed install must leave nothing behind: %v", entries)
	}
}

func TestFfmpegInstallWindows(t *testing.T) {
	body := makeZip(t, map[string]string{
		"ffmpeg-master-latest-win64-gpl/bin/ffprobe.exe": "probe",
		"ffmpeg-master-latest-win64-gpl/bin/ffmpeg.exe":  "MZ-ffmpeg",
	})
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest":
			fmt.Fprintf(w, `{"tag_name":"latest","assets":[{"name":"ffmpeg-master-latest-win64-gpl.zip","browser_download_url":"%[1]s/zip"},{"name":"checksums.sha256","browser_download_url":"%[1]s/sums"}]}`, srv.URL)
		case "/sums":
			fmt.Fprintf(w, "%s  ffmpeg-master-latest-win64-gpl.zip\n", sha(body))
		case "/zip":
			_, _ = w.Write(body)
		}
	}))
	defer srv.Close()
	f := &Ffmpeg{fetcher: fetcher{Client: srv.Client(), allowHTTP: true}, Dir: t.TempDir(), WindowsAPI: srv.URL + "/latest", GOOS: "windows", GOARCH: "amd64"}
	p, err := f.Install(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(p) != "ffmpeg.exe" {
		t.Fatalf("path %s", p)
	}
	if got, _ := os.ReadFile(p); string(got) != "MZ-ffmpeg" {
		t.Fatalf("extracted the wrong file: %q", got)
	}
}

func TestExtractBinaryIgnoresArchivePaths(t *testing.T) {
	dir := t.TempDir()
	zipPath := filepath.Join(dir, "a.zip")
	_ = os.WriteFile(zipPath, makeZip(t, map[string]string{"../../evil/ffmpeg": "payload"}), 0o644)
	out := filepath.Join(dir, "out")
	_ = os.Mkdir(out, 0o755)
	p, err := ExtractBinary(zipPath, "ffmpeg", out)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(p) != out {
		t.Fatalf("extracted outside the target folder: %s", p)
	}
}

func TestFirstSHA256Formats(t *testing.T) {
	unix := "4b2f5edd2639b7470f034238b321d7002d8dfb4726d8558f52c17afac370eb2c  deno-x86_64-apple-darwin.zip\n"
	win := "\r\nAlgorithm : SHA256\r\nHash      : CBA84B26E0DF5AE7F74FC66B86A95B866872A86292EBD84FA1E959927EDD93BF\r\nPath      : C:\\a\\deno.zip\r\n"
	if got, ok := FirstSHA256(unix); !ok || got != "4b2f5edd2639b7470f034238b321d7002d8dfb4726d8558f52c17afac370eb2c" {
		t.Fatalf("unix: %q %v", got, ok)
	}
	if got, ok := FirstSHA256(win); !ok || got != "cba84b26e0df5ae7f74fc66b86a95b866872a86292ebd84fa1e959927edd93bf" {
		t.Fatalf("windows: %q %v", got, ok)
	}
	if DenoAsset("darwin", "arm64") != "deno-aarch64-apple-darwin.zip" || DenoAsset("windows", "amd64") != "deno-x86_64-pc-windows-msvc.zip" || DenoAsset("plan9", "amd64") != "" {
		t.Fatal("wrong Deno asset names")
	}
}
