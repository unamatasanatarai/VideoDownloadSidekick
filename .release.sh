#!/usr/bin/env bash
APP_NAME="VideoSidekick"
TEST_CMD="make check"
BUILD_CMD="make package"
RELEASE_ASSETS=(
    'release/videosidekick-${version}.zip'
    'release/sidekick-darwin-arm64'
    'release/sidekick-darwin-amd64'
    'release/SHA256SUMS'
)
