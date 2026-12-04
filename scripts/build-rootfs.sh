#!/usr/bin/env bash
set -euo pipefail

# Build a custom linux/arm64 Docker/OCI image into an .erofs or .ext4 rootfs image
# compatible with pithings/unkernel (aarch64 userland via kwemu).

if [[ "${1:-}" == "--help" || "$#" -lt 2 ]]; then
  cat <<'EOF'
Usage: ./scripts/build-rootfs.sh <dockerfile-dir> <output-file.erofs|output-file.ext4> [image-size-mb]

Builds a linux/arm64 container image and converts its rootfs into a read-only
.erofs (recommended, requires mkfs.erofs) or .ext4 (requires mkfs.ext4) image
along with a SHA-256 JSON manifest for unkernel custom distro loading.

Example:
  ./scripts/build-rootfs.sh ./examples/python-agent ./dist/python-agent.erofs
  ./scripts/build-rootfs.sh ./examples/python-agent ./dist/python-agent.ext4 256
EOF
  exit 0
fi

DOCKER_CTX="$1"
OUTPUT_FILE="$2"
SIZE_MB="${3:-256}"
IMAGE_TAG="unkernel-rootfs-tmp:$(date +%s)"
WORKDIR="$(mktemp -d)"

cleanup() {
  rm -rf "$WORKDIR"
  docker rm -f "$CID" >/dev/null 2>&1 || true
  docker rmi -f "$IMAGE_TAG" >/dev/null 2>&1 || true
}
CID=""
trap cleanup EXIT

mkdir -p "$(dirname "$OUTPUT_FILE")" "$WORKDIR/rootfs"

echo "[1/4] Building linux/arm64 OCI image from $DOCKER_CTX ..."
docker buildx build --platform=linux/arm64 --load -t "$IMAGE_TAG" "$DOCKER_CTX"

echo "[2/4] Exporting container rootfs ..."
CID="$(docker create --platform=linux/arm64 "$IMAGE_TAG")"
docker export "$CID" | tar -x -C "$WORKDIR/rootfs"

echo "[3/4] Packing rootfs into $OUTPUT_FILE ..."
case "$OUTPUT_FILE" in
  *.erofs)
    command -v mkfs.erofs >/dev/null 2>&1 || { echo "Error: mkfs.erofs not found (install erofs-utils)"; exit 1; }
    mkfs.erofs -zlz4hc "$OUTPUT_FILE" "$WORKDIR/rootfs"
    ;;
  *.ext4)
    command -v mkfs.ext4 >/dev/null 2>&1 || { echo "Error: mkfs.ext4 not found (install e2fsprogs)"; exit 1; }
    truncate -s "${SIZE_MB}M" "$OUTPUT_FILE"
    mkfs.ext4 -F -d "$WORKDIR/rootfs" "$OUTPUT_FILE"
    ;;
  *)
    echo "Error: output file must end with .erofs or .ext4"
    exit 1
    ;;
esac

echo "[4/4] Writing manifest ${OUTPUT_FILE}.json ..."
SHA256="$(sha256sum "$OUTPUT_FILE" | awk '{print $1}')"
BYTES="$(stat -c%s "$OUTPUT_FILE")"
NAME="$(basename "$OUTPUT_FILE")"

cat > "${OUTPUT_FILE}.json" <<EOF
{
  "name": "${NAME}",
  "arch": "aarch64",
  "sha256": "${SHA256}",
  "size": ${BYTES}
}
EOF

echo "Done: $OUTPUT_FILE (${BYTES} bytes, sha256=${SHA256})"
