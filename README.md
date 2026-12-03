# AWS Management Dashboard

Simple, clean, minimal AWS dashboard that translates technical AWS metrics into plain-English insights for management.

## Screens

- `/` redirects to Overview
- `/overview` — resource health and what needs a decision. Demo data until Rescan on that page
- `/resources` — EC2, RDS, S3, disks, snapshots, and network inventory with search and filters
- `/resources/[id]` — utilization and a plain-English recommendation for one resource
- `/users` — SSM users and SSO users in separate lists (demo data until Rescan on that page)
- `/monitoring` — EC2, RDS, and S3 health lists (separate tables, demo data until Rescan on that page)
- `/alarms` — CloudWatch alarms in plain English, one list per service (demo data until Rescan on that page)

## Run

```bash
npm install
npm run dev
```

Open http://localhost:3003. The port is pinned in both the `dev` and `start` scripts.

Production:

```bash
npm run build
npm start
```

## Docker

On the Ubuntu VM, install Docker Engine and enable it so a reboot starts the containers again:

```bash
sudo systemctl enable --now docker
```

Clone this repo, then from the repo root:

```bash
./scripts/up.sh
```

The first run asks which host port to publish (default 3003) and whether to store AWS keys in `.env`. Answering no starts the dashboard on demo data. The secret is not printed. `.env` stays on the VM disk, mode `600`, and is not committed.

The container always listens on port 3003. Only the published host port changes. `restart: unless-stopped` brings that container back after a crash or a reboot. A restart does not repeat the last Rescan.

Attention mail is sent by the running container, not by Rescan. Every day at 6:00 IST, ITS receives one mail per resource that needs action. On Mondays at the same time, the overview goes to the weekly address. If the container was down at 6:00 and comes back later that day, that day's mail still goes out once.

To change the port or the keys:

```bash
./scripts/up.sh --setup
```

Run these from the repo root, in the same directory as `docker-compose.yml`. They use the `.env` file that `./scripts/up.sh` created. A restart clears the in-memory scan, so press Rescan again for live data.

```bash
# Start the existing container
docker compose up -d

# Rebuild the image after code changes, then recreate the container
docker compose up -d --build

# Stop the container and leave it in place
docker compose stop

# Start a stopped container without rebuilding
docker compose start

# Restart the running container
docker compose restart

# Stop and remove the container and its network. The image and .env stay.
docker compose down

# Status, including healthy or unhealthy
docker compose ps

# App health. Expect HTTP/1.1 200 and a body of ok.
curl -sS http://127.0.0.1:${APP_PORT:-3003}/api/health

# Follow logs. Ctrl-C stops following and leaves the container running.
docker compose logs -f dashboard
```

`docker compose ps` should show the dashboard on port 3003. If that list is empty while something is already listening on 3003, the CLI is pointed at a different engine, often Docker Desktop. Point it at the engine on this machine, then run the commands above again:

```bash
export DOCKER_HOST=unix:///var/run/docker.sock
```

## Data

The dashboard starts on demo data from `lib/mock-data.ts` until `.env.local` has `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_REGION`. Temporary keys (access key starting with `ASIA`) also need `AWS_SESSION_TOKEN`. The file is loaded by the server and the secret is never sent to the browser.

Loading the file does not scan AWS. Each page has its own Rescan button, and only that click calls its API: Overview and Resources use `GET /api/resources?refresh=1`, Users uses `GET /api/users?refresh=1`, Monitoring uses `GET /api/monitoring?refresh=1`, and Alarms uses `GET /api/alarms?refresh=1`. Read-only policies: `iam/users-readonly.json`, `iam/monitoring-readonly.json`, `iam/alarms-readonly.json`.

Alarms read `DescribeAlarms` and `DescribeAlarmHistory`. Sentences are templates, not parsed emails. History is limited to 14 days. Cache TTL is `ALARMS_CACHE_TTL_MS` (default 2 minutes). `ALARMS_REGIONS` or `MONITORING_REGIONS` can limit the scan. The module does not create, edit, or silence alarms.

Monitoring asks CloudWatch `GetMetricData` for one `Average` over the whole window (24 hours, 7, 14, or 30 days). It does not average raw points in the app. S3 size and object count are the latest daily storage metric. Results cache in memory (`MONITORING_CACHE_TTL_MS`, default 6 hours). `MONITORING_REGIONS` is an optional comma-separated allow-list.

## Notes

- Rename on Resources is a local demo. Live mapping: EC2 Name tag, RDS instance identifier. S3 buckets cannot be renamed.
- The first Rescan of Resources can take 1–2 minutes. A later visit reuses that result until Rescan is clicked again.
