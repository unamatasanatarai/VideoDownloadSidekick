# Reproducible build of our minimal libav.js variant ("sidekick"): remux only, no codecs.
# Run tools/libav/build.sh; its outputs are committed under extension/vendor/libav/.
ARG EMSDK_VERSION=4.0.10
FROM emscripten/emsdk:${EMSDK_VERSION}

ARG LIBAVJS_TAG=v6.11.9.0.2
ARG LIBAVJS_VERSION=6.11.9.0.2
RUN apt-get update -y && apt-get install -y --no-install-recommends pkg-config m4 && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch ${LIBAVJS_TAG} https://github.com/Yahweasel/libav.js.git /libav.js
WORKDIR /libav.js

# Demux MPEG-TS / MP4 / Matroska / raw AAC / MP3 / AC-3, mux MP4 / Matroska / ADTS / MP3, plus the
# parsers and bitstream filters needed to copy H.264 / HEVC / AAC between them. No encoders.
# The AAC decoder is only there for stream probing: the AAC parser deliberately leaves the sample rate
# and channel count unset (ADTS headers lie for HE-AAC), so without it TS/ADTS audio cannot be muxed.
COPY fragments.json /fragments.json
RUN cd configs && ./mkconfig.js sidekick "$(cat /fragments.json)"

RUN npm install --no-audit --no-fund
RUN make -j"$(nproc)" dist/libav-${LIBAVJS_VERSION}-sidekick.mjs dist/libav-${LIBAVJS_VERSION}-sidekick.wasm.mjs \
    && mkdir -p /out \
    && cp dist/libav-${LIBAVJS_VERSION}-sidekick.mjs dist/libav-${LIBAVJS_VERSION}-sidekick.wasm.mjs \
          dist/libav-${LIBAVJS_VERSION}-sidekick.wasm.wasm /out/ \
    && cp dist/libav.types.d.ts /out/ 2>/dev/null || true \
    && cp LICENSE.md /out/LICENSE-libav.js.md \
    && ls -la /out
