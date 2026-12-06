package tools

import (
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

func TestAssetCandidates(t *testing.T) {
	cases := map[[2]string]string{
		{"darwin", "arm64"}:  "yt-dlp_macos.zip",
		{"darwin", "amd64"}:  "yt-dlp_macos.zip",
		{"linux", "amd64"}:   "yt-dlp_linux",
		{"linux", "arm64"}:   "yt-dlp_linux_aarch64",
		{"windows", "amd64"}: "yt-dlp_win.zip",
	}
	for in, want := range cases {
		if got := AssetCandidates(in[0], in[1]); len(got) == 0 || got[0] != want {
			t.Fatalf("%v: got %v, want %s first", in, got, want)
		}
	}
	if AssetCandidates("plan9", "amd64") != nil {
		t.Fatal("unsupported platforms must have no candidates")
	}
}

func TestParseSums(t *testing.T) {
	sum := strings.Repeat("ab", 32)
	list := "0000  other\n" + sum + "  yt-dlp_macos\n" + strings.Repeat("cd", 32) + "  yt-dlp_macos.zip\n"
	if got, ok := ParseSums(strings.NewReader(list), "yt-dlp_macos"); !ok || got != sum {
		t.Fatalf("got %q %v", got, ok)
	}
	if _, ok := ParseSums(strings.NewReader(list), "yt-dlp_linux"); ok {
		t.Fatal("missing asset must not match")
	}
}

// fakeRelease serves a GitHub-like release whose checksum list may lie.
func fakeRelease(t *testing.T, body []byte, sum string) *httptest.Server {
	t.Helper()
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest":
			fmt.Fprintf(w, `{"tag_name":"2099.01.01","assets":[{"name":"yt-dlp_macos","browser_download_url":"%[1]s/bin"},{"name":"SHA2-256SUMS","browser_download_url":"%[1]s/sums"}]}`, srv.URL)
		case "/sums":
			fmt.Fprintf(w, "%s  yt-dlp_macos\n", sum)
		case "/bin":
			_, _ = w.Write(body)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestInstallVerifiesChecksum(t *testing.T) {
	body := []byte("#!/bin/sh\necho 2099.01.01\n")
	h := sha256.Sum256(body)

	good := fakeRelease(t, body, hex.EncodeToString(h[:]))
	y := &Ytdlp{Dir: t.TempDir(), API: good.URL + "/latest", fetcher: fetcher{Client: good.Client(), allowHTTP: true}, GOOS: "darwin", GOARCH: "arm64"}
	path, err := y.Install(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != string(body) || !isExecutable(path) {
		t.Fatalf("installed file wrong: %q", got)
	}
	if p, managed := y.Resolve(); p != path || !managed {
		t.Fatalf("Resolve = %s %v", p, managed)
	}
	if y.Version() != "2099.01.01" {
		t.Fatalf("version %q", y.Version())
	}

	bad := fakeRelease(t, body, strings.Repeat("00", 32))
	y2 := &Ytdlp{Dir: t.TempDir(), API: bad.URL + "/latest", fetcher: fetcher{Client: bad.Client(), allowHTTP: true}, GOOS: "darwin", GOARCH: "arm64"}
	if _, err := y2.Install(context.Background()); err == nil || !strings.Contains(err.Error(), "checksum") {
		t.Fatalf("expected checksum failure, got %v", err)
	}
	if entries, _ := os.ReadDir(y2.Dir); len(entries) != 0 {
		t.Fatalf("a failed install must leave nothing behind: %v", entries)
	}
}

func TestAppDirIsTheAppFolder(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", "")
	t.Setenv("LOCALAPPDATA", home)
	dir, err := AppDir()
	if err != nil {
		t.Fatal(err)
	}
	data, _ := DataDir()
	if filepath.Dir(data) != dir || !strings.EqualFold(filepath.Base(dir), "VideoSidekick") {
		t.Fatalf("AppDir = %q (data %q)", dir, data)
	}
	if !strings.HasPrefix(dir, home) {
		t.Fatalf("AppDir %q is outside the home folder %q", dir, home)
	}
}
