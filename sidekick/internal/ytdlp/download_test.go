package ytdlp

import (
	"slices"
	"strings"
	"testing"
)

func TestDownloadArgsRejectsUnsafeInput(t *testing.T) {
	base := DownloadOptions{PageURL: "https://www.youtube.com/watch?v=x", Format: "137+140", OutputBase: "/tmp/out"}
	if _, err := DownloadArgs(base); err != nil {
		t.Fatalf("valid options rejected: %v", err)
	}
	for _, bad := range []DownloadOptions{
		{PageURL: "file:///etc/passwd", Format: "18", OutputBase: "/tmp/out"},
		{PageURL: base.PageURL, Format: "bestvideo[height<=?1080]", OutputBase: "/tmp/out"},
		{PageURL: base.PageURL, Format: "18 --exec x", OutputBase: "/tmp/out"},
		{PageURL: base.PageURL, Format: "18", OutputBase: "relative/out"},
	} {
		if _, err := DownloadArgs(bad); err == nil {
			t.Errorf("accepted unsafe options %+v", bad)
		}
	}
}

func TestDownloadArgsEscapesTemplateAndEndsOptions(t *testing.T) {
	args, err := DownloadArgs(DownloadOptions{PageURL: "https://v.example/-x", Format: "22", OutputBase: "/tmp/100% real", Container: "mp4"})
	if err != nil {
		t.Fatal(err)
	}
	i := slices.Index(args, "-o")
	if i < 0 || args[i+1] != "/tmp/100%% real.%(ext)s" {
		t.Fatalf("output template not escaped: %v", args)
	}
	if args[len(args)-2] != "--" || args[len(args)-1] != "https://v.example/-x" {
		t.Fatalf("URL must follow --: %v", args)
	}
}

func TestParseDownloadOutputSumsParts(t *testing.T) {
	out := strings.Join([]string{
		`[youtube] x: Downloading webpage`,
		progressPrefix + `{"status":"downloading","filename":"/tmp/a.f137.mp4","downloaded_bytes":50,"total_bytes":100,"speed":10}`,
		progressPrefix + `{"status":"finished","filename":"/tmp/a.f137.mp4","downloaded_bytes":100,"total_bytes":100}`,
		progressPrefix + `{"status":"downloading","filename":"/tmp/a.f140.m4a","downloaded_bytes":5,"total_bytes_estimate":20}`,
		pathPrefix + `/tmp/a.mp4`,
	}, "\n")
	var last DownloadProgress
	path := parseDownloadOutput(strings.NewReader(out), func(p DownloadProgress) { last = p })
	if path != "/tmp/a.mp4" {
		t.Fatalf("path = %q", path)
	}
	if last.Bytes != 105 || last.Total != 120 {
		t.Fatalf("progress = %+v", last)
	}
}
