// Findings that AAA emails after a live scan. Pure: no AWS calls and no mail.

import { ec2Provision, rdsProvision } from "./provision";

export const DEFAULT_ALERT_EMAIL_TO = "its@krishagni.com";
export const DISK_ATTENTION_PCT = 80;
export const ATTENTION_DEDUP_MS = 24 * 60 * 60 * 1000;

export type AttentionReason = "disk-space" | "auto-scaling" | "under-provisioned" | "over-provisioned";
export type AttentionType = "Server" | "Database" | "Auto Scaling group";

export interface AttentionInstance {
  id: string;
  name: string;
  state: string;
  region: string;
  cpuAvg7d: number | null;
  diskUsedPct: number | null;
  autoScalingGroup: string | null;
}

export interface AttentionDatabase {
  id: string;
  region: string;
  status: string;
  cpuAvg7d: number | null;
  storageUsedPct: number | null;
  connectionPct: number | null;
}

export interface AttentionAsg {
  name: string;
  region: string;
  enabled: boolean;
}

export interface AttentionFinding {
  id: string;
  name: string;
  type: AttentionType;
  region: string;
  reason: AttentionReason;
  /** CPU %, disk %, connections %, or "auto-scaling enabled". */
  value: string;
  note?: string;
}

export interface AttentionMail {
  subject: string;
  html: string;
  text: string;
}

const CPU_UNDER = 80;
const CPU_OVER = 10;
const STORAGE_UNDER = 85;
const CONNECTIONS_UNDER = 80;

export function alertEmailTo(raw: string | undefined): string[] {
  const source = (raw ?? "").trim() || DEFAULT_ALERT_EMAIL_TO;
  const out: string[] = [];
  for (const part of source.split(",")) {
    const value = part.trim();
    if (value) out.push(value);
  }
  return out;
}

export function alertEmailFrom(raw: string | undefined): string {
  return cleanSetting(raw);
}

export interface SmtpAuth {
  user: string;
  password: string;
}

export interface SmtpSettings {
  host: string;
  port: number;
  /** Implicit TLS, used on port 465. Port 587 starts in clear text and upgrades. */
  secure: boolean;
  /** Require STARTTLS before login. Used for port 587. */
  requireTls: boolean;
  auth: SmtpAuth | null;
  from: string;
  to: string[];
}

/** Reads SMTP settings. The returned warning never includes a password. */
export function readSmtpSettings(env: Record<string, string | undefined>): { settings: SmtpSettings } | { warning: string } {
  const host = cleanSetting(env.SMTP_HOST);
  if (!host) {
    return { warning: "SMTP_HOST is not set, so the attention email was not sent. The scan completed." };
  }
  const port = readPort(env.SMTP_PORT);
  if (port == null) {
    return { warning: "SMTP_PORT must be a port from 1 to 65535, so the attention email was not sent. The scan completed." };
  }
  const mode = readTlsMode(env.SMTP_SECURE, port);
  if (mode == null) {
    return { warning: "SMTP_SECURE must be true or false, so the attention email was not sent. The scan completed." };
  }
  const user = cleanSetting(env.SMTP_USER);
  const password = cleanSetting(env.SMTP_PASSWORD);
  if (Boolean(user) !== Boolean(password)) {
    return {
      warning: "SMTP_USER and SMTP_PASSWORD must both be set, so the attention email was not sent. The scan completed.",
    };
  }
  const from = alertEmailFrom(env.ALERT_EMAIL_FROM);
  if (!from.includes("@")) {
    return {
      warning: "ALERT_EMAIL_FROM is not set to a sender address, so the attention email was not sent. The scan completed.",
    };
  }
  const to = alertEmailTo(cleanSetting(env.ALERT_EMAIL_TO) || undefined);
  if (to.length === 0 || to.some((address) => !address.includes("@"))) {
    return { warning: "ALERT_EMAIL_TO is not a valid address, so the attention email was not sent. The scan completed." };
  }
  return {
    settings: {
      host,
      port,
      secure: mode.secure,
      requireTls: mode.requireTls,
      auth: user ? { user, password } : null,
      from,
      to,
    },
  };
}

