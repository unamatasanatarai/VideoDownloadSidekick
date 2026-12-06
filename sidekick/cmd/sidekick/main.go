package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"videodownload.sidekick/internal/ffmpeg"
	"videodownload.sidekick/internal/installer"
	"videodownload.sidekick/internal/nm"
	"videodownload.sidekick/internal/picker"
	"videodownload.sidekick/internal/tools"
	"videodownload.sidekick/internal/ytdlp"
)

const (
	ProtocolVersion  = 1
	MinAddonProtocol = 1
	progressInterval = 250 * time.Millisecond // <= 4 events/s per job (SPEC 6.4.3)
)

// AppVersion is stamped from the repository's VERSION file by release builds
// (-ldflags "-X main.AppVersion=..."); local builds report "dev".
var AppVersion = "dev"

type Request struct {
	ID         string            `json:"id"`
	Cmd        string            `json:"cmd"`
	URL        string            `json:"url,omitempty"`
	AudioURL   string            `json:"audioUrl,omitempty"`
	RootDir    string            `json:"rootDir,omitempty"`
	OutputPath string            `json:"outputPath,omitempty"`
	Prompt     string            `json:"prompt,omitempty"`
	Target     string            `json:"target,omitempty"`
	Mode       string            `json:"mode,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"`
	// ytdlp_download: yt-dlp format ids ("137+140") and the wanted container ("mp4", "mkv", "").
	Format    string `json:"format,omitempty"`
	Container string `json:"container,omitempty"`
}

type server struct {
	codec     *nm.Codec
	ytdlp     *tools.Ytdlp
	ffmpegMgr *tools.Ffmpeg
	deno      *tools.Deno

	toolsMu     sync.Mutex
	ffmpeg      string // path in use; "" until found or set up
	ffmpegSetup string // "", "installing" or "failed: <reason>"
	ctx         context.Context
	mu          sync.Mutex
	jobs        map[string]context.CancelFunc
	wg          sync.WaitGroup
}

func fail(id string, err error) map[string]any {
	return map[string]any{"id": id, "ok": false, "error": err.Error()}
}

func defaultRoot(req Request) string {
	if req.RootDir != "" {
		return req.RootDir
	}
	if home, err := os.UserHomeDir(); err == nil {
		return filepath.Join(home, "Downloads")
	}
	return ""
}

// uniquePath mirrors the browser's "uniquify" conflict action.
// uniqueBase returns base, or "base (n)", such that no file "base.<any extension>" exists: yt-dlp
// chooses the extension itself and would otherwise reuse an earlier download.
func uniqueBase(base string) string {
	taken := func(b string) bool {
		matches, _ := filepath.Glob(globEscape(b) + ".*")
		return len(matches) > 0
	}
	if !taken(base) {
		return base
	}
	for i := 1; i < 1000; i++ {
		if candidate := fmt.Sprintf("%s (%d)", base, i); !taken(candidate) {
			return candidate
		}
	}
	return base
}

// globEscape makes s match literally. Character classes work on every OS (on Windows "\\" is a
// path separator, not an escape).
func globEscape(s string) string {
	return strings.NewReplacer("*", "[*]", "?", "[?]", "[", "[[]").Replace(s)
}

func uniquePath(p string) string {
	if _, err := os.Stat(p); errors.Is(err, os.ErrNotExist) {
		return p
	}
	ext := filepath.Ext(p)
	base := strings.TrimSuffix(p, ext)
	for i := 1; i < 1000; i++ {
		candidate := fmt.Sprintf("%s (%d)%s", base, i, ext)
		if _, err := os.Stat(candidate); errors.Is(err, os.ErrNotExist) {
			return candidate
		}
	}
	return p
}

func (s *server) ffmpegPath() string {
	s.toolsMu.Lock()
	defer s.toolsMu.Unlock()
	return s.ffmpeg
}

