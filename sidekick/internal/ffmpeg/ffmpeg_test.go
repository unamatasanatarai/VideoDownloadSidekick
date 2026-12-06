package ffmpeg

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestValidateOutputPath(t *testing.T) {
	root := t.TempDir()
	okPath, err := ValidateOutputPath(root, "sub/video.mp4")
	if err != nil {
		t.Fatalf("expected valid path, got %v", err)
	}
	if okPath != filepath.Join(root, "sub", "video.mp4") {
		t.Fatalf("unexpected path: %s", okPath)
	}
	if _, err := ValidateOutputPath(root, "..hidden.mp4"); err != nil {
		t.Fatalf("a name starting with dots is not traversal: %v", err)
	}
	for _, bad := range []string{"../../etc/passwd", "/tmp/outside.mp4", ".", "sub/../../x.mp4"} {
		if _, err := ValidateOutputPath(root, bad); err != ErrPathEscape {
			t.Fatalf("expected ErrPathEscape for %q, got %v", bad, err)
		}
	}
}

func TestBuildArgs(t *testing.T) {
	args, err := BuildArgs(Options{InputURL: "https://example.com/video.m3u8", OutputPath: "/tmp/out.mp4", CopyOnly: true})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if !slices.Contains(args, "-protocol_whitelist") || !slices.Contains(args, ProtocolWhitelist) {
		t.Fatalf("missing -protocol_whitelist in args: %v", args)
	}
	if !slices.Contains(args, "-nostdin") {
		t.Fatalf("ffmpeg must never read stdin (native messaging channel): %v", args)
	}
	if _, err := BuildArgs(Options{InputURL: "file:///etc/passwd", OutputPath: "/tmp/out.mp4"}); err != ErrInvalidInputURL {
		t.Fatalf("expected ErrInvalidInputURL for file://, got %v", err)
	}
	if _, err := BuildArgs(Options{InputURL: "https://a/v", AudioURL: "concat:x", OutputPath: "/tmp/o.mp4"}); err != ErrInvalidInputURL {
		t.Fatalf("expected ErrInvalidInputURL for audio, got %v", err)
	}
}

func TestBuildArgsMuxAndHeaders(t *testing.T) {
	args, err := BuildArgs(Options{
		InputURL:   "https://cdn.example.com/v.mp4",
		AudioURL:   "https://cdn.example.com/a.m4a",
		OutputPath: "/tmp/o.mp4",
		CopyOnly:   true,
		Headers:    map[string]string{"Referer": "https://site.example/", "Cookie": "secret=1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(args, "\x00")
	if strings.Count(joined, "-protocol_whitelist") != 2 || strings.Count(joined, "-headers") != 2 {
		t.Fatalf("each input needs its own whitelist and headers: %v", args)
	}
	if strings.Contains(joined, "Cookie") {
		t.Fatalf("non-allowlisted header passed through: %v", args)
	}
	if !strings.Contains(joined, "Referer: https://site.example/\r\n") {
		t.Fatalf("referer missing: %v", args)
	}
	if !slices.Contains(args, "1:a:0") {
		t.Fatalf("audio stream not mapped: %v", args)
	}
	if _, err := BuildArgs(Options{InputURL: "https://a/v", OutputPath: "/tmp/o.mp4", Headers: map[string]string{"Referer": "x\r\nEvil: 1"}}); err != ErrInvalidHeader {
		t.Fatalf("expected header injection rejection, got %v", err)
	}
}

func TestParseProgress(t *testing.T) {
	input := "out_time_us=1500000\ntotal_size=2048\nprogress=continue\nout_time_us=3000000\ntotal_size=4096\nprogress=end\n"
	var got []Progress
	ParseProgress(strings.NewReader(input), func(p Progress) { got = append(got, p) })
	if len(got) != 2 || got[0].OutTimeMs != 1500000 || got[1].TotalSize != 4096 || !got[1].Done {
		t.Fatalf("unexpected progress: %+v", got)
	}
}
