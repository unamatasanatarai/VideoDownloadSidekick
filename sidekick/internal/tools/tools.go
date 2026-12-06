// Package tools locates the external programs Sidekick uses (ffmpeg, yt-dlp) and keeps a
// private, self-updating copy of yt-dlp so users never have to install it themselves.
package tools

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// extraDirs are searched after PATH. Browsers start native hosts from the GUI session, whose PATH
// on macOS is only /usr/bin:/bin:/usr/sbin:/sbin, so Homebrew/MacPorts/pip installs are invisible.
func extraDirs() []string {
	home, _ := os.UserHomeDir()
	var dirs []string
	switch runtime.GOOS {
	case "darwin":
		dirs = []string{"/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"}
	case "linux":
		dirs = []string{"/usr/local/bin", "/usr/bin", "/snap/bin", "/home/linuxbrew/.linuxbrew/bin"}
	}
	if home != "" && runtime.GOOS != "windows" {
		dirs = append(dirs, filepath.Join(home, ".local", "bin"), filepath.Join(home, "bin"))
	}
	return dirs
}

func exeName(name string) string {
	if runtime.GOOS == "windows" && !strings.HasSuffix(strings.ToLower(name), ".exe") {
		return name + ".exe"
	}
	return name
}

func isExecutable(p string) bool {
	st, err := os.Stat(p)
	if err != nil || !st.Mode().IsRegular() {
		return false
	}
	return runtime.GOOS == "windows" || st.Mode().Perm()&0o111 != 0
}

// FindSystem returns the absolute path of a user-installed program, or "".
// VDS_IGNORE_SYSTEM_TOOLS=1 hides user installs (to test or force Sidekick's own copies).
func FindSystem(name string) string {
	if os.Getenv("VDS_IGNORE_SYSTEM_TOOLS") == "1" {
		return ""
	}
	if p, err := exec.LookPath(name); err == nil {
		if abs, err := filepath.Abs(p); err == nil {
			return abs
		}
		return p
	}
	for _, dir := range extraDirs() {
		p := filepath.Join(dir, exeName(name))
		if isExecutable(p) {
			return p
		}
	}
	return ""
}

// DataDir is where Sidekick keeps its own tools.
// AppDir is Sidekick's own folder: DataDir's parent, which also holds Sidekick itself when
// it was installed with install.sh. Refuses anything that isn't named after the app, so a purge
// can never delete an unrelated folder.
func AppDir() (string, error) {
	data, err := DataDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Dir(data)
	if !strings.EqualFold(filepath.Base(dir), "VideoSidekick") {
		return "", fmt.Errorf("unexpected Sidekick folder %q", dir)
	}
	return dir, nil
}

func DataDir() (string, error) {
	switch runtime.GOOS {
	case "darwin":
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(home, "Library", "Application Support", "VideoSidekick", "bin"), nil
	case "windows":
		if d := os.Getenv("LOCALAPPDATA"); d != "" {
			return filepath.Join(d, "VideoSidekick", "bin"), nil
		}
		d, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(d, "VideoSidekick", "bin"), nil
	default:
		if d := os.Getenv("XDG_DATA_HOME"); d != "" {
			return filepath.Join(d, "videosidekick", "bin"), nil
		}
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(home, ".local", "share", "videosidekick", "bin"), nil
	}
}

const (
	LatestReleaseAPI = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest"
	maxBinaryBytes   = 300 << 20
	maxSumsBytes     = 256 << 10
	// RefreshAfter: sites change constantly and old yt-dlp versions stop working.
	RefreshAfter = 7 * 24 * time.Hour
)

// AssetCandidates lists the official yt-dlp builds for a platform, best first. On macOS and
// Windows the unpacked ".zip" builds come first: the one-file builds unpack themselves on every
// run, and macOS then re-scans the fresh files each time (about 45 s per search).
func AssetCandidates(goos, goarch string) []string {
	switch goos {
	case "darwin":
		return []string{"yt-dlp_macos.zip", "yt-dlp_macos"}
	case "linux":
		switch goarch {
		case "amd64":
			return []string{"yt-dlp_linux", "yt-dlp_musllinux"}
		case "arm64":
			return []string{"yt-dlp_linux_aarch64", "yt-dlp_musllinux_aarch64"}
		}
	case "windows":
		switch goarch {
		case "amd64":
			return []string{"yt-dlp_win.zip", "yt-dlp.exe"}
		case "arm64":
			return []string{"yt-dlp_win_arm64.zip", "yt-dlp_arm64.exe"}
		case "386":
			return []string{"yt-dlp_win_x86.zip", "yt-dlp_x86.exe"}
		}
	}
	return nil
}