// ffmpegInfo is the "ffmpeg" (only once usable) and "ffmpegSetup" part of info/tools messages.
func (s *server) ffmpegInfo() map[string]any {
	s.toolsMu.Lock()
	path, setup := s.ffmpeg, s.ffmpegSetup
	s.toolsMu.Unlock()
	out := map[string]any{}
	if path != "" {
		if ver, _, err := ffmpeg.DetectVersion(path); err == nil {
			out["ffmpeg"] = map[string]any{"version": ver, "path": path, "managed": path == s.ffmpegMgr.ManagedPath()}
		}
	}
	if setup != "" {
		out["ffmpegSetup"] = setup
	}
	return out
}

// sendTools tells the extension what changed after a background setup finished.
func (s *server) sendTools() {
	if s.ctx.Err() != nil {
		return
	}
	msg := map[string]any{"event": "tools", "ytdlp": s.ytdlpInfo()}
	for k, v := range s.ffmpegInfo() {
		msg[k] = v
	}
	_ = s.codec.WriteMessage(msg)
}

func (s *server) background(fn func(ctx context.Context)) {
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		ctx, cancel := context.WithTimeout(s.ctx, 20*time.Minute)
		defer cancel()
		fn(ctx)
	}()
}

// setupTools makes ffmpeg, yt-dlp and Deno (yt-dlp's JavaScript runtime) available without the
// user installing anything: what is missing is downloaded in the background, in parallel.
func (s *server) setupTools() {
	if p, _ := s.ffmpegMgr.Resolve(); p != "" {
		s.ffmpeg = p
	} else if !s.ffmpegMgr.Supported() {
		s.ffmpegSetup = "failed: no ready-made ffmpeg for this system"
	} else {
		s.ffmpegSetup = "installing"
		s.background(func(ctx context.Context) {
			p, err := s.ffmpegMgr.Install(ctx)
			s.toolsMu.Lock()
			if err != nil {
				s.ffmpegSetup = "failed: " + err.Error()
			} else {
				s.ffmpeg, s.ffmpegSetup = p, ""
			}
			s.toolsMu.Unlock()
			s.sendTools()
		})
	}
	// The managed yt-dlp is preferred even over a user install: old versions stop working.
	if _, managed := s.ytdlp.Resolve(); !managed {
		s.background(func(ctx context.Context) {
			if _, err := s.ytdlp.Install(ctx); err == nil {
				s.sendTools()
			}
		})
	}
	if s.deno.Resolve() == "" {
		s.background(func(ctx context.Context) { _, _ = s.deno.Install(ctx) })
	}
}

// ytdlpInfo describes the yt-dlp that will be used. It never runs yt-dlp (a one-file build can
// take seconds to start) so "info" always answers quickly. yt-dlp is always available: the
// Sidekick downloads its own copy on first use if needed.
func (s *server) ytdlpInfo() map[string]any {
	path, managed := s.ytdlp.Resolve()
	info := map[string]any{"managed": managed, "installed": path != ""}
	if managed {
		info["version"] = s.ytdlp.Version()
	}
	return info
}

// ytdlpTools returns the yt-dlp to run (installing Sidekick's own copy on first use) and the
// JavaScript runtime YouTube needs ("" if it can't be set up; other sites work without it).
func (s *server) ytdlpTools(ctx context.Context) (bin string, managed bool, deno string, err error) {
	bin, managed = s.ytdlp.Resolve()
	if !managed {
		// First use (or the background setup is still running): get the current yt-dlp. A user
		// install is only the fallback when that download is impossible.
		if fresh, ierr := s.ytdlp.Install(ctx); ierr == nil {
			bin, managed = fresh, true
		} else if bin == "" {
			return "", false, "", fmt.Errorf("couldn't set up yt-dlp: %w", ierr)
		}
	}
	deno = s.deno.Resolve()
	if deno == "" {
		deno, _ = s.deno.Install(ctx)
	}
	return bin, managed, deno, nil
}

// retryWithFreshYtdlp runs fn, and once more with a freshly installed yt-dlp if it failed: sites
// change and old yt-dlp versions stop working. Skipped when the failing copy is brand new.
func (s *server) retryWithFreshYtdlp(ctx context.Context, bin string, managed bool, fn func(bin string) error) error {
	err := fn(bin)
	if err != nil && ctx.Err() == nil && !errors.Is(err, ytdlp.ErrInvalidURL) {
		if age, _ := s.ytdlp.Age(); !managed || age > time.Hour {
			if fresh, ierr := s.ytdlp.Install(ctx); ierr == nil {
				err = fn(fresh)
			}
		}
	}
	if age, ok := s.ytdlp.Age(); ok && age > tools.RefreshAfter {
		s.background(func(ctx context.Context) { _, _ = s.ytdlp.Install(ctx) })
	}
	return err
}

