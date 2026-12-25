# syntax=docker/dockerfile:1.19.0@sha256:b6afd42430b15f2d2a4c5a02b919e98a525b785b1aaff16747d2f623364e39b6
FROM mcr.microsoft.com/dotnet/sdk:11.0@sha256:d50f6bd1a60bcc7a16eb0ea542e5663a7ddba5308a35f106c53e5c4465873831

LABEL org.opencontainers.image.title="ci-dotnet" \
      org.opencontainers.image.description="Slim deterministic .NET 11 CI runner image for non-bwrap build and test jobs" \
      org.opencontainers.image.source="https://github.com/melodic-software/ci-workflows"

ENV DEBIAN_FRONTEND=noninteractive \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1 \
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN apt-get update \
    && dpkg-query -W -f='${db:Status-Abbrev} ${binary:Package}\n' \
      | awk '$1 == "ii" {print $2}' \
      | xargs -r apt-get install -y --no-install-recommends --only-upgrade \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      jq \
    && (getent group 1001 >/dev/null || groupadd -g 1001 runner) \
    && (id -u 1001 >/dev/null 2>&1 || useradd -m -u 1001 -g 1001 -s /bin/bash runner) \
    && rm -rf /var/lib/apt/lists/*

USER 1001:1001