// ParseSums finds the SHA-256 for asset in a "<hex>  <name>" checksum list.
func ParseSums(r io.Reader, asset string) (string, bool) {
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) == 2 && strings.TrimPrefix(fields[1], "*") == asset && len(fields[0]) == 64 {
			if _, err := hex.DecodeString(fields[0]); err == nil {
				return strings.ToLower(fields[0]), true
			}
		}
	}
	return "", false
}

// fetcher downloads over HTTPS and verifies SHA-256 before anything is kept.
type fetcher struct {
	Client *http.Client
	// allowHTTP is for tests against a local server only.
	allowHTTP bool
}

func (f *fetcher) client() *http.Client {
	if f.Client != nil {
		return f.Client
	}
	return &http.Client{Timeout: 10 * time.Minute}
}

func (f *fetcher) checkURL(rawURL string) (*url.URL, error) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" || (u.Scheme != "https" && !(f.allowHTTP && u.Scheme == "http")) {
		return nil, fmt.Errorf("refusing non-https download URL")
	}
	return u, nil
}

func (f *fetcher) request(ctx context.Context, rawURL, accept string) (*http.Request, error) {
	if _, err := f.checkURL(rawURL); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "VideoDownloadSidekick-Sidekick")
	if accept != "" {
		req.Header.Set("Accept", accept)
	}
	return req, nil
}

func (f *fetcher) get(ctx context.Context, rawURL, accept string) (*http.Response, error) {
	req, err := f.request(ctx, rawURL, accept)
	if err != nil {
		return nil, err
	}
	resp, err := f.client().Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("%s: HTTP %d", req.URL.Host, resp.StatusCode)
	}
	return resp, nil
}

// redirectTarget resolves a "latest" redirect without following it, so the checksum and the file
// are then fetched from the same versioned URL.
func (f *fetcher) redirectTarget(ctx context.Context, rawURL string) (string, error) {
	req, err := f.request(ctx, rawURL, "")
	if err != nil {
		return "", err
	}
	c := *f.client()
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := c.Do(req)
	if err != nil {
		return "", err
	}
	resp.Body.Close()
	if resp.StatusCode < 300 || resp.StatusCode > 399 {
		return "", fmt.Errorf("%s: expected a redirect, got HTTP %d", req.URL.Host, resp.StatusCode)
	}
	loc, err := resp.Location()
	if err != nil {
		return "", err
	}
	if _, err := f.checkURL(loc.String()); err != nil {
		return "", err
	}
	return loc.String(), nil
}

func (f *fetcher) getJSON(ctx context.Context, rawURL string, v any) error {
	resp, err := f.get(ctx, rawURL, "application/vnd.github+json")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	return json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(v)
}

func (f *fetcher) getSmall(ctx context.Context, rawURL string) ([]byte, error) {
	resp, err := f.get(ctx, rawURL, "")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return io.ReadAll(io.LimitReader(resp.Body, maxSumsBytes))
}

// downloadVerified saves rawURL into a temp file in dir and returns its path only if its SHA-256
// equals want. The caller owns (and must remove or rename) the file.
func (f *fetcher) downloadVerified(ctx context.Context, rawURL, want, dir string, maxBytes int64) (string, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	resp, err := f.get(ctx, rawURL, "")
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	tmp, err := os.CreateTemp(dir, ".download-*")
	if err != nil {
		return "", err
	}
	tmpName := tmp.Name()
	keep := false
	defer func() {
		if !keep {
			os.Remove(tmpName)
		}
	}()
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(resp.Body, maxBytes+1))
	closeErr := tmp.Close()
	if err != nil {
		return "", fmt.Errorf("download failed: %w", err)
	}
	if closeErr != nil {
		return "", closeErr
	}
	if n > maxBytes {
		return "", errors.New("download is unexpectedly large")
	}
	if got := hex.EncodeToString(h.Sum(nil)); !strings.EqualFold(got, want) {
		return "", errors.New("download failed its checksum; not installed")
	}
	keep = true
	return tmpName, nil
}