// extract runs yt-dlp, installing or refreshing Sidekick's own copy when needed.
func (s *server) extract(ctx context.Context, pageURL string) (*ytdlp.NormalizedMediaGroup, error) {
	bin, managed, deno, err := s.ytdlpTools(ctx)
	if err != nil {
		return nil, err
	}
	var group *ytdlp.NormalizedMediaGroup
	err = s.retryWithFreshYtdlp(ctx, bin, managed, func(bin string) error {
		var e error
		group, e = ytdlp.Extract(ctx, bin, deno, pageURL)
		return e
	})
	return group, err
}

// ytdlpDownload lets yt-dlp fetch and merge the chosen formats itself: it knows each site's
// throttling and signature rules, and its URLs never have to leave Sidekick.
func (s *server) ytdlpDownload(ctx context.Context, req Request) map[string]any {
	outPath, err := ffmpeg.ValidateOutputPath(defaultRoot(req), req.OutputPath)
	if err != nil {
		return fail(req.ID, err)
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return fail(req.ID, err)
	}
	base := uniqueBase(strings.TrimSuffix(outPath, filepath.Ext(outPath)))
	bin, managed, deno, err := s.ytdlpTools(ctx)
	if err != nil {
		return fail(req.ID, err)
	}
	start := time.Now()
	var last time.Time
	var finalPath string
	err = s.retryWithFreshYtdlp(ctx, bin, managed, func(bin string) error {
		var e error
		finalPath, e = ytdlp.Download(ctx, ytdlp.DownloadOptions{
			Bin: bin, Deno: deno, Ffmpeg: s.ffmpegPath(),
			PageURL: req.URL, Format: req.Format, OutputBase: base, Container: req.Container,
			Env: tools.ToolEnv(),
		}, func(p ytdlp.DownloadProgress) {
			now := time.Now()
			if now.Sub(last) < progressInterval {
				return
			}
			last = now
			speed := int64(p.SpeedBps)
			if speed == 0 {
				if el := now.Sub(start).Seconds(); el > 0 {
					speed = int64(float64(p.Bytes) / el)
				}
			}
			_ = s.codec.WriteMessage(map[string]any{
				"id": req.ID, "event": "progress",
				"bytes": p.Bytes, "total_bytes": p.Total, "speed_bps": speed, "eta_s": p.EtaS,
			})
		})
		return e
	})
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return fail(req.ID, errors.New("aborted"))
		}
		return fail(req.ID, err)
	}
	return map[string]any{"id": req.ID, "ok": true, "outputPath": finalPath}
}

func (s *server) info(req Request) map[string]any {
	resp := map[string]any{
		"id":               req.ID,
		"ok":               true,
		"protocol":         ProtocolVersion,
		"minAddonProtocol": MinAddonProtocol,
		"name":             installer.HostID,
		"version":          AppVersion,
		"target":           map[string]string{"os": runtime.GOOS, "arch": runtime.GOARCH},
	}
	for k, v := range s.ffmpegInfo() {
		resp[k] = v
	}
	resp["ytdlp"] = s.ytdlpInfo()
	return resp
}

