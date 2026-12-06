DOCKER_IMAGE := vds-dev
DIST_DIR := $(CURDIR)/dist
RELEASE_DIR := $(CURDIR)/release
VERSION := $(shell cat VERSION)

.DEFAULT_GOAL := help

.PHONY: help docker-build check build package sign test lint sidekick sidekick-install sidekick-uninstall clean

help: ## Show all available commands
	@echo "Video Download Sidekick — Available Commands:"
	@echo ""
	@grep -E '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  make %-18s %s\n", $$1, $$2}'
	@echo ""
	@echo "First-time Firefox setup:"
	@echo "  1. make build"
	@echo "  2. Open Firefox and go to: about:debugging#/runtime/this-firefox"
	@echo "  3. Click 'Load Temporary Add-on...' and select: dist/manifest.json"
	@echo "  4. Click the toolbar button to open the sidebar"

docker-build: ## Build the Docker container with Node, Go, ffmpeg, yt-dlp, and web-ext
	docker build -t $(DOCKER_IMAGE) .

check: docker-build ## Run typecheck, build, unit tests, web-ext lint, and Go tests in Docker
	docker run --rm $(DOCKER_IMAGE)

# No bind mounts: sharing the working tree with the Docker VM (e.g. Colima's sshfs) is very slow
# and can hang. Sources go in through `docker build` (cached; only changed files are re-sent) and
# results come back with `docker cp`; both use Docker's API socket.
#
# $(call run_in_container,COMMAND,PATH): run COMMAND in a fresh container of the image (it starts
# in /workspace/extension; /workspace mirrors the repository) and copy its /workspace/PATH to
# ./$(notdir PATH).tmp. The caller swaps that into place, so a failed run leaves the previous
# output untouched.
define run_in_container
	@cid=$$(docker create $(DOCKER_IMAGE) sh -c '$(1)') && \
	trap 'docker rm -f $$cid >/dev/null' EXIT && \
	docker start -a $$cid && \
	docker cp $$cid:/workspace/$(2) ./$(notdir $(2)).tmp >/dev/null
endef

# Unsigned macOS builds of Sidekick (no cgo, so they cross-compile in the Linux container).
# Apple Silicon binaries get the ad-hoc signature they need from Go's linker.
SIDEKICK_RELEASE_BUILD = cd /workspace/sidekick && for target in "arm64 silicon" "amd64 intel"; do set -- $$target; \
	CGO_ENABLED=0 GOOS=darwin GOARCH=$$1 go build -trimpath -ldflags "-X main.AppVersion=$(VERSION)" \
	-o /workspace/release/sidekick-macos-$$2 ./cmd/sidekick || exit 1; done

build: docker-build ## Build the extension into ./dist/ (for loading into Firefox)
	@rm -rf dist.tmp dist.old
	$(call run_in_container,npm run typecheck && npm run build,extension/dist)
	@if [ -d dist ]; then mv dist dist.old; fi; mv dist.tmp dist; rm -rf dist.old
	@echo "Built ./dist"

package: docker-build ## Build everything a release ships into ./release/ (add-on .zip, macOS Sidekick binaries, SHA256SUMS)
	@rm -rf release.tmp
	$(call run_in_container,npm run build && npx web-ext build --source-dir dist --filename "videodownloadsidekick-{version}.zip" --artifacts-dir /workspace/release --overwrite-dest && $(SIDEKICK_RELEASE_BUILD) && cd /workspace/release && sha256sum * > SHA256SUMS,release)
	@rm -rf release && mv release.tmp release
	@ls -l release

# Mozilla signs the add-on (unlisted: not shown on addons.mozilla.org) so release Firefox installs it.
# Run after `make package`. The keys come from the environment and go into the container by name
# only (docker -e VAR), so they never appear in a command line, the image, or the repository.
# Mozilla signs each version once: raise VERSION before signing again.
sign: docker-build ## Sign the add-on with Mozilla into ./release/*.xpi (needs WEB_EXT_API_KEY and WEB_EXT_API_SECRET)
	@[ -n "$$WEB_EXT_API_KEY" ] && [ -n "$$WEB_EXT_API_SECRET" ] || { echo "Error: export WEB_EXT_API_KEY and WEB_EXT_API_SECRET first" >&2; exit 1; }
	@[ -f release/SHA256SUMS ] || { echo "Error: run make package first" >&2; exit 1; }
	@rm -rf signed.tmp
	@cid=$$(docker create -e WEB_EXT_API_KEY -e WEB_EXT_API_SECRET $(DOCKER_IMAGE) sh -c 'npm run build && npx web-ext sign --channel unlisted --source-dir dist --artifacts-dir /workspace/signed') && \
	trap 'docker rm -f $$cid >/dev/null' EXIT && \
	docker start -a $$cid && \
	docker cp $$cid:/workspace/signed ./signed.tmp >/dev/null
	@set -- signed.tmp/*.xpi; [ -f "$$1" ] || { echo "Error: Mozilla returned no signed .xpi" >&2; exit 1; }; \
	mv "$$1" release/videodownloadsidekick-$(VERSION).xpi
	@rm -rf signed.tmp
	@rm -f release/videodownloadsidekick-$(VERSION).zip
	@cd release && shasum -a 256 videodownloadsidekick-$(VERSION).xpi sidekick-macos-silicon sidekick-macos-intel > SHA256SUMS
	@ls -l release

test: docker-build ## Run TypeScript (Vitest) and Go unit tests in Docker
	docker run --rm $(DOCKER_IMAGE) sh -c "npm test && (cd ../sidekick && go test ./...)"

lint: docker-build ## Lint the built extension with web-ext lint
	docker run --rm $(DOCKER_IMAGE) sh -c "npm run build && npm run lint"

sidekick: ## Build the optional Go Sidekick binary (./sidekick/sidekick)
	cd sidekick && go build -ldflags "-X main.AppVersion=$(VERSION)-dev" -o sidekick ./cmd/sidekick

sidekick-install: sidekick ## Build and register Sidekick with Firefox on this Mac
	./sidekick/sidekick install

sidekick-uninstall: ## Unregister Sidekick from Firefox
	./sidekick/sidekick uninstall

clean: ## Remove generated build artifacts (dist, release, sidekick binary)
	rm -rf $(DIST_DIR) $(RELEASE_DIR) sidekick/sidekick
