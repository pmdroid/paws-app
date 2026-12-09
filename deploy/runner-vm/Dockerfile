FROM ghcr.io/boldsoftware/exeuntu26@sha256:fd8e5fac7be8a18f69a542aa6aecb81ce75f1edce611898dbb8d125f868ddaf3

LABEL org.opencontainers.image.source="https://github.com/pmdroid/paws-app"

USER root
ARG TAILSCALE_VERSION
ARG TAILSCALE_SHA256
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
    tailscale="tailscale_${TAILSCALE_VERSION}_amd64"; \
    curl -fsSL --retry 3 "https://pkgs.tailscale.com/stable/${tailscale}.tgz" -o "$scratch/tailscale.tgz"; \
    printf '%s  %s\n' "$TAILSCALE_SHA256" "$scratch/tailscale.tgz" | sha256sum --strict --check; \
    tar -xzf "$scratch/tailscale.tgz" -C "$scratch" --strip-components=1 \
        "$tailscale/tailscale" "$tailscale/tailscaled" \
        "$tailscale/systemd/tailscaled.service" "$tailscale/systemd/tailscaled.defaults"; \
    install -m 0755 "$scratch/tailscale" /usr/bin/tailscale; \
    install -m 0755 "$scratch/tailscaled" /usr/sbin/tailscaled; \
    install -m 0644 "$scratch/systemd/tailscaled.service" /etc/systemd/system/tailscaled.service; \
    install -m 0644 "$scratch/systemd/tailscaled.defaults" /etc/default/tailscaled; \
    curl -fsSL --retry 3 "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-x64" -o "$scratch/mise"; \
    printf '%s  %s\n' "$MISE_SHA256" "$scratch/mise" | sha256sum --strict --check; \
    install -m 0755 "$scratch/mise" /usr/local/bin/mise; \
    systemctl --root=/ disable docker.service docker.socket containerd.service systemd-resolved.service; \
    rm -rf "$scratch" /var/lib/apt/lists/* /var/lib/tailscale; \
    rm -f /usr/sbin/policy-rc.d /etc/ssh/ssh_host_*; \
    install -d -m 0700 /var/lib/tailscale; \
    truncate -s 0 /etc/machine-id