// placeExecutable makes tmp executable and atomically moves it to final.
func placeExecutable(tmp, final string) error {
	if err := os.Chmod(tmp, 0o755); err != nil {
		return err
	}
	ClearQuarantine(tmp)
	return os.Rename(tmp, final)
}

func readVersionFile(path string) string {
	b, err := os.ReadFile(path + ".version")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// Ytdlp manages Sidekick's private yt-dlp.
type Ytdlp struct {
	fetcher
	Dir         string
	API         string
	GOOS        string
	GOARCH      string
	mu          sync.Mutex
	version     string
	installedAt time.Time
}

func NewYtdlp() *Ytdlp {
	dir, _ := DataDir()
	return &Ytdlp{Dir: dir, API: LatestReleaseAPI, GOOS: runtime.GOOS, GOARCH: runtime.GOARCH}
}

// Layout: unpacked builds live in Dir/yt-dlp-app/, one-file builds at Dir/yt-dlp(.exe).
func (y *Ytdlp) appDir() string { return filepath.Join(y.Dir, "yt-dlp-app") }

func (y *Ytdlp) onefilePath() string {
	if y.GOOS == "windows" {
		return filepath.Join(y.Dir, "yt-dlp.exe")
	}
	return filepath.Join(y.Dir, "yt-dlp")
}

func (y *Ytdlp) versionPath() string { return filepath.Join(y.Dir, "yt-dlp") }

// findAppExe finds the yt-dlp program at the top of an unpacked build.
func findAppExe(dir, goos string) string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		name := e.Name()
		if !e.Type().IsRegular() || !strings.HasPrefix(name, "yt-dlp") {
			continue
		}
		if goos == "windows" && !strings.HasSuffix(strings.ToLower(name), ".exe") {
			continue
		}
		if p := filepath.Join(dir, name); goos == "windows" || isExecutable(p) {
			return p
		}
	}
	return ""
}

func (y *Ytdlp) ManagedPath() string {
	if y.Dir == "" {
		return ""
	}
	if p := findAppExe(y.appDir(), y.GOOS); p != "" {
		return p
	}
	return y.onefilePath()
}

// Resolve prefers the managed copy (kept current), then a user install. "" if neither exists.
func (y *Ytdlp) Resolve() (path string, managed bool) {
	if p := y.ManagedPath(); p != "" && isExecutable(p) {
		return p, true
	}
	return FindSystem("yt-dlp"), false
}

// Age of the managed copy; ok=false when there is none.
func (y *Ytdlp) Age() (time.Duration, bool) {
	st, err := os.Stat(y.ManagedPath())
	if err != nil {
		return 0, false
	}
	return time.Since(st.ModTime()), true
}

// Version of the managed copy as recorded at install time ("" if unknown).
func (y *Ytdlp) Version() string {
	y.mu.Lock()
	defer y.mu.Unlock()
	if y.version == "" {
		y.version = readVersionFile(y.versionPath())
	}
	return y.version
}

type release struct {
	TagName string `json:"tag_name"`
	Assets  []struct {
		Name string `json:"name"`
		URL  string `json:"browser_download_url"`
	} `json:"assets"`
}

func (r *release) assetURLs() map[string]string {
	urls := map[string]string{}
	for _, a := range r.Assets {
		urls[a.Name] = a.URL
	}
	return urls
}

// Install downloads the latest official yt-dlp build, verifies its SHA-256 against the release's
// checksum list, checks that it runs, and replaces the managed copy. Concurrent callers share one
// install.
func (y *Ytdlp) Install(ctx context.Context) (string, error) {
	y.mu.Lock()
	defer y.mu.Unlock()
	if y.Dir == "" {
		return "", errors.New("no data folder for Sidekick")
	}
	// Another caller just installed it while we waited for the lock.
	if !y.installedAt.IsZero() && time.Since(y.installedAt) < time.Minute && isExecutable(y.ManagedPath()) {
		return y.ManagedPath(), nil
	}

	var rel release
	if err := y.getJSON(ctx, y.API, &rel); err != nil {
		return "", fmt.Errorf("couldn't reach GitHub to get yt-dlp: %w", err)
	}
	urls := rel.assetURLs()
	var asset string
	for _, c := range AssetCandidates(y.GOOS, y.GOARCH) {
		if urls[c] != "" {
			asset = c
			break
		}
	}
	if asset == "" {
		return "", fmt.Errorf("yt-dlp has no ready-made build for %s/%s", y.GOOS, y.GOARCH)
	}
	if urls["SHA2-256SUMS"] == "" {
		return "", errors.New("yt-dlp release has no checksum list")
	}
	sums, err := y.getSmall(ctx, urls["SHA2-256SUMS"])
	if err != nil {
		return "", err
	}
	want, ok := ParseSums(strings.NewReader(string(sums)), asset)
	if !ok {
		return "", fmt.Errorf("no checksum for %s", asset)
	}
	limit := int64(maxBinaryBytes)
	tmp, err := y.downloadVerified(ctx, urls[asset], want, y.Dir, limit)
	if err != nil {
		return "", fmt.Errorf("yt-dlp: %w", err)
	}
	defer os.Remove(tmp)

	var final string
	if strings.HasSuffix(asset, ".zip") {
		final, err = y.placeApp(ctx, tmp)
	} else {
		final, err = y.placeOnefile(ctx, tmp)
	}
	if err != nil {
		return "", err
	}
	_ = os.WriteFile(y.versionPath()+".version", []byte(rel.TagName+"\n"), 0o644)
	y.version = rel.TagName
	y.installedAt = time.Now()
	return final, nil
}

