package ffmpeg

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const ProtocolWhitelist = "http,https,tls,tcp,crypto"

var (
	ErrPathEscape      = errors.New("output path escapes approved download root")
	ErrInvalidInputURL = errors.New("input URL must be http or https")
	ErrInvalidHeader   = errors.New("invalid request header")
)

// allowedHeaders are the only request headers the addon may ask ffmpeg to send.
var allowedHeaders = map[string]string{
	"referer":    "Referer",
	"origin":     "Origin",
	"user-agent": "User-Agent",
}

// ValidateOutputPath ensures outPath is strictly inside rootDir with no traversal.
func ValidateOutputPath(rootDir, outPath string) (string, error) {
	if rootDir == "" || outPath == "" {
		return "", ErrPathEscape
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", err
	}
	target := filepath.Clean(outPath)
	if !filepath.IsAbs(target) {
		target = filepath.Join(absRoot, target)
	}
	rel, err := filepath.Rel(absRoot, target)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", ErrPathEscape
	}
	return target, nil
}

// Options describes one ffmpeg job.
type Options struct {
	InputURL   string
	AudioURL   string
	OutputPath string
	CopyOnly   bool
	AudioOnly  bool
	Headers    map[string]string
}

func validateURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ErrInvalidInputURL
	}
	return nil
}

// headerBlock renders allowed headers as ffmpeg's CRLF-separated -headers value.
func headerBlock(h map[string]string) (string, error) {
	var b strings.Builder
	for k, v := range h {
		name, ok := allowedHeaders[strings.ToLower(k)]
		if !ok {
			continue
		}
		if strings.ContainsAny(v, "\r\n") || len(v) > 2048 {
			return "", ErrInvalidHeader
		}
		b.WriteString(name + ": " + v + "\r\n")
	}
	return b.String(), nil
}

func inputArgs(rawURL, headers string) []string {
	args := []string{"-protocol_whitelist", ProtocolWhitelist}
	if headers != "" {
		args = append(args, "-headers", headers)
	}
	return append(args, "-i", rawURL)
}

// BuildArgs constructs an argv slice for ffmpeg without shell interpolation.
func BuildArgs(o Options) ([]string, error) {
	if err := validateURL(o.InputURL); err != nil {
		return nil, err
	}
	if o.AudioURL != "" {
		if err := validateURL(o.AudioURL); err != nil {
			return nil, err
		}
	}
	headers, err := headerBlock(o.Headers)
	if err != nil {
		return nil, err
	}
	args := []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-y"}
	args = append(args, inputArgs(o.InputURL, headers)...)
	if o.AudioURL != "" && !o.AudioOnly {
		args = append(args, inputArgs(o.AudioURL, headers)...)
		args = append(args, "-map", "0:v:0", "-map", "1:a:0")
	} else if o.AudioOnly {
		args = append(args, "-vn")
	}
	if o.CopyOnly {
		args = append(args, "-c", "copy")
	}
	lower := strings.ToLower(o.OutputPath)
	if strings.HasSuffix(lower, ".mp4") || strings.HasSuffix(lower, ".m4a") || strings.HasSuffix(lower, ".mov") {
		args = append(args, "-movflags", "+faststart")
	}
	args = append(args, "-progress", "pipe:1", "-nostats", o.OutputPath)
	return args, nil
}

func DetectVersion(bin string) (string, string, error) {
	path, err := exec.LookPath(bin)
	if err != nil {
		return "", "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, path, "-version").Output()
	if err != nil {
		return "", path, err
	}
	firstLine := strings.SplitN(string(out), "\n", 2)[0]
	return strings.TrimSpace(firstLine), path, nil
}

// Progress is one parsed `-progress` block.
type Progress struct {
	OutTimeMs int64 // microseconds, despite the name (ffmpeg quirk)
	TotalSize int64
	Done      bool
}

// ParseProgress reads ffmpeg `-progress` key=value output and calls fn at each block end.
func ParseProgress(r io.Reader, fn func(Progress)) {
	sc := bufio.NewScanner(r)
	var p Progress
	for sc.Scan() {
		k, v, ok := strings.Cut(strings.TrimSpace(sc.Text()), "=")
		if !ok {
			continue
		}
		switch k {
		case "out_time_us", "out_time_ms":
			if n, err := strconv.ParseInt(v, 10, 64); err == nil && n >= 0 {
				p.OutTimeMs = n
			}
		case "total_size":
			if n, err := strconv.ParseInt(v, 10, 64); err == nil && n >= 0 {
				p.TotalSize = n
			}
		case "progress":
			p.Done = v == "end"
			fn(p)
		}
	}
}

// tailBuffer keeps the last N bytes written to it (ffmpeg's stderr, for error messages).
type tailBuffer struct {
	buf []byte
	max int
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.buf = append(t.buf, p...)
	if len(t.buf) > t.max {
		t.buf = t.buf[len(t.buf)-t.max:]
	}
	return len(p), nil
}

// Run executes ffmpeg with args (and env, if not nil), reporting progress until it exits or ctx
// is cancelled.
func Run(ctx context.Context, bin string, args, env []string, onProgress func(Progress)) error {
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = env
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr := &tailBuffer{max: 2048}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	ParseProgress(stdout, onProgress)
	err = cmd.Wait()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		msg := strings.TrimSpace(string(stderr.buf))
		if msg == "" {
			return err
		}
		lines := strings.Split(msg, "\n")
		return fmt.Errorf("ffmpeg: %s", strings.TrimSpace(lines[len(lines)-1]))
	}
	return nil
}
