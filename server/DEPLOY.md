# Deploying the collab server to Azure

Run the [collaboration server](index.mjs) as a single always-on Node process.
Hocuspocus keeps active Yjs documents in memory. Multiple replicas would need a
way to synchronize them. Keep SQLite and the part assets on a persistent local disk.

This example uses an Azure `Standard_B1s` VM (1 vCPU, 1 GiB RAM), a 30 GB Standard SSD
and a public IP. Adjust the size for your workload.

## Prerequisites

- `az` CLI logged in (`az login`) to the right subscription.
- A subdomain you control. Replace `collab.example.org` below with your own host.
  Set the same hostname in the Caddy site block of a local copy of
  [cloud-init.yaml](cloud-init.yaml) before provisioning.

## 1. Provision the VM

Run these commands from the directory containing your copy of `cloud-init.yaml`.

```bash
az group create -n oip-collab -l eastus

az vm create \
  -g oip-collab -n oip-collab-vm \
  --image Ubuntu2404 \
  --size Standard_B1s \
  --admin-username azureuser \
  --generate-ssh-keys \
  --custom-data cloud-init.yaml \
  --public-ip-sku Standard \
  --storage-sku StandardSSD_LRS \
  --os-disk-size-gb 30

# open HTTP (for the Let's Encrypt challenge) + HTTPS/WSS
az vm open-port -g oip-collab -n oip-collab-vm --port 80,443 --priority 1001
```

Note the VM's `publicIpAddress`. Set the following variables in your local shell,
substituting your VM address and domain.

```bash
HOST='azureuser@<publicIpAddress>'
DOMAIN=collab.example.org
```

## 2. Point DNS at the VM

Add an A record pointing the subdomain to the VM's public IP. For the
[Cloudflare configuration](../docs/cdn-runbook.md), choose **DNS only**.
Caddy on the VM handles TLS and WebSocket upgrades. Check that
`nslookup "$DOMAIN"` returns the VM address and that cloud-init has finished.

## 3. Deploy the app code

From the repository root, run [deploy.sh](deploy.sh) with the host and domain
you set above. It uploads `server/`, installs production dependencies, installs the
backup timer, restarts the service and checks the WebSocket handshake. Enable
the service at boot on the first deployment.

```bash
HOST="$HOST" DOMAIN="$DOMAIN" bash server/deploy.sh
ssh "$HOST" 'sudo systemctl enable oip-collab.service'
```

Use the same deployment command for updates. The script defaults to the SSH alias
`oip-collab` and the project's public collaboration domain if you omit the overrides.

## 4. Verify

```bash
ssh "$HOST" 'systemctl status oip-collab --no-pager'
curl -fsS "https://$DOMAIN/healthz"
```

Look for an active service, a health response with `ok: true` and a successful
WebSocket upgrade (HTTP 101) in the deploy output. To inspect logs, run
`ssh "$HOST" 'sudo journalctl -u oip-collab -f'`.

## 5. Connect the editor