// warmUp runs the new yt-dlp once: it proves the download works on this system, and on macOS it
// lets the one-time security scan happen now instead of during the user's first search.
func warmUp(ctx context.Context, exe string) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	if out, err := exec.CommandContext(ctx, exe, "--version").CombinedOutput(); err != nil {
		msg := strings.TrimSpace(string(out))
		if len(msg) > 200 {
			msg = msg[len(msg)-200:]
		}
		return fmt.Errorf("the downloaded yt-dlp does not start: %v %s", err, msg)
	}
	return nil
}

func (y *Ytdlp) placeApp(ctx context.Context, zipPath string) (string, error) {
	staging, err := os.MkdirTemp(y.Dir, ".yt-dlp-new-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(staging)
	app := filepath.Join(staging, "app")
	if err := ExtractTree(zipPath, app); err != nil {
		return "", fmt.Errorf("yt-dlp: %w", err)
	}
	ClearQuarantine(app)
	exe := findAppExe(app, y.GOOS)
	if exe == "" {
		return "", errors.New("yt-dlp: program not found in the download")
	}
	if err := warmUp(ctx, exe); err != nil {
		return "", err
	}
	// Swap folders; a search still running from the old copy keeps its open files.
	old := ""
	if _, err := os.Stat(y.appDir()); err == nil {
		old = filepath.Join(staging, "old")
		if err := os.Rename(y.appDir(), old); err != nil {
			return "", err
		}
	}
	if err := os.Rename(app, y.appDir()); err != nil {
		if old != "" {
			_ = os.Rename(old, y.appDir())
		}
		return "", err
	}
	_ = os.Remove(y.onefilePath()) // an earlier one-file copy is no longer used
	return findAppExe(y.appDir(), y.GOOS), nil
}

func (y *Ytdlp) placeOnefile(ctx context.Context, tmp string) (string, error) {
	if err := os.Chmod(tmp, 0o755); err != nil {
		return "", err
	}
	ClearQuarantine(tmp)
	if err := warmUp(ctx, tmp); err != nil {
		return "", err
	}
	final := y.onefilePath()
	if err := os.Rename(tmp, final); err != nil {
		return "", err
	}
	return final, nil
}

// caBundles are the system CA certificate files on macOS and the common Linux distributions.
var caBundles = []string{
	"/etc/ssl/cert.pem",                  // macOS, Alpine
	"/etc/ssl/certs/ca-certificates.crt", // Debian, Ubuntu, Arch
	"/etc/pki/tls/certs/ca-bundle.crt",   // Fedora, RHEL
	"/etc/ssl/ca-bundle.pem",             // openSUSE
}

// ToolEnv is the environment for tools with their own TLS stack (the static ffmpeg uses OpenSSL):
// without SSL_CERT_FILE they cannot find the system CA certificates when started by the browser,
// and every HTTPS input fails with "certificate verify failed".
func ToolEnv() []string {
	env := os.Environ()
	if os.Getenv("SSL_CERT_FILE") != "" || runtime.GOOS == "windows" {
		return env
	}
	for _, p := range caBundles {
		if st, err := os.Stat(p); err == nil && st.Mode().IsRegular() {
			return append(env, "SSL_CERT_FILE="+p)
		}
	}
	return env
}
