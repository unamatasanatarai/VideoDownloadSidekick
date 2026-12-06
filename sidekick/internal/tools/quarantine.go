package tools

import (
	"os/exec"
	"runtime"
)

// ClearQuarantine removes macOS's quarantine mark from path (recursively for a folder).
//
// Sidekick is started by Firefox, and macOS marks every file a Firefox child process writes
// as "downloaded by Firefox". Gatekeeper then refuses the tools we fetched (yt-dlp, ffmpeg)
// because they are not notarized. We only call this on files whose SHA-256 already matched the
// publisher's checksum, so the mark adds no protection here. Best effort: errors are ignored
// (xattr reports a missing attribute as an error).
func ClearQuarantine(path string) {
	if runtime.GOOS != "darwin" {
		return
	}
	_ = exec.Command("/usr/bin/xattr", "-r", "-d", "com.apple.quarantine", path).Run()
}
