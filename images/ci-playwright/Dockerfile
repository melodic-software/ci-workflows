# syntax=docker/dockerfile:1.19.0@sha256:b6afd42430b15f2d2a4c5a02b919e98a525b785b1aaff16747d2f623364e39b6
FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199

LABEL org.opencontainers.image.title="ci-playwright" \
      org.opencontainers.image.description="Slim deterministic Playwright Chromium and H.264 evidence capture image for non-bwrap verification jobs" \
      org.opencontainers.image.source="https://github.com/melodic-software/ci-workflows"

ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN apt-get update \
    && dpkg-query -W -f='${db:Status-Abbrev} ${binary:Package}\n' \
      | awk '$1 == "ii" {print $2}' \
      | xargs -r apt-get install -y --no-install-recommends --only-upgrade \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      ffmpeg \
      git \
      jq \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/*

USER 1001:1001
