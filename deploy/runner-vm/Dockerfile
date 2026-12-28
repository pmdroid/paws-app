FROM ghcr.io/boldsoftware/exeuntu26@sha256:fd8e5fac7be8a18f69a542aa6aecb81ce75f1edce611898dbb8d125f868ddaf3

LABEL org.opencontainers.image.source="https://github.com/pmdroid/paws-app"

USER root
ARG MISE_VERSION
ARG MISE_SHA256

RUN --mount=type=bind,source=runner.deb,target=/tmp/runner.deb \
    set -eu; \
    export DEBIAN_FRONTEND=noninteractive; \
    printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d; \
    chmod 0755 /usr/sbin/policy-rc.d; \
    apt-get update; \
    PAWS_RUNNER_BUILD_IMAGE=1 apt-get install -y --no-install-recommends \
        docker.io docker-compose-v2 rootlesskit uidmap slirp4netns dbus-user-session \
        systemd-resolved /tmp/runner.deb; \
    scratch=$(mktemp -d); \
    curl -fsSL --retry 3 "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-x64" -o "$scratch/mise"; \
    printf '%s  %s\n' "$MISE_SHA256" "$scratch/mise" | sha256sum --strict --check; \
    install -m 0755 "$scratch/mise" /usr/local/bin/mise; \
    systemctl --root=/ disable docker.service docker.socket containerd.service systemd-resolved.service; \
    rm -rf "$scratch" /var/lib/apt/lists/*; \
    rm -f /usr/sbin/policy-rc.d /etc/ssh/ssh_host_*; \
    truncate -s 0 /etc/machine-id
