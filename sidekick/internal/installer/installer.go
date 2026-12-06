package installer

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
)

const (
	HostID          = "videodownload.sidekick"
	AllowedAddonID  = "videodownloadsidekick@videodownload.sidekick"
	HostDescription = "Sidekick for Video Download Sidekick"
)

type HostManifest struct {
	Name              string   `json:"name"`
	Description       string   `json:"description"`
	Path              string   `json:"path"`
	Type              string   `json:"type"`
	AllowedExtensions []string `json:"allowed_extensions"`
}

func ManifestPath(systemWide bool) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	switch runtime.GOOS {
	case "darwin":
		if systemWide {
			return filepath.Join("/Library/Application Support/Mozilla/NativeMessagingHosts", HostID+".json"), nil
		}
		return filepath.Join(home, "Library/Application Support/Mozilla/NativeMessagingHosts", HostID+".json"), nil
	case "linux":
		if systemWide {
			return filepath.Join("/usr/lib/mozilla/native-messaging-hosts", HostID+".json"), nil
		}
		return filepath.Join(home, ".mozilla/native-messaging-hosts", HostID+".json"), nil
	default:
		return "", errors.New("use Windows registry HKCU\\Software\\Mozilla\\NativeMessagingHosts\\" + HostID)
	}
}

func Install(binaryPath string, systemWide bool) (string, error) {
	absBin, err := filepath.Abs(binaryPath)
	if err != nil {
		return "", err
	}
	dest, err := ManifestPath(systemWide)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return "", err
	}
	manifest := HostManifest{
		Name:              HostID,
		Description:       HostDescription,
		Path:              absBin,
		Type:              "stdio",
		AllowedExtensions: []string{AllowedAddonID},
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(dest, data, 0o644); err != nil {
		return "", err
	}
	return dest, nil
}

func Uninstall(systemWide bool) error {
	dest, err := ManifestPath(systemWide)
	if err != nil {
		return err
	}
	return os.Remove(dest)
}
