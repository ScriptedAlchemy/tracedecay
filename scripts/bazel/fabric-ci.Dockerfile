FROM debian:trixie@sha256:db311a288aef4e4e0a3c2c1de9a948150774c7a16ac449fc117c899faff8902c AS tools
ARG TARGETARCH
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
    bash build-essential ca-certificates cmake curl file git jq libssl-dev patch perl pkg-config \
    python3 python3-yaml ripgrep sqlite3 unzip xz-utils zip && rm -rf /var/lib/apt/lists/*
RUN set -eu; case "$TARGETARCH" in \
    amd64) node=x64; sha=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae ;; \
    arm64) node=arm64; sha=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420 ;; \
    *) exit 1 ;; esac; \
    curl -fsSL --retry 3 "https://nodejs.org/dist/v26.15.1/node-v26.15.1-linux-$node.tar.xz" -o /tmp/node.tar.xz; \
    echo "$sha  /tmp/node.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/node.tar.xz --strip-components=1 -C /usr/local; rm /tmp/node.tar.xz; \
    npm install -g --ignore-scripts --no-audit --no-fund @bazel/bazelisk@1.28.1 pnpm@12.30.1; \
    rm -rf /root/.npm
WORKDIR /workspace

FROM tools AS ready
COPY --chmod=755 scripts/bazel/ci-linux-test /usr/local/bin/ci-linux-test
RUN --mount=type=bind,target=/workspace,rw \
    bazel --batch --output_user_root=/tmp/bazel fetch --repository_cache=/opt/bazel-repo-cache //... && \
    pnpm fetch --frozen-lockfile --store-dir=/opt/pnpm-store && \
    rm -rf /tmp/bazel /root/.cache/bazel /root/.npm /root/.cargo
