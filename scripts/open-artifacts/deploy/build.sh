#!/bin/sh
# Builds the open-artifacts image from the pinned upstream release plus the patches here.
# A patch that no longer fits stops the build.
set -eu
cd "$(dirname "$0")"
VERSION=v0.35.0
COMMIT=9fb2f06029b5cd1d357366551e3c2a844aca0ca0

rm -rf source
git clone --quiet --depth 1 --branch "$VERSION" https://github.com/openartifactsai/open-artifacts source
test "$(git -C source rev-parse HEAD)" = "$COMMIT"
for patch in patches/*.patch; do git -C source apply --verbose "../$patch"; done

# A builder of its own, so the build cannot take the machine from the other services.
docker buildx inspect open-artifacts >/dev/null 2>&1 ||
  docker buildx create --name open-artifacts --driver docker-container \
    --driver-opt cpuset-cpus=0-1 --driver-opt memory=5g >/dev/null
docker buildx build --builder open-artifacts --load --tag "open-artifacts-host:$VERSION-paseo.4" source
docker buildx rm open-artifacts
rm -rf source
