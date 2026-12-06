#!/usr/bin/env bash
APP_NAME="Video Download Sidekick"
TEST_CMD="make check"
BUILD_CMD="make package sign"
RELEASE_ASSETS=(
	'release/videodownloadsidekick-${version}.xpi'
	'release/sidekick-macos-silicon'
	'release/sidekick-macos-intel'
	'release/SHA256SUMS'
)