func (s *server) download(ctx context.Context, req Request) map[string]any {
	outPath, err := ffmpeg.ValidateOutputPath(defaultRoot(req), req.OutputPath)
	if err != nil {
		return fail(req.ID, err)
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return fail(req.ID, err)
	}
	outPath = uniquePath(outPath)
	args, err := ffmpeg.BuildArgs(ffmpeg.Options{
		InputURL:   req.URL,
		AudioURL:   req.AudioURL,
		OutputPath: outPath,
		CopyOnly:   req.Cmd == "download",
		AudioOnly:  req.Mode == "audio_only",
		Headers:    req.Headers,
	})
	if err != nil {
		return fail(req.ID, err)
	}

	ffmpegPath := s.ffmpegPath()
	if ffmpegPath == "" {
		return fail(req.ID, errors.New("ffmpeg is not available yet"))
	}
	start := time.Now()
	var last time.Time
	err = ffmpeg.Run(ctx, ffmpegPath, args, tools.ToolEnv(), func(p ffmpeg.Progress) {
		now := time.Now()
		if !p.Done && now.Sub(last) < progressInterval {
			return
		}
		last = now
		speed := int64(0)
		if el := now.Sub(start).Seconds(); el > 0 {
			speed = int64(float64(p.TotalSize) / el)
		}
		_ = s.codec.WriteMessage(map[string]any{
			"id": req.ID, "event": "progress",
			"bytes": p.TotalSize, "out_time_ms": p.OutTimeMs, "speed_bps": speed,
		})
	})
	if err != nil {
		_ = os.Remove(outPath)
		if errors.Is(err, context.Canceled) {
			return fail(req.ID, errors.New("aborted"))
		}
		return fail(req.ID, err)
	}
	return map[string]any{"id": req.ID, "ok": true, "outputPath": outPath}
}

func (s *server) handle(ctx context.Context, req Request) map[string]any {
	switch req.Cmd {
	case "info":
		return s.info(req)
	case "filepicker":
		dir, err := picker.PickDirectory(req.Prompt)
		if err != nil {
			return fail(req.ID, err)
		}
		return map[string]any{"id": req.ID, "ok": true, "path": dir}
	case "reveal_file":
		target, err := ffmpeg.ValidateOutputPath(defaultRoot(req), req.OutputPath)
		if err != nil {
			return fail(req.ID, err)
		}
		if err := picker.RevealFile(target); err != nil {
			return fail(req.ID, err)
		}
		return map[string]any{"id": req.ID, "ok": true}
	case "ytdlp_extract":
		group, err := s.extract(ctx, req.URL)
		if err != nil {
			return fail(req.ID, err)
		}
		return map[string]any{"id": req.ID, "ok": true, "group": group}
	case "download", "convert":
		return s.download(ctx, req)
	case "ytdlp_download":
		return s.ytdlpDownload(ctx, req)
	default:
		return fail(req.ID, errors.New("unknown command: "+req.Cmd))
	}
}

// dispatch runs long commands concurrently so "abort" and "info" are always answered.
func (s *server) dispatch(req Request) {
	if req.ID == "" {
		_ = s.codec.WriteMessage(map[string]any{"ok": false, "error": "missing id"})
		return
	}
	switch req.Cmd {
	case "info":
		_ = s.codec.WriteMessage(s.info(req))
		return
	case "abort":
		s.mu.Lock()
		cancel, ok := s.jobs[req.Target]
		s.mu.Unlock()
		if ok {
			cancel()
		}
		_ = s.codec.WriteMessage(map[string]any{"id": req.ID, "ok": ok})
		return
	}

	ctx, cancel := context.WithCancel(s.ctx)
	s.mu.Lock()
	if _, dup := s.jobs[req.ID]; dup {
		s.mu.Unlock()
		cancel()
		_ = s.codec.WriteMessage(fail(req.ID, errors.New("duplicate request id")))
		return
	}
	s.jobs[req.ID] = cancel
	s.mu.Unlock()

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer func() {
			s.mu.Lock()
			delete(s.jobs, req.ID)
			s.mu.Unlock()
			cancel()
		}()
		_ = s.codec.WriteMessage(s.handle(ctx, req))
	}()
}

