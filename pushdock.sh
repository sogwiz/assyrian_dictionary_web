#!/usr/bin/env bash
set -euo pipefail

# Production Droplet runs linux/amd64; use buildx so Apple Silicon Macs don't push arm64.
docker buildx build --platform linux/amd64 -t sogwiz/sargonsays --push .

