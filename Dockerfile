# syntax=docker/dockerfile:1
#
# agentdesk container image.
#
# The project uses NO NuGet packages (only the .NET base class library and the
# ASP.NET Core shared framework), so the build needs nothing beyond the SDK image.
# For audited, reproducible builds pin both base images by digest in your
# internal registry, e.g.:
#   docker build --build-arg SDK_IMAGE=registry.corp/dotnet/sdk@sha256:... \
#                --build-arg RUNTIME_IMAGE=registry.corp/dotnet/aspnet@sha256:... .
#
# Usage:
#   docker build -t agentdesk --build-arg UID=$(id -u) --build-arg GID=$(id -g) .
#   docker run --rm -it -p 127.0.0.1:47811:47811 \
#     -v "$PWD":/workspace -v agentdesk-home:/home/agentdesk/.agentdesk agentdesk
# then open the URL printed in the container log.
#
# Agent CLIs (claude, kiro-cli, pi, ...) are not included: extend this image
# with your approved installers, e.g. `FROM agentdesk` + `RUN ...`.

ARG SDK_IMAGE=mcr.microsoft.com/dotnet/sdk:10.0
ARG RUNTIME_IMAGE=mcr.microsoft.com/dotnet/aspnet:10.0

# ---------------------------------------------------------------- build
FROM ${SDK_IMAGE} AS build
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
WORKDIR /src
COPY AgentDesk.csproj ./
COPY src ./src
COPY web ./web
RUN dotnet publish AgentDesk.csproj -c Release -o /out -p:DebugType=none \
 && /out/agentdesk --version \
 && /out/agentdesk --self-test

# ---------------------------------------------------------------- runtime
FROM ${RUNTIME_IMAGE}
ARG UID=1000
ARG GID=1000
# safe.directory: the workspace is a bind mount owned by the host user
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates openssh-client bash less procps \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system safe.directory '*' \
 && (getent group "${GID}" >/dev/null || groupadd -g "${GID}" agentdesk) \
 && useradd -m -u "${UID}" -g "${GID}" -s /bin/bash -o agentdesk \
 && mkdir -p /workspace /home/agentdesk/.agentdesk \
 && chown "${UID}:${GID}" /workspace /home/agentdesk/.agentdesk

COPY --from=build /out /opt/agentdesk

USER agentdesk
ENV HOME=/home/agentdesk \
    SHELL=/bin/bash \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    AGENTDESK_BIND=0.0.0.0 \
    AGENTDESK_PORT=47811
WORKDIR /workspace
VOLUME ["/home/agentdesk/.agentdesk"]
EXPOSE 47811

# Publish the port on the host's loopback only (-p 127.0.0.1:47811:47811).
# If you map it to a different host port, add --allow-host 127.0.0.1:<hostport>.
ENTRYPOINT ["/opt/agentdesk/agentdesk", "--no-open"]
CMD ["/workspace"]