// prepareTools downloads what Sidekick would otherwise fetch on first use (yt-dlp, ffmpeg and
// Deno), so it works right away. A failure is only reported: Sidekick retries when it runs.
func prepareTools() {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
	defer cancel()
	if dir, err := tools.DataDir(); err == nil {
		fmt.Printf("Setting up yt-dlp, ffmpeg and Deno in %s (about 320 MB, once)...\n", dir)
	}
	var wg sync.WaitGroup
	var outMu sync.Mutex
	report := func(name string, path string, err error) {
		outMu.Lock()
		defer outMu.Unlock()
		if err != nil {
			fmt.Fprintf(os.Stderr, "  %s: not set up now (%v); Sidekick will try again when it runs\n", name, err)
			return
		}
		fmt.Printf("  %s: ready (%s)\n", name, path)
	}
	run := func(name string, fn func() (string, error)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			path, err := fn()
			report(name, path, err)
		}()
	}

	y := tools.NewYtdlp()
	run("yt-dlp", func() (string, error) {
		if path, managed := y.Resolve(); managed {
			if age, ok := y.Age(); ok && age < tools.RefreshAfter {
				return path, nil
			}
		}
		return y.Install(ctx) // also runs it once, so macOS's first-launch scan happens now
	})
	f := tools.NewFfmpeg()
	run("ffmpeg", func() (string, error) {
		if path, _ := f.Resolve(); path != "" {
			return path, nil
		}
		if !f.Supported() {
			return "", errors.New("no ready-made ffmpeg for this system")
		}
		return f.Install(ctx)
	})
	d := tools.NewDeno()
	run("Deno", func() (string, error) {
		if path := d.Resolve(); path != "" {
			return path, nil
		}
		return d.Install(ctx)
	})
	wg.Wait()
	if dir, err := tools.DataDir(); err == nil {
		tools.ClearQuarantine(dir)
	}
}

func main() {
	if len(os.Args) > 1 && (os.Args[1] == "install" || os.Args[1] == "uninstall") {
		fs := flag.NewFlagSet(os.Args[1], flag.ExitOnError)
		sys := fs.Bool("system", false, "install system-wide")
		_ = fs.Bool("user", true, "install for current user")
		noTools := fs.Bool("no-tools", false, "install: don't download yt-dlp, ffmpeg and Deno now (they are fetched on first use)")
		purge := fs.Bool("purge", false, "uninstall: also delete Sidekick's folder (this program and the tools it downloaded)")
		_ = fs.Parse(os.Args[2:])

		if os.Args[1] == "install" {
			exe, _ := os.Executable()
			dest, err := installer.Install(exe, *sys)
			if err != nil {
				fmt.Fprintf(os.Stderr, "install failed: %v\n", err)
				os.Exit(1)
			}
			fmt.Printf("Installed native host manifest at %s\n", dest)
			if !*noTools {
				prepareTools()
			}
			return
		}
		if err := installer.Uninstall(*sys); err != nil && !errors.Is(err, os.ErrNotExist) {
			fmt.Fprintf(os.Stderr, "uninstall failed: %v\n", err)
			os.Exit(1)
		}
		fmt.Println("Uninstalled native host manifest")
		if *purge {
			dir, err := tools.AppDir()
			if err == nil {
				err = os.RemoveAll(dir)
			}
			if err != nil {
				fmt.Fprintf(os.Stderr, "couldn't delete Sidekick's folder: %v\n", err)
				os.Exit(1)
			}
			fmt.Printf("Deleted %s\n", dir)
		}
		return
	}

	ctx, cancel := context.WithCancel(context.Background())
	s := &server{
		codec:     nm.NewCodec(os.Stdin, os.Stdout),
		ytdlp:     tools.NewYtdlp(),
		ffmpegMgr: tools.NewFfmpeg(),
		deno:      tools.NewDeno(),
		ctx:       ctx,
		jobs:      map[string]context.CancelFunc{},
	}
	// Copies installed by older versions may still carry the quarantine mark.
	if dir, err := tools.DataDir(); err == nil {
		tools.ClearQuarantine(dir)
	}
	s.setupTools()
	for {
		var req Request
		if err := s.codec.ReadMessage(&req); err != nil {
			var syntaxErr nm.DecodeError
			if errors.As(err, &syntaxErr) {
				_ = s.codec.WriteMessage(map[string]any{"ok": false, "error": "malformed request"})
				continue
			}
			if !errors.Is(err, io.EOF) {
				_ = s.codec.WriteMessage(map[string]any{"ok": false, "error": err.Error()})
			}
			break
		}
		s.dispatch(req)
	}
	// The browser closed the port: stop all work (kills ffmpeg/yt-dlp children).
	cancel()
	s.wg.Wait()
}
