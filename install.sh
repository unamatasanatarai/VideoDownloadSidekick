#!/bin/sh
# Installs (or updates) VideoSidekick SideKick on macOS:
#
#   curl -fsSL https://raw.githubusercontent.com/unamatasanatarai/VideoDownloadSidekick/main/install.sh | sh
#
# Uninstall (removes SideKick and everything it downloaded):
#
#   curl -fsSL https://raw.githubusercontent.com/unamatasanatarai/VideoDownloadSidekick/main/install.sh | sh -s -- --uninstall
#
# It downloads SideKick from the latest GitHub release, checks it against the release's
# SHA256SUMS, puts it in ~/Library/Application Support/VideoSidekick/, registers it with
# Firefox and lets it download yt-dlp, ffmpeg and Deno. SideKick is not signed by Apple; files
# fetched with curl are not quarantined, so macOS runs it without a Gatekeeper prompt.
set -eu

REPO="${VDS_REPO:-unamatasanatarai/VideoDownloadSidekick}"
BASE_URL="${VDS_BASE_URL:-https://github.com/$REPO/releases/latest/download}"
APP_DIR="$HOME/Library/Application Support/VideoSidekick"
SIDEKICK="$APP_DIR/sidekick"

say() { printf '%s\n' "$*"; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "SideKick is available for macOS only."

if [ "${1:-}" = "--uninstall" ]; then
	if [ -x "$SIDEKICK" ]; then
		"$SIDEKICK" uninstall -purge
	else
		rm -f "$HOME/Library/Application Support/Mozilla/NativeMessagingHosts/videodownload.sidekick.json"
		rm -rf "$APP_DIR"
	fi
	say "SideKick is uninstalled."
	exit 0
fi

# Apple Silicon reports x86_64 inside a Rosetta shell: ask the hardware instead.
if [ "$(sysctl -in hw.optional.arm64 2>/dev/null || true)" = "1" ]; then
	arch=arm64
else
	case "$(uname -m)" in
	arm64) arch=arm64 ;;
	x86_64) arch=amd64 ;;
	*) die "unsupported processor: $(uname -m)" ;;
	esac
fi
asset="sidekick-darwin-$arch"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

say "Downloading SideKick ($arch)..."
curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp/$asset" "$BASE_URL/$asset" ||
	die "couldn't download $BASE_URL/$asset"
curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp/SHA256SUMS" "$BASE_URL/SHA256SUMS" ||
	die "couldn't download $BASE_URL/SHA256SUMS"

want=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")
[ -n "$want" ] || die "SHA256SUMS has no entry for $asset"
got=$(shasum -a 256 "$tmp/$asset" | awk '{ print $1 }')
[ "$got" = "$want" ] || die "checksum mismatch for $asset (expected $want, got $got)"

mkdir -p "$APP_DIR"
chmod 755 "$tmp/$asset"
xattr -d com.apple.quarantine "$tmp/$asset" 2>/dev/null || true
mv -f "$tmp/$asset" "$SIDEKICK"

# Registers SideKick with Firefox, then downloads yt-dlp, ffmpeg and Deno (about a minute).
"$SIDEKICK" install

say ""
say "Done. In Firefox, open VideoSidekick's settings and click \"Enable SideKick\"."
