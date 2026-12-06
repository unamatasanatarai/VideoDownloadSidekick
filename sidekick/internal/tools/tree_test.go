package tools

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type entry struct {
	name, body string
	mode       os.FileMode
}

func zipOf(t *testing.T, entries ...entry) string {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		h := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
		h.SetMode(e.mode)
		w, err := zw.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte(e.body))
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "a.zip")
	if err := os.WriteFile(p, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestExtractTreeKeepsSafeLayout(t *testing.T) {
	z := zipOf(t,
		entry{"yt-dlp_macos", "#!/bin/sh\necho 1\n", 0o755},
		entry{"_internal/lib/real.dylib", "lib", 0o644},
		entry{"_internal/Python", "lib/real.dylib", os.ModeSymlink | 0o777},
	)
	dest := filepath.Join(t.TempDir(), "app")
	if err := ExtractTree(z, dest); err != nil {
		t.Fatal(err)
	}
	if !isExecutable(filepath.Join(dest, "yt-dlp_macos")) {
		t.Fatal("executable bit lost")
	}
	if got, err := os.ReadFile(filepath.Join(dest, "_internal", "Python")); err != nil || string(got) != "lib" {
		t.Fatalf("symlink inside the tree should resolve: %q %v", got, err)
	}
}

func TestExtractTreeRefusesEscapes(t *testing.T) {
	cases := map[string][]entry{
		"dotdot":       {{"../evil", "x", 0o644}},
		"absolute":     {{"/tmp/evil", "x", 0o644}},
		"link outside": {{"lib/link", "../../outside", os.ModeSymlink | 0o777}},
		"link abs":     {{"link", "/etc/passwd", os.ModeSymlink | 0o777}},
		"write via link": {
			{"dir/link", "..", os.ModeSymlink | 0o777},
			{"dir/link", "overwrite", 0o644},
		},
	}
	for name, entries := range cases {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			if err := ExtractTree(zipOf(t, entries...), filepath.Join(root, "app")); err == nil {
				t.Fatal("expected refusal")
			}
			if _, err := os.Stat(filepath.Join(root, "evil")); err == nil {
				t.Fatal("wrote outside the destination")
			}
		})
	}
}

func TestInstallUnpackedBuild(t *testing.T) {
	zipPath := zipOf(t,
		entry{"yt-dlp_macos", "#!/bin/sh\necho 2099.02.02\n", 0o755},
		entry{"_internal/base_library.zip", "x", 0o644},
	)
	body, _ := os.ReadFile(zipPath)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest":
			fmt.Fprintf(w, `{"tag_name":"2099.02.02","assets":[{"name":"yt-dlp_macos.zip","browser_download_url":"%[1]s/zip"},{"name":"yt-dlp_macos","browser_download_url":"%[1]s/onefile"},{"name":"SHA2-256SUMS","browser_download_url":"%[1]s/sums"}]}`, srv.URL)
		case "/sums":
			fmt.Fprintf(w, "%s  yt-dlp_macos.zip\n", sha(body))
		case "/zip":
			_, _ = w.Write(body)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	dir := t.TempDir()
	// A previous one-file install is replaced by the unpacked build.
	_ = os.WriteFile(filepath.Join(dir, "yt-dlp"), []byte("#!/bin/sh\n"), 0o755)
	y := &Ytdlp{fetcher: fetcher{Client: srv.Client(), allowHTTP: true}, Dir: dir, API: srv.URL + "/latest", GOOS: "darwin", GOARCH: "arm64"}
	p, err := y.Install(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if p != filepath.Join(dir, "yt-dlp-app", "yt-dlp_macos") {
		t.Fatalf("path %s", p)
	}
	if got, managed := y.Resolve(); got != p || !managed {
		t.Fatalf("Resolve = %s %v", got, managed)
	}
	if _, err := os.Stat(filepath.Join(dir, "yt-dlp")); err == nil {
		t.Fatal("old one-file copy should be removed")
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".") {
			t.Fatalf("leftover temp entry %s", e.Name())
		}
	}
	if y.Version() != "2099.02.02" {
		t.Fatalf("version %q", y.Version())
	}
}
