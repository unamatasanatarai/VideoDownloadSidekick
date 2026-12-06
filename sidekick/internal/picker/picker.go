package picker

import (
	"errors"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// RevealFile opens the OS file manager with the given file selected.
func RevealFile(targetPath string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", "-R", targetPath).Run()
	case "linux":
		return exec.Command("xdg-open", filepath.Dir(targetPath)).Run()
	case "windows":
		return exec.Command("explorer", "/select,"+targetPath).Run()
	default:
		return errors.New("unsupported OS for reveal file")
	}
}

// PickDirectory opens a native OS folder picker without CGO.
func PickDirectory(prompt string) (string, error) {
	switch runtime.GOOS {
	case "darwin":
		script := `POSIX path of (choose folder with prompt "` + strings.ReplaceAll(prompt, `"`, `\"`) + `")`
		out, err := exec.Command("osascript", "-e", script).Output()
		if err != nil {
			return "", err
		}
		return strings.TrimSpace(string(out)), nil
	case "linux":
		if _, err := exec.LookPath("zenity"); err == nil {
			out, err := exec.Command("zenity", "--file-selection", "--directory", "--title="+prompt).Output()
			return strings.TrimSpace(string(out)), err
		}
		if _, err := exec.LookPath("kdialog"); err == nil {
			out, err := exec.Command("kdialog", "--getexistingdirectory", "--title", prompt).Output()
			return strings.TrimSpace(string(out)), err
		}
		return "", errors.New("neither zenity nor kdialog found")
	case "windows":
		ps := `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }`
		out, err := exec.Command("powershell", "-NoProfile", "-Command", ps).Output()
		return strings.TrimSpace(string(out)), err
	default:
		return "", errors.New("unsupported OS for native picker")
	}
}
