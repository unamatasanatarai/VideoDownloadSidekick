package tools

import (
	"archive/zip"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const (
	maxTreeBytes   = 1 << 30
	maxTreeEntries = 20000
)

// ExtractTree unpacks a whole zip into dest (which must not exist yet). Every entry must stay
// inside dest: absolute paths and ".." are refused, and symlinks (used by macOS app bundles) are
// only created when they point inside dest too.
func ExtractTree(zipPath, dest string) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return fmt.Errorf("downloaded archive is unreadable: %w", err)
	}
	defer zr.Close()
	if len(zr.File) > maxTreeEntries {
		return errors.New("downloaded archive has too many files")
	}
	if err := os.Mkdir(dest, 0o755); err != nil {
		return err
	}
	var total int64
	for _, zf := range zr.File {
		name := strings.TrimSuffix(zf.Name, "/")
		if name == "" {
			continue
		}
		if strings.Contains(name, `\`) || !filepath.IsLocal(filepath.FromSlash(name)) {
			return fmt.Errorf("unsafe path in archive: %q", zf.Name)
		}
		target := filepath.Join(dest, filepath.FromSlash(name))
		mode := zf.Mode()
		switch {
		case mode.IsDir():
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case mode&os.ModeSymlink != 0:
			rc, err := zf.Open()
			if err != nil {
				return err
			}
			link, err := io.ReadAll(io.LimitReader(rc, 4096))
			rc.Close()
			if err != nil {
				return err
			}
			linkTarget := string(link)
			// Resolved relative to the link's own folder, it must still be inside dest.
			if path.IsAbs(linkTarget) || strings.Contains(linkTarget, `\`) ||
				!filepath.IsLocal(filepath.FromSlash(path.Join(path.Dir(name), linkTarget))) {
				return fmt.Errorf("unsafe link in archive: %q -> %q", zf.Name, linkTarget)
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			if err := os.Symlink(filepath.FromSlash(linkTarget), target); err != nil {
				return err
			}
		case mode.IsRegular():
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			perm := os.FileMode(0o644)
			if mode.Perm()&0o111 != 0 {
				perm = 0o755
			}
			rc, err := zf.Open()
			if err != nil {
				return err
			}
			// O_EXCL: never write through something an earlier entry created at this path.
			out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
			if err != nil {
				rc.Close()
				return err
			}
			n, err := io.Copy(out, io.LimitReader(rc, maxTreeBytes-total+1))
			rc.Close()
			if cerr := out.Close(); err == nil {
				err = cerr
			}
			if err != nil {
				return err
			}
			if total += n; total > maxTreeBytes {
				return errors.New("downloaded archive is unexpectedly large")
			}
		default:
			return fmt.Errorf("unsupported entry in archive: %q", zf.Name)
		}
	}
	return nil
}
