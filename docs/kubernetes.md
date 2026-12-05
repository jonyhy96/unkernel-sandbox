# Kubernetes Deployment & Usage Guide

Because `unkernel-sandbox` runs Linux 7.x inside WebAssembly (`pithings/unkernel`), it requires **zero `/dev/kvm`, zero bare-metal nodes, and zero privileged containers**. Any standard Kubernetes cluster (EKS, ACK, GKE, AKS, Serverless Pods) can run it with `runAsNonRoot: true`, `readOnlyRootFilesystem: true`, and `capabilities.drop: [ALL]`.

---

## Choosing the Right K8s Topology

> **Important**: A running `unkernel` VM lives in memory inside the Worker Pod that created it. If you scale Worker Pods to `replicas > 1` behind a plain round-robin Service, subsequent `exec` / `files` calls for `sbx_xxx` would land on the wrong Pod (`404`) unless routed to the owning Pod.

Pick one of three production topologies based on your scale:

### Pattern 1: Sidecar-per-Agent-Pod (Recommended — Zero Routing Complexity)

Run `unkernel-sandbox` as a **sidecar container** inside your Agent Deployment Pod:

```yaml
containers:
  - name: my-agent
    image: my-org/coding-agent:latest
    env:
      - name: UNKERNEL_SANDBOX_URL
        value: "http://127.0.0.1:8080"
  - name: sandbox-sidecar
    image: ghcr.io/jonyhy96/unkernel-sandbox:latest
    args: ["serve", "--port", "8080", "--host", "127.0.0.1", "--backend", "unkernel"]
    securityContext:
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities: { drop: ["ALL"] }
```

- **Why it shines**: Your Agent connects over `127.0.0.1:8080` (via SDK or HTTP MCP `http://127.0.0.1:8080/mcp`), zero sticky-session routing needed, HPA scaling of Agent Pods automatically scales sandbox capacity 1:1.

---

### Pattern 2: Shared Cluster Service (Single Worker Replica — Dev / Team Scale)

Apply [`deploy/k8s/deployment.yaml`](../deploy/k8s/deployment.yaml) (with `replicas: 1`, e.g., 4 vCPU / 8 GiB RAM handles ~20–50 concurrent sandboxes) and [`deploy/k8s/service.yaml`](../deploy/k8s/service.yaml).

Other Pods in the cluster call:
- **SDK / REST**: `http://unkernel-sandbox.<ns>.svc.cluster.local/v1/sandboxes`
- **MCP over HTTP**: `http://unkernel-sandbox.<ns>.svc.cluster.local/mcp`

---

### Pattern 3: Multi-Replica StatefulSet Worker Pool (Enterprise / Multi-Tenant Scale)

For hundreds to thousands of concurrent sandboxes:

1. Deploy `unkernel-sandbox` workers as a **`StatefulSet` + Headless Service** (`worker-0.unkernel-sandbox-headless`, `worker-1...`).
2. Put a thin stateless **Gateway / Router** in front that stores `sandboxId -> workerPodHost` in Redis (or routes by `sandboxId` prefix / consistent hash).
3. Persist paused snapshots (`pause()` / `resume()`) to shared **S3 / OSS** so a sandbox paused on `worker-0` can be resumed on any worker Pod.
4. Mount tenant S3 datasets via an **S3 FUSE CSI Driver** (e.g. AWS Mountpoint for S3 CSI or JuiceFS CSI) at `/mnt/s3-csi` and pass `--s3-fuse-dir /mnt/s3-csi` (add `--s3-fuse-rw` for writable mounts with safe tenant subdir auto-creation) so `MountGuard` confines each tenant to `/mnt/s3-csi/<tenantId>/`.
5. For high-sensitivity multi-tenant workloads, set `runtimeClassName: gvisor` on the worker Pod spec for defense-in-depth (**Linux Guest → Wasm/V8 → gVisor**).
