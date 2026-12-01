# syntax=docker/dockerfile:1
#
# agentdesk container image.
#
# The build downloads NO crates (the project has zero Rust dependencies) and
# runs with --offline. The runtime layer installs only git/ssh/bash from the
# base distribution. For audited, reproducible builds pin both base images by
# digest in your internal registry, e.g.:
#   docker build --build-arg RUST_IMAGE=registry.corp/rust@sha256:... \
#                --build-arg RUNTIME_IMAGE=registry.corp/debian@sha256:... .
#
# Usage:
#   docker build -t agentdesk --build-arg UID=$(id -u) --build-arg GID=$(id -g) .
#   docker run --rm -it -p 127.0.0.1:47811:47811 \
#     -v "$PWD":/workspace -v agentdesk-home:/home/agentdesk/.agentdesk agentdesk
# then open the URL printed in the container log.
#
# Agent CLIs (claude, kiro-cli, pi, ...) are not included: extend this image
# with your approved installers, e.g. `FROM agentdesk` + `RUN ...`.

ARG RUST_IMAGE=rust:1-slim-bookworm
ARG RUNTIME_IMAGE=debian:bookworm-slim

# ---------------------------------------------------------------- build
FROM ${RUST_IMAGE} AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY web ./web
RUN cargo build --release --locked --offline \
 && ./target/release/agentdesk --version

# ---------------------------------------------------------------- runtime
FROM ${RUNTIME_IMAGE}
ARG UID=1000
ARG GID=1000
# safe.directory: the workspace is a bind mount owned by the host user
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates openssh-client bash less procps \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system safe.directory '*' \
 && groupadd -g "${GID}" agentdesk \
 && useradd -m -u "${UID}" -g "${GID}" -s /bin/bash agentdesk \
 && mkdir -p /workspace /home/agentdesk/.agentdesk \
 && chown agentdesk:agentdesk /workspace /home/agentdesk/.agentdesk

COPY --from=build /src/target/release/agentdesk /usr/local/bin/agentdesk

USER agentdesk
ENV HOME=/home/agentdesk \
    SHELL=/bin/bash \
    AGENTDESK_BIND=0.0.0.0 \
    AGENTDESK_PORT=47811
WORKDIR /workspace
VOLUME ["/home/agentdesk/.agentdesk"]
EXPOSE 47811

# Publish the port on the host's loopback only (-p 127.0.0.1:47811:47811).
# If you map it to a different host port, add --allow-host 127.0.0.1:<hostport>.
ENTRYPOINT ["agentdesk", "--no-open"]
CMD ["/workspace"]
