// Fills one daily alert from CloudWatch and, when allowed, a fixed SSM read.

import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { GetCommandInvocationCommand, SendCommandCommand, SSMClient } from "@aws-sdk/client-ssm";
import { accountClientConfig } from "./aws";
import type { ActOnTarget, ResourceAlert } from "./resource-alert";
import { formatBytes, formatPercent, parseFolders, parseProcesses, trimNumber } from "./resource-alert";

export interface AlertScan {
  instances?: readonly AlertServer[];
  databases?: readonly AlertDatabase[];
}

interface AlertServer {
  id: string;
  region: string;
  type?: string;
  az?: string;
  status?: string;
  diskGb?: number;
  diskUsedPct: number | null;
  cpuAvg7d: number | null;
}

interface AlertDatabase {
  id: string;
  region: string;
  engine?: string;
  class?: string;
  storageGb?: number | null;
  storageUsedPct: number | null;
  cpuAvg7d: number | null;
  connectionPct: number | null;
}

const HOST_DOCUMENT = "AAA-ReadHostUsage";

export async function loadResourceAlert(target: ActOnTarget, scan: AlertScan): Promise<ResourceAlert> {
  if (target.type === "Database") return describeDatabase(target, scan);
  if (target.type === "Server") return describeServer(target, scan);
  return describeScaling(target);
}

async function describeDatabase(target: ActOnTarget, scan: AlertScan): Promise<ResourceAlert> {
  const db = (scan.databases ?? []).find((item) => item.id === target.id && item.region === target.region);
  const metrics = await readMetrics(target.region, "AWS/RDS", "DBInstanceIdentifier", target.id, [
    "FreeStorageSpace",
    "DatabaseConnections",
    "WriteIOPS",
    "CPUUtilization",
  ]);
  const allocated = db?.storageGb ?? null;
  const freeBytes = metrics.FreeStorageSpace;
  let usedGb: number | null = null;
  let freeGb: number | null = null;
  let diskPct = db?.storageUsedPct ?? null;
  if (allocated != null && freeBytes != null) {
    freeGb = freeBytes / 1073741824;
    usedGb = Math.max(0, allocated - freeGb);
    diskPct = allocated > 0 ? (usedGb / allocated) * 100 : diskPct;
  } else if (allocated != null && diskPct != null) {
    usedGb = (allocated * diskPct) / 100;
    freeGb = allocated - usedGb;
  }
  const cpuHot = (db?.cpuAvg7d ?? 0) >= 80;
  const disk = target.reasons.includes("disk-space");
  const windows = cpuHot ? await cpuWindows(target.region, "AWS/RDS", "DBInstanceIdentifier", target.id, db?.cpuAvg7d ?? null) : undefined;
  const critical = (diskPct != null && diskPct >= 85) || cpuHot;
  const headline = headlineFor({
    cpu: cpuHot ? windows?.[0] ?? formatPercent(db?.cpuAvg7d ?? metrics.CPUUtilization ?? 0) : null,
    disk: disk && diskPct != null ? formatPercent(diskPct) : null,
    connections: !disk && !cpuHot && target.reasons.includes("under-provisioned") ? formatPercent(db?.connectionPct ?? 0) : null,
    scaling: false,
  });
  const rows: Array<[string, string]> = [];
  if (disk) {
    if (usedGb != null) rows.push(["Used", `${trimNumber(usedGb)} GB`]);
    if (allocated != null) rows.push(["Allocated", `${trimNumber(allocated)} GB`]);
    if (freeGb != null) rows.push(["Free", `${trimNumber(freeGb)} GB`]);
    if (metrics.DatabaseConnections != null) rows.push(["Connections", trimNumber(metrics.DatabaseConnections)]);
    if (metrics.WriteIOPS != null) rows.push(["Write", `${trimNumber(metrics.WriteIOPS)} IOPS`]);
  } else if (!cpuHot && metrics.DatabaseConnections != null) {
    rows.push(["Connections", trimNumber(metrics.DatabaseConnections)]);
  }
  const meta = ["Database", db?.engine, db?.class, target.region].filter(Boolean).join(" · ");
  return {
    name: target.name,
    id: target.id,
    meta,
    critical,
    figure: headline.figure,
    unit: headline.unit,
    subjectTail: headline.tail,
    rows,
    windows: cpuHot ? windows : undefined,
  };
}

async function describeServer(target: ActOnTarget, scan: AlertScan): Promise<ResourceAlert> {
  const server = (scan.instances ?? []).find((item) => item.id === target.id && item.region === target.region);
  const cpu = target.reasons.includes("under-provisioned");
  const disk = target.reasons.includes("disk-space");
  const scaling = target.reasons.includes("auto-scaling");
  const windows = cpu ? await cpuWindows(target.region, "AWS/EC2", "InstanceId", target.id, server?.cpuAvg7d ?? null) : undefined;
  const rows: Array<[string, string]> = [];
  let folders: Array<[string, string]> | undefined;
  if (disk && server?.diskGb && server.diskUsedPct != null) {
    const used = (server.diskGb * server.diskUsedPct) / 100;
    rows.push(["Used", `${trimNumber(used)} GB`]);
    rows.push(["Allocated", `${trimNumber(server.diskGb)} GB`]);
    rows.push(["Free", `${trimNumber(server.diskGb - used)} GB`]);
  }
  if (disk) {
    const output = await hostUsage(target.region, target.id, "disk");
    if (output) folders = parseFolders(output).map((row) => [row.path, formatBytes(row.bytes)]);
  }
  if (scaling) {
    rows.push(["Auto-scaling", "enabled"]);
    if (target.notes[0]) rows.push(["Group", target.notes[0]]);
  }
  let processes: Array<[string, string, string]> | undefined;
  if (cpu) {
    const output = await hostUsage(target.region, target.id, "cpu");
    if (output) {
      processes = parseProcesses(output).map((row) => [row.pid, row.name, formatPercent(Number(row.cpu))]);
    }
  }
  const cpuFigure = windows?.[0] ?? (server?.cpuAvg7d != null ? formatPercent(server.cpuAvg7d) : null);
  const diskFigure = disk && server?.diskUsedPct != null ? formatPercent(server.diskUsedPct) : null;
  const headline = headlineFor({ cpu: cpu ? cpuFigure : null, disk: diskFigure, connections: null, scaling });
  const meta = ["Server", server?.type, server?.az || target.region].filter(Boolean).join(" · ");
  return {
    name: target.name,
    id: target.id,
    meta,
    critical: cpu && ((server?.cpuAvg7d ?? 0) >= 80 || (server?.status === "critical")),
    figure: headline.figure,
    unit: headline.unit,
    subjectTail: headline.tail,
    rows,
    windows: cpu ? windows : undefined,
    folders,
    processes,
  };
}

