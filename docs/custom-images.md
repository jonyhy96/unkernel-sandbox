# Custom Base Images & S3 / 9p Storage Guide

## 1. Custom Base Images (`linux/arm64` → `.erofs` / `.ext4`)

Because `pithings/unkernel` runs a real Linux 7.x kernel compiled to WebAssembly (`unkernel.wasm`) and executes user-space ELF binaries through **`kwemu`** (`aarch64` / `riscv64`), any standard **`linux/arm64`** Docker image can be converted into a custom sandbox base image.

### Constraints
- Target architecture must be **`linux/arm64`** (or `riscv64`). `x86_64` binaries are not supported by `kwemu`.
- Only userland rootfs is replaced; kernel modules (`.ko`) and full `systemd` boot chains are not needed.

### Example `Dockerfile`

```dockerfile
FROM --platform=linux/arm64 python:3.12-alpine
RUN apk add --no-cache bash git curl jq
WORKDIR /workspace
```

Build and convert:

```bash
./scripts/build-rootfs.sh ./my-image ./dist/python-agent.erofs
```

Upload `python-agent.erofs` to HTTP/S3 (with Range request support) and pass the descriptor to `Sandbox.create`:

```js
const sandbox = await Sandbox.create({
  image: {
    name: "python-agent",
    url: "https://cdn.example.com/images/python-agent.erofs",
    sha256: "<sha256-from-manifest>",
    size: 84213760,
  },
});
```

---

## 2. Mounting S3-Backed Directories (Two Modes)

Never install S3 FUSE or put S3 credentials inside the guest VM. Instead, keep credentials strictly on the host/pod layer and expose tenant-isolated directories over `9p`:

### Mode A: Kubernetes S3 FUSE CSI + `MountGuard` (Host Directory → `9p`)
1. Mount your S3 bucket onto the worker Pod via AWS Mountpoint for S3 CSI or JuiceFS CSI (e.g. `/mnt/s3-csi`).
2. Start `unkernel-sandbox` with `--s3-fuse-dir /mnt/s3-csi` (read-only by default; add `--s3-fuse-rw` or `S3_FUSE_RW=true` to allow writable mounts and safe automatic tenant subdirectory creation).
3. `MountGuard` validates every requested mount against path traversal (`..`) and symlink escapes (`realpath`), confining each tenant strictly to `/mnt/s3-csi/<tenantId>/...`. Per-mount `{ subpath, readOnly: true }` overrides are supported on writable servers; requesting `readOnly: false` on a read-only server fails fast with HTTP `403`.

### Mode B: Pure-Userspace `S3VirtualFs` (No CSI / No Privileged Daemon)
Use `S3VirtualFs` directly in Node.js with an S3 client, tenant prefix, read-only enforcement, and an LRU cache—zero FUSE plugins required on Kubernetes nodes.

> **Tip**: Keep high-frequency random writes (Git repos, SQLite, `pip`/`npm` installs) inside `/workspace` (`ext4` overlay), and use `/mnt/s3` for read-only datasets or sequential outputs.
