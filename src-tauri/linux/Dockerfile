# Where the .deb is built. A program runs on the glibc it was linked against and
# on newer ones, so it is built on the oldest Ubuntu that has WebKitGTK 4.1.
#
#   docker build -t groovium-deb src-tauri/linux
#   docker run --rm -v <source>:/source:ro -v <electron>:/electron:ro \
#     -v <output>:/out groovium-deb
#
# <electron> is castLabs' Electron for Linux x64, unpacked: the one that can
# fetch Widevine.
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl file pkg-config rsync xz-utils \
      libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
      libxdo-dev libssl-dev libdbus-1-dev libpulse-dev \
  && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-x64.tar.xz \
      | tar -xJ -C /usr/local --strip-components=1 \
  && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal
ENV PATH=/root/.cargo/bin:$PATH CARGO_TARGET_DIR=/target
COPY build.sh /build.sh
CMD ["sh", "/build.sh"]
