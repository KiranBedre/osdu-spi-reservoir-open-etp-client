#!/bin/sh
# Build the shipped REST API runtime image (devops/osdu/docker/Dockerfile.runtime)
# from a dist.tgz under a given tag, the same way push_runtime_image does.
#
# CI jobs that bring up devops/osdu/docker-compose/docker-compose.yml call this
# with a job-unique tag and export RDMS_REST_RUNTIME_IMAGE to it. The compose
# file only builds its `image:` when the daemon does not have it, and the jobs
# share the runner host's daemon, so a fixed image name would make a recycled
# runner serve whatever build a previous job (any branch) left behind.
#
# usage: devops/scripts/build-rest-image.sh <image:tag> [dist.tgz]
set -eu

image="${1:?usage: build-rest-image.sh <image:tag> [dist.tgz]}"
dist="${2:-dist.tgz}"

exec docker build -t "${image}" \
  --file devops/osdu/docker/Dockerfile.runtime \
  --build-arg DIST="${dist}" \
  --build-arg GIT_COMMIT_HASH="${CI_COMMIT_SHA:-unknown}" \
  --build-arg GIT_COMMIT_TIMESTAMP="${CI_COMMIT_TIMESTAMP:-unknown}" \
  --build-arg BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  .