function cleanSetting(value: string | undefined): string {
  return (value ?? "").trim().replace(/^['"]|['"]$/g, "");
}

function readPort(raw: string | undefined): number | null {
  const value = cleanSetting(raw);
  if (!value) return 587;
  if (!/^\d+$/.test(value)) return null;
  const port = Number(value);
  if (port < 1 || port > 65535) return null;
  return port;
}

function readTlsMode(raw: string | undefined, port: number): { secure: boolean; requireTls: boolean } | null {
  const value = cleanSetting(raw).toLowerCase();
  const requested = !value ? null : value === "true" || value === "1" || value === "yes" ? true : value === "false" || value === "0" || value === "no" ? false : undefined;
  if (requested === undefined) return null;
  if (port === 465) return { secure: requested !== false, requireTls: false };
  if (requested === false) return { secure: false, requireTls: false };
  return { secure: false, requireTls: true };
}

/** Capacity can still change unless both launch and terminate are suspended. */
export function autoScalingEnabled(suspendedProcesses: readonly string[]): boolean {
  let launch = false;
  let terminate = false;
  for (const name of suspendedProcesses) {
    if (name === "Launch") launch = true;
    if (name === "Terminate") terminate = true;
  }
  return !(launch && terminate);
}

export function findingKey(finding: AttentionFinding): string {
  return [finding.type, finding.region, finding.id, finding.reason].join("\n");
}

export function attentionFindings(input: {
  instances?: readonly AttentionInstance[];
  databases?: readonly AttentionDatabase[];
  autoScalingGroups?: readonly AttentionAsg[];
}): AttentionFinding[] {
  const groups = input.autoScalingGroups ?? [];
  const findings: AttentionFinding[] = [];

  for (const group of groups) {
    if (!group.enabled || !group.name) continue;
    findings.push({
      id: group.name,
      name: group.name,
      type: "Auto Scaling group",
      region: group.region,
      reason: "auto-scaling",
      value: "auto-scaling enabled",
    });
  }

  for (const instance of input.instances ?? []) {
    const name = instance.name || instance.id;
    if (instanceScalingOn(instance, groups)) {
      findings.push({
        id: instance.id,
        name,
        type: "Server",
        region: instance.region,
        reason: "auto-scaling",
        value: "auto-scaling enabled",
        note: instance.autoScalingGroup || undefined,
      });
    }
    if (instance.diskUsedPct != null && Number.isFinite(instance.diskUsedPct) && instance.diskUsedPct >= DISK_ATTENTION_PCT) {
      findings.push({
        id: instance.id,
        name,
        type: "Server",
        region: instance.region,
        reason: "disk-space",
        value: pct("Disk", instance.diskUsedPct),
      });
    }
    const sizing = ec2Provision(instance.state, instance.cpuAvg7d);
    if ((sizing === "Under-provisioned" || sizing === "Over-provisioned") && instance.cpuAvg7d != null) {
      findings.push({
        id: instance.id,
        name,
        type: "Server",
        region: instance.region,
        reason: sizing === "Under-provisioned" ? "under-provisioned" : "over-provisioned",
        value: pct("CPU", instance.cpuAvg7d),
      });
    }
  }

  for (const database of input.databases ?? []) {
    if (database.storageUsedPct != null && Number.isFinite(database.storageUsedPct) && database.storageUsedPct >= DISK_ATTENTION_PCT) {
      findings.push({
        id: database.id,
        name: database.id,
        type: "Database",
        region: database.region,
        reason: "disk-space",
        value: pct("Disk", database.storageUsedPct),
      });
    }
    const sizing = rdsProvision({
      available: database.status === "available",
      cpu: database.cpuAvg7d,
      storageUsedPct: database.storageUsedPct,
      connectionPct: database.connectionPct,
    });
    if (sizing === "Under-provisioned" || sizing === "Over-provisioned") {
      findings.push({
        id: database.id,
        name: database.id,
        type: "Database",
        region: database.region,
        reason: sizing === "Under-provisioned" ? "under-provisioned" : "over-provisioned",
        value: databaseValue(database, sizing),
      });
    }
  }

  findings.sort((a, b) => byLabel(a.name, b.name) || byLabel(a.type, b.type) || byLabel(a.reason, b.reason) || byLabel(a.region, b.region));
  return findings;
}

export function dueFindings(
  findings: readonly AttentionFinding[],
  sent: Readonly<Record<string, number>>,
  now: number
): AttentionFinding[] {
  return findings.filter((finding) => {
    const at = sent[findingKey(finding)];
    return at == null || now - at >= ATTENTION_DEDUP_MS;
  });
}

export function stampSent(
  sent: Readonly<Record<string, number>>,
  findings: readonly AttentionFinding[],
  now: number
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const key of Object.keys(sent)) {
    const at = sent[key];
    if (typeof at === "number" && now - at < ATTENTION_DEDUP_MS) next[key] = at;
  }
  for (const finding of findings) next[findingKey(finding)] = now;
  return next;
}

export function renderAttentionEmail(findings: readonly AttentionFinding[], scannedAt: Date): AttentionMail {
  const groups = groupFindings(findings);
  const actOn: MailRow[] = [];
  const quiet: MailRow[] = [];
  for (const group of groups) {
    const row = mailRow(group);
    if (group.findings.some(isActOn)) actOn.push(row);
    else if (group.findings.some((finding) => finding.reason === "over-provisioned")) quiet.push(row);
  }
  actOn.sort(byRegionThenName);
  quiet.sort(byRegionThenName);

  const headline = headlineFor(actOn.length, quiet.length);
  const subject = `AAA: ${headline}`;
  const when = `Scanned ${scannedAt.toISOString().slice(0, 16).replace("T", " ")} UTC. CPU is the 7-day average.`;
  const footer = "The same resource and reason is not emailed again for 24 hours. AAA reads your account and does not change it.";
  const counts: Array<[string, number]> = [
    ["Disk at or above 80%", countReason(findings, "disk-space")],
    ["Under-provisioned", countReason(findings, "under-provisioned")],
    ["Over-provisioned", countReason(findings, "over-provisioned")],
    ["Auto-scaling enabled", countReason(findings, "auto-scaling")],
  ];

  const text = [
    "AAA",
    "All About AWS",
    "",
    headline,
    when,
    "",
    ...counts.map(([label, count]) => `${label}  ${count}`),
    "",
    ...sectionText("To act on", actOn, true),
    ...sectionText("Over-provisioned", quiet, false),
    footer,
  ].join("\n");

  const html = `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:0;background:#f6f7f9;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f7f9;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #e5e7eb;border-radius:16px;">
          <tr>
            <td style="padding:28px 28px 8px 28px;font-family:Inter,ui-sans-serif,system-ui,sans-serif;">
              <p style="margin:0;font-size:12px;letter-spacing:0.04em;color:#6b7280;">AAA · All About AWS</p>
              <h1 style="margin:14px 0 0 0;font-size:20px;line-height:1.3;font-weight:600;color:#111827;">${escapeHtml(headline)}</h1>
              <p style="margin:6px 0 0 0;font-size:13px;line-height:1.5;color:#6b7280;">${escapeHtml(when)}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 28px 0 28px;">${countTable(counts)}</td>
          </tr>
          ${sectionHtml("To act on", actOn, true)}
          ${sectionHtml("Over-provisioned", quiet, false)}
          <tr>
            <td style="padding:16px 28px 28px 28px;font-family:Inter,ui-sans-serif,system-ui,sans-serif;font-size:12px;line-height:1.5;color:#6b7280;">
              ${escapeHtml(footer)}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
  return { subject, html, text };
}

interface MailRow {
  name: string;
  id: string;
  type: AttentionType;
  region: string;
  detail: string;
}

function groupFindings(findings: readonly AttentionFinding[]): Array<{ findings: AttentionFinding[] }> {
  const groups: Array<{ key: string; findings: AttentionFinding[] }> = [];
  for (const finding of findings) {
    const key = [finding.type, finding.region, finding.id].join("\n");
    let group: { key: string; findings: AttentionFinding[] } | undefined;
    for (const existing of groups) {
      if (existing.key === key) group = existing;
    }
    if (!group) {
      group = { key, findings: [] };
      groups.push(group);
    }
    group.findings.push(finding);
  }
  return groups;
}

function isActOn(finding: AttentionFinding): boolean {
  return finding.reason === "disk-space" || finding.reason === "under-provisioned" || finding.reason === "auto-scaling";
}

function mailRow(group: { findings: AttentionFinding[] }): MailRow {
  const first = group.findings[0];
  return {
    name: first.name,
    id: first.id,
    type: first.type,
    region: first.region,
    detail: detailFor(group.findings),
  };
}

function detailFor(findings: readonly AttentionFinding[]): string {
  const disk = findings.find((finding) => finding.reason === "disk-space");
  const under = findings.find((finding) => finding.reason === "under-provisioned");
  const over = findings.find((finding) => finding.reason === "over-provisioned");
  const scaling = findings.find((finding) => finding.reason === "auto-scaling");
  const parts: string[] = [];
  if (disk && under) {
    pushPart(parts, displayValue(disk.value));
    pushPart(parts, "under-provisioned");
    pushFresh(parts, under.value);
  } else if (under) {
    pushPart(parts, "Under-provisioned");
    pushFresh(parts, under.value);
  } else if (disk) {
    pushPart(parts, displayValue(disk.value));
  }
  if (scaling) {
    pushPart(parts, "Auto-scaling enabled");
    if (scaling.note) pushPart(parts, scaling.note);
  }
  if (over) pushFresh(parts, over.value);
  if (parts.length === 0) pushFresh(parts, findings.map((finding) => finding.value).join(", "));
  return parts.join(" · ");
}

function pushPart(parts: string[], value: string) {
  const next = value.trim();
  if (!next) return;
  for (const part of parts) {
    if (part.toLowerCase() === next.toLowerCase()) return;
  }
  parts.push(next);
}

function pushFresh(parts: string[], value: string) {
  for (const piece of displayValue(value).split(" · ")) pushPart(parts, piece);
}

function displayValue(value: string): string {
  return value.replace(/, /g, " · ");
}

function countReason(findings: readonly AttentionFinding[], reason: AttentionReason): number {
  let count = 0;
  for (const finding of findings) {
    if (finding.reason === reason) count += 1;
  }
  return count;
}

function headlineFor(actOn: number, quiet: number): string {
  const act = actOn === 1 ? "1 to act on" : `${actOn} to act on`;
  const rest = quiet === 1 ? "1 is quiet" : `${quiet} are quiet`;
  if (actOn > 0 && quiet > 0) return `${act}, ${rest}`;
  if (actOn > 0) return act;
  return rest;
}

function byRegionThenName(a: MailRow, b: MailRow): number {
  return byLabel(a.region, b.region) || byLabel(a.name, b.name) || byLabel(a.type, b.type);
}

function sectionText(title: string, rows: readonly MailRow[], withId: boolean): string[] {
  if (rows.length === 0) return [];
  const lines = [title];
  for (const row of rows) {
    const name = withId && row.id !== row.name ? `${row.name}  ${row.id}` : row.name;
    lines.push([name, row.type, row.region, row.detail].join("  "));
  }
  lines.push("");
  return lines;
}

function sectionHtml(title: string, rows: readonly MailRow[], withId: boolean): string {
  if (rows.length === 0) return "";
  const body = rows
    .map((row) => {
      const name = escapeHtml(row.name);
      const id = withId && row.id !== row.name ? `<br><span style="color:#6b7280;font-size:12px;">${escapeHtml(row.id)}</span>` : "";
      return `<tr>
        <td style="padding:7px 8px 7px 0;border-bottom:1px solid #f3f4f6;font-size:13px;color:#111827;">${name}${id}</td>
        <td style="padding:7px 8px 7px 0;border-bottom:1px solid #f3f4f6;font-size:13px;color:#111827;">${escapeHtml(row.type)}</td>
        <td style="padding:7px 8px 7px 0;border-bottom:1px solid #f3f4f6;font-size:13px;color:#111827;">${escapeHtml(row.region)}</td>
        <td style="padding:7px 8px 7px 0;border-bottom:1px solid #f3f4f6;font-size:13px;color:#111827;">${escapeHtml(row.detail)}</td>
      </tr>`;
    })
    .join("");
  return `<tr>
    <td style="padding:18px 28px 0 28px;font-family:Inter,ui-sans-serif,system-ui,sans-serif;">
      <p style="margin:0 0 8px 0;font-size:13px;font-weight:600;color:#111827;">${escapeHtml(title)}</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
        <tr>
          <th align="left" style="padding:0 8px 7px 0;border-bottom:1px solid #f3f4f6;font-size:12px;font-weight:400;color:#6b7280;">Resource</th>
          <th align="left" style="padding:0 8px 7px 0;border-bottom:1px solid #f3f4f6;font-size:12px;font-weight:400;color:#6b7280;">Kind</th>
          <th align="left" style="padding:0 8px 7px 0;border-bottom:1px solid #f3f4f6;font-size:12px;font-weight:400;color:#6b7280;">Region</th>
          <th align="left" style="padding:0 8px 7px 0;border-bottom:1px solid #f3f4f6;font-size:12px;font-weight:400;color:#6b7280;">Detail</th>
        </tr>
        ${body}
      </table>
    </td>
  </tr>`;
}

function countTable(counts: Array<[string, number]>): string {
  const rows = counts
    .map(
      ([label, count]) => `<tr>
        <td style="padding:7px 12px 7px 0;border-bottom:1px solid #f3f4f6;font-family:Inter,ui-sans-serif,system-ui,sans-serif;font-size:13px;color:#111827;">${escapeHtml(label)}</td>
        <td align="right" style="padding:7px 0;border-bottom:1px solid #f3f4f6;font-family:Inter,ui-sans-serif,system-ui,sans-serif;font-size:13px;color:#111827;">${count}</td>
      </tr>`
    )
    .join("");
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${rows}</table>`;
}

function instanceScalingOn(instance: AttentionInstance, groups: readonly AttentionAsg[]): boolean {
  if (!instance.autoScalingGroup) return false;
  const related: AttentionAsg[] = [];
  for (const group of groups) {
    if (group.name === instance.autoScalingGroup && group.region === instance.region) related.push(group);
  }
  if (related.length === 0) return true;
  return related.some((group) => group.enabled);
}

function databaseValue(database: AttentionDatabase, sizing: "Under-provisioned" | "Over-provisioned"): string {
  const parts: string[] = [];
  const cpu = finite(database.cpuAvg7d);
  const storage = finite(database.storageUsedPct);
  const connections = finite(database.connectionPct);
  if (sizing === "Under-provisioned") {
    if (cpu != null && cpu >= CPU_UNDER) parts.push(pct("CPU", cpu));
    if (storage != null && storage >= STORAGE_UNDER) parts.push(pct("Disk", storage));
    if (connections != null && connections >= CONNECTIONS_UNDER) parts.push(pct("Connections", connections));
  } else {
    if (cpu != null) parts.push(pct("CPU", cpu));
    if (storage != null) parts.push(pct("Disk", storage));
  }
  return parts.join(", ") || sizing;
}

function pct(label: "CPU" | "Disk" | "Connections", value: number): string {
  return `${label} ${Math.round(value)}%`;
}

function finite(value: number | null): number | null {
  return value == null || !Number.isFinite(value) ? null : value;
}

function byLabel(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