function describeScaling(target: ActOnTarget): ResourceAlert {
  return {
    name: target.name,
    id: target.id,
    meta: `Auto Scaling group · ${target.region}`,
    critical: false,
    figure: "Enabled",
    unit: "auto-scaling",
    subjectTail: "Auto-scaling",
    rows: [["Auto-scaling", "enabled"]],
  };
}

function headlineFor(input: { cpu: string | null; disk: string | null; connections: string | null; scaling: boolean }): { figure: string; unit: string; tail: string } {
  if (input.cpu) return { figure: input.cpu, unit: "CPU", tail: `CPU ${input.cpu}` };
  if (input.disk) return { figure: input.disk, unit: "disk", tail: `Disk ${input.disk}` };
  if (input.connections) return { figure: input.connections, unit: "connections", tail: `Connections ${input.connections}` };
  if (input.scaling) return { figure: "Enabled", unit: "auto-scaling", tail: "Auto-scaling" };
  return { figure: "Attention", unit: "", tail: "Attention" };
}

async function cpuWindows(
  region: string,
  namespace: string,
  dimension: string,
  id: string,
  weekFallback: number | null
): Promise<[string, string, string]> {
  const now = new Date();
  const dims = [{ Name: dimension, Value: id }];
  const [week, day, hour] = await Promise.all([
    metricPoint(region, namespace, "CPUUtilization", dims, new Date(now.getTime() - 7 * 86400000), now, 604800),
    metricPoint(region, namespace, "CPUUtilization", dims, new Date(now.getTime() - 86400000), now, 86400),
    metricPoint(region, namespace, "CPUUtilization", dims, new Date(now.getTime() - 3600000), now, 3600),
  ]);
  return [formatPercent(week ?? weekFallback ?? 0), day == null ? "—" : formatPercent(day), hour == null ? "—" : formatPercent(hour)];
}

async function readMetrics(region: string, namespace: string, dimension: string, id: string, names: string[]): Promise<Record<string, number | null>> {
  const now = new Date();
  const dims = [{ Name: dimension, Value: id }];
  const out: Record<string, number | null> = {};
  await Promise.all(
    names.map(async (name) => {
      out[name] = await metricPoint(region, namespace, name, dims, new Date(now.getTime() - 3600000), now, 300);
    })
  );
  return out;
}

async function metricPoint(
  region: string,
  namespace: string,
  name: string,
  dimensions: { Name: string; Value: string }[],
  start: Date,
  end: Date,
  period: number
): Promise<number | null> {
  try {
    const cw = new CloudWatchClient(accountClientConfig(region));
    const res = await cw.send(
      new GetMetricDataCommand({
        StartTime: start,
        EndTime: end,
        MetricDataQueries: [
          {
            Id: "m",
            MetricStat: { Metric: { Namespace: namespace, MetricName: name, Dimensions: dimensions }, Period: period, Stat: "Average" },
          },
        ],
      })
    );
    const values = res.MetricDataResults?.[0]?.Values ?? [];
    const times = res.MetricDataResults?.[0]?.Timestamps ?? [];
    let latest: number | null = null;
    let latestAt = 0;
    for (let i = 0; i < values.length; i++) {
      const at = times[i]?.getTime?.() ?? 0;
      if (latest == null || at >= latestAt) {
        latest = values[i];
        latestAt = at;
      }
    }
    return latest;
  } catch (error) {
    console.warn("attention metric unavailable:", (error as { name?: string }).name ?? "error");
    return null;
  }
}

async function hostUsage(region: string, instanceId: string, check: "cpu" | "disk"): Promise<string | null> {
  try {
    const ssm = new SSMClient(accountClientConfig(region));
    const sent = await ssm.send(
      new SendCommandCommand({
        InstanceIds: [instanceId],
        DocumentName: HOST_DOCUMENT,
        TimeoutSeconds: check === "disk" ? 180 : 60,
        Parameters: { check: [check] },
      })
    );
    const commandId = sent.Command?.CommandId;
    if (!commandId) return null;
    const deadline = Date.now() + (check === "disk" ? 170_000 : 50_000);
    while (Date.now() < deadline) {
      await delay(3000);
      try {
        const invocation = await ssm.send(new GetCommandInvocationCommand({ CommandId: commandId, InstanceId: instanceId }));
        if (invocation.Status === "Success") return invocation.StandardOutputContent ?? "";
        if (invocation.Status === "Failed" || invocation.Status === "Cancelled" || invocation.Status === "TimedOut") return null;
      } catch (error) {
        if ((error as { name?: string }).name !== "InvocationDoesNotExist") return null;
      }
    }
    return null;
  } catch (error) {
    console.warn("host usage unavailable:", (error as { name?: string }).name ?? "error");
    return null;
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
