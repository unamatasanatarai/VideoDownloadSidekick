package ytdlp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

const progressPrefix = "SIDEKICK_PROGRESS "
const pathPrefix = "SIDEKICK_PATH "

// formatSpecRe allows yt-dlp format ids joined by "+" (video+audio) and "/" (fallbacks) only:
// never a full selector expression from the add-on.
var formatSpecRe = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}([+/][A-Za-z0-9_.-]{1,64}){0,3}$`)

// DownloadOptions describes one yt-dlp download.
type DownloadOptions struct {
	Bin, Deno, Ffmpeg string
	PageURL           string
	Format            string // e.g. "137+140"
	// OutputBase is the absolute output path without extension; yt-dlp adds the real one.
	OutputBase string
	// Container is "mp4" or "mkv" for merged / remuxed video; "" keeps what yt-dlp produces.
	Container string
	Env       []string
}

// DownloadProgress sums every file yt-dlp fetches for the job (video and audio parts).
type DownloadProgress struct {
	Bytes, Total int64
	SpeedBps     float64
	EtaS         float64
	Merging      bool
}

type rawProgress struct {
	Status             string   `json:"status"`
	Filename           string   `json:"filename"`
	TmpFilename        string   `json:"tmpfilename"`
	DownloadedBytes    *float64 `json:"downloaded_bytes"`
	TotalBytes         *float64 `json:"total_bytes"`
	TotalBytesEstimate *float64 `json:"total_bytes_estimate"`
	Speed              *float64 `json:"speed"`
	Eta                *float64 `json:"eta"`
}

func f64(p *float64) float64 {
	if p == nil {
		return 0
	}
	return *p
}

// DownloadArgs builds yt-dlp's command line. Exported for tests.
func DownloadArgs(o DownloadOptions) ([]string, error) {
	u, err := url.Parse(o.PageURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, ErrInvalidURL
	}
	if !formatSpecRe.MatchString(o.Format) {
		return nil, fmt.Errorf("invalid yt-dlp format %q", o.Format)
	}
	if !filepath.IsAbs(o.OutputBase) {
		return nil, errors.New("output path must be absolute")
	}
	// "%" starts a yt-dlp template field: escape it so the name is taken literally.
	tmpl := strings.ReplaceAll(o.OutputBase, "%", "%%") + ".%(ext)s"
	args := []string{
		"--no-playlist", "--no-warnings", "--no-mtime", "--no-part",
		"--newline", "--progress",
		"--progress-template", "download:" + progressPrefix + "%(progress)j",
		"--print", "after_move:" + pathPrefix + "%(filepath)s",
		"-f", o.Format,
		"-o", tmpl,
	}
	if o.Ffmpeg != "" {
		args = append(args, "--ffmpeg-location", o.Ffmpeg)
	}
	switch o.Container {
	case "mp4":
		args = append(args, "--merge-output-format", "mp4/mkv", "--remux-video", "webm>mkv/mp4")
	case "mkv":
		args = append(args, "--merge-output-format", "mkv", "--remux-video", "mkv")
	}
	if o.Deno != "" {
		args = append(args, "--js-runtimes", "deno:"+o.Deno)
	}
	return append(args, "--", o.PageURL), nil
}

// Download runs yt-dlp and returns the final file's path.
func Download(ctx context.Context, o DownloadOptions, onProgress func(DownloadProgress)) (string, error) {
	args, err := DownloadArgs(o)
	if err != nil {
		return "", err
	}
	cmd := exec.CommandContext(ctx, o.Bin, args...)
	if o.Env != nil {
		cmd.Env = o.Env
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	var stderr tail
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return "", errors.New("yt-dlp is not installed")
		}
		return "", err
	}
	finalPath := parseDownloadOutput(stdout, onProgress)
	if err := cmd.Wait(); err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if msg := stderr.String(); msg != "" {
			return "", errors.New(msg)
		}
		return "", err
	}
	if finalPath == "" {
		return "", errors.New("yt-dlp finished without reporting the file it wrote")
	}
	return finalPath, nil
}

// parseDownloadOutput reads yt-dlp's stdout: progress JSON lines and the final path line.
func parseDownloadOutput(r io.Reader, onProgress func(DownloadProgress)) string {
	type part struct{ done, total int64 }
	parts := map[string]*part{}
	order := []string{}
	finalPath := ""
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		line := sc.Text()
		if p, ok := strings.CutPrefix(line, pathPrefix); ok {
			finalPath = strings.TrimSpace(p)
			continue
		}
		js, ok := strings.CutPrefix(line, progressPrefix)
		if !ok || onProgress == nil {
			continue
		}
		var rp rawProgress
		if json.Unmarshal([]byte(js), &rp) != nil {
			continue
		}
		key := rp.Filename
		if key == "" {
			key = rp.TmpFilename
		}
		pt := parts[key]
		if pt == nil {
			pt = &part{}
			parts[key] = pt
			order = append(order, key)
		}
		pt.done = int64(f64(rp.DownloadedBytes))
		if t := f64(rp.TotalBytes); t > 0 {
			pt.total = int64(t)
		} else if t := f64(rp.TotalBytesEstimate); t > 0 {
			pt.total = int64(t)
		}
		if rp.Status == "finished" && pt.total == 0 {
			pt.total = pt.done
		}
		var sum DownloadProgress
		for _, k := range order {
			sum.Bytes += parts[k].done
			sum.Total += parts[k].total
		}
		sum.SpeedBps = f64(rp.Speed)
		sum.EtaS = f64(rp.Eta)
		onProgress(sum)
	}
	return finalPath
}

// tail keeps the last 300 bytes written to it (yt-dlp's error message is at the end).
type tail struct {
	mu  sync.Mutex
	buf []byte
}

func (t *tail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > 300 {
		t.buf = t.buf[len(t.buf)-300:]
	}
	return len(p), nil
}

func (t *tail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(string(t.buf))
}