In **Settings > Collaboration > Live editing > Collaboration server**, enter your WebSocket URL
(for example, `wss://collab.example.org`). To make it the default for your own build,
set `VITE_COLLAB_URL` before building. A room link can specify its own server.
See [server selection](../docs/collab.md#configuration).

## Operations

### Part assets

[The asset service](assets.mjs) stores embedded models in `/var/lib/oip-collab/assets/`.
Anyone with an asset's hash can download it at `/assets/<sha256>`. Uploads require
a room's edit secret. The default limits are 25 MiB per file (`MAX_ASSET_MB`) and
200 MiB per IP per hour (`MAX_ASSET_MB_PER_IP_HOUR`). If you move `ASSET_DIR`, keep
it under `ReadWritePaths` and set `ASSETS` for the backup service. The daily cleanup
removes files at least a day old that no stored room or snapshot references.

Check the asset route after deployment. For a missing hash, expect a 404 with
`x-oip-asset-store: 1`. The editor waits for that header before writing asset references.

```bash
curl -I "https://$DOMAIN/assets/$(printf '%064d' 0)"
```

### Backups

The [timer](systemd/oip-collab-backup.timer) schedules a daily backup
at 03:30 UTC with up to ten minutes of jitter. [backup.sh](backup.sh) keeps the latest
14 compressed SQLite backups in `/var/lib/oip-collab/backups/` and copies new part assets
into `backups/assets/`. It keeps old assets because older snapshots may reference them.

Room backups contain private projects. Store off-machine copies outside the checkout
in a restricted directory. Include the assets when copying the database.

```bash
ssh "$HOST" 'systemctl list-timers oip-collab-backup.timer'
ssh "$HOST" 'sudo systemctl start oip-collab-backup.service'
backup_dir="$(mktemp -d)"
scp -r "$HOST:/var/lib/oip-collab/backups" "$backup_dir/"
```

### Retired part shapes

Before removing a kind from `RETIRED_SHAPE_KINDS` in
[partUpgrade.ts](../src/core/parts/partUpgrade.ts), check a recent backup. The tool
checks the grace period in Git and scans every room and snapshot. Remove a kind
only when the report says `REMOVABLE`. Replace `<stamp>` with the backup timestamp.

```bash
gzip -dc "$backup_dir/backups/collab-<stamp>.sqlite.gz" > "$backup_dir/rooms.sqlite"
npm run retired-kinds -- --db "$backup_dir/rooms.sqlite"
```

### Restore a single room

By default, the server takes a snapshot of a changed room
at most once every 30 minutes and keeps the newest 24. Coordinate a maintenance window
with editors. Back up the database first. Replace `<doc name>` with the `r-<hash>` value
from the view link. Choose the snapshot ID from the first query and use it in the second.

```bash
ssh "$HOST"
sudo systemctl start oip-collab-backup.service
sudo systemctl stop oip-collab
sudo sqlite3 /var/lib/oip-collab/collab.sqlite \
  "SELECT id, datetime(ts/1000,'unixepoch') FROM snapshots WHERE name='<doc name>' ORDER BY ts DESC;"
sudo sqlite3 /var/lib/oip-collab/collab.sqlite \
  "UPDATE documents SET data=s.data FROM snapshots AS s
   WHERE s.id=<chosen id> AND s.name=documents.name AND documents.name='<doc name>';
   SELECT changes();"
sudo systemctl start oip-collab
```

The update should report one changed row. A zero means the snapshot ID and room did
not match an existing document. Check the service and verify the restored project
before editors reconnect. Cached changes in other browser profiles can merge back in.

### Service settings

Set these with `Environment=` lines in `/etc/systemd/system/oip-collab.service`.
[The server](index.mjs) uses the following defaults.

| Setting | Default | Meaning |
| --- | ---: | --- |
| `MAX_DOC_MB` | 25 | Maximum document and WebSocket frame size in MiB |
| `MAX_AWARENESS_KB` | 256 | Maximum presence message size in KiB |
| `MAX_CONNS_PER_IP` | 32 | Connections per IP or IPv6 /64 |
| `MAX_NEW_ROOMS_PER_IP_HOUR` | 60 | New rooms per IP per hour |
| `MAX_VISITOR_COMMENTS_PER_IP_HOUR` | 60 | Comment requests from view-only links per IP per hour |
| `MAX_VISITOR_COMMENTS_PER_ROOM_HOUR` | 200 | Comment requests from view-only links per room per hour |
| `ROOM_TTL_DAYS` | 90 | Days before an idle room expires. Use 0 to disable expiry. |
| `SNAPSHOT_MINUTES` | 30 | Minimum interval between snapshots. Use 0 to disable snapshots. |
| `SNAPSHOT_KEEP` | 24 | Snapshots retained per room |

**The server listens on `127.0.0.1` only** (`HOST`, default `127.0.0.1`). Caddy on the same VM is
the only way in, and the per-IP limits trust `X-Forwarded-For` only from a loopback peer, so
port 1234 must never be reachable from outside. Caddy has to proxy to `127.0.0.1:1234`, not
`localhost:1234` (which may resolve to `::1` first). `deploy.sh` rewrites a Caddyfile that says
`localhost`.

**Optional: dedicated data disk.** The DB on the OS disk is durable (managed disk, survives
restarts) and fine for this scale. For isolation, attach a data disk
(`az vm disk attach --new ...`), mount it at `/var/lib/oip-collab`, and `chown oip:oip` it
before starting the service.

**Patching**: `sudo apt update && sudo apt upgrade` periodically, or
enable `unattended-upgrades`.
