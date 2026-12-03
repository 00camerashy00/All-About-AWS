// One daily mail for one resource. Pure: no AWS calls.

import type { AttentionFinding, AttentionMail, AttentionReason, AttentionType } from "./attention";
import { isActOn } from "./attention";

export interface ActOnTarget {
  id: string;
  name: string;
  type: AttentionType;
  region: string;
  reasons: AttentionReason[];
  notes: string[];
}

export interface ResourceAlert {
  name: string;
  id: string;
  meta: string;
  critical: boolean;
  /** Large figure, such as 87.7% or Enabled. */
  figure: string;
  /** Word beside the figure, such as disk or CPU. */
  unit: string;
  /** Subject ending, such as Disk 87.7%. */
  subjectTail: string;
  rows: Array<[string, string]>;
  /** 7-day, 24-hour, last hour. */
  windows?: [string, string, string];
  folders?: Array<[string, string]>;
  processes?: Array<[string, string, string]>;
}

export function actOnTargets(findings: readonly AttentionFinding[]): ActOnTarget[] {
  const targets: ActOnTarget[] = [];
  for (const finding of findings) {
    if (!isActOn(finding)) continue;
    let target: ActOnTarget | undefined;
    for (const existing of targets) {
      if (existing.type === finding.type && existing.region === finding.region && existing.id === finding.id) target = existing;
    }
    if (!target) {
      target = { id: finding.id, name: finding.name, type: finding.type, region: finding.region, reasons: [], notes: [] };
      targets.push(target);
    }
    if (!target.reasons.includes(finding.reason)) target.reasons.push(finding.reason);
    if (finding.note && !target.notes.includes(finding.note)) target.notes.push(finding.note);
  }
  return targets;
}

export function renderResourceAlert(alert: ResourceAlert): AttentionMail {
  const subject = `${alert.critical ? "AAA critical" : "AAA"} · ${alert.name} · ${alert.subjectTail}`;
  const footer = "AAA reads your account and does not change it.";
  const idLine = alert.id !== alert.name ? alert.id : "";
  const text = [
    "AAA · All About AWS",
    "",
    `${alert.figure} ${alert.unit}`.trim(),
    alert.name,
    alert.meta,
    idLine,
    "",
    ...alert.rows.map(([label, value]) => `${label}  ${value}`),
    ...(alert.windows ? ["", `7-day  ${alert.windows[0]}    24-hour  ${alert.windows[1]}    Last hour  ${alert.windows[2]}`] : []),
    ...(alert.folders && alert.folders.length > 0 ? ["", "Folder  Size", ...alert.folders.map(([path, size]) => `${path}  ${size}`)] : []),
    ...(alert.processes && alert.processes.length > 0
      ? ["", "PID  Process  CPU", ...alert.processes.map(([pid, name, cpu]) => `${pid}  ${name}  ${cpu}`)]
      : []),
    "",
    footer,
  ]
    .filter((line, index, all) => line !== "" || all[index - 1] !== "")
    .join("\n");

  const idHtml = idLine ? `<p style="margin:2px 0 0 0;font-size:13px;line-height:1.5;color:#6b7280;">${escapeHtml(idLine)}</p>` : "";
  const html = `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:0;background:#f6f7f9;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f7f9;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #e5e7eb;border-radius:16px;">
          <tr>
            <td style="padding:28px 28px 24px 28px;font-family:Inter,ui-sans-serif,system-ui,sans-serif;">
              <p style="margin:0;font-size:12px;letter-spacing:0.04em;color:#6b7280;">AAA · All About AWS</p>
              <p style="margin:22px 0 0 0;line-height:1;">
                <span style="font-size:40px;font-weight:600;letter-spacing:-0.03em;color:#111827;">${escapeHtml(alert.figure)}</span>
                <span style="font-size:14px;color:#6b7280;"> ${escapeHtml(alert.unit)}</span>
              </p>
              <p style="margin:14px 0 0 0;font-size:14px;line-height:1.4;font-weight:600;color:#111827;">${escapeHtml(alert.name)}</p>
              <p style="margin:2px 0 0 0;font-size:13px;line-height:1.5;color:#6b7280;">${escapeHtml(alert.meta)}</p>
              ${idHtml}
              ${rowsHtml(alert.rows)}
              ${windowsHtml(alert.windows)}
              ${pairTable("Folder", "Size", alert.folders)}
              ${processTable(alert.processes)}
              <p style="margin:16px 0 0 0;font-size:12px;line-height:1.5;color:#6b7280;">${escapeHtml(footer)}</p>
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

/** Top-level folders from `du -x -d 1`, largest first. The `/` total is left out. */
export function parseFolders(stdout: string): Array<{ path: string; bytes: number }> {
  const rows: Array<{ path: string; bytes: number }> = [];
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\/\S*)$/);
    if (!match) continue;
    const path = match[2];
    if (!path || path === "/" || path.slice(1).includes("/")) continue;
    rows.push({ path, bytes: Number(match[1]) });
  }
  rows.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  return rows.slice(0, 5);
}

/** Top CPU processes from `ps -eo pid,pcpu,comm --sort=-pcpu`. */
export function parseProcesses(stdout: string): Array<{ pid: string; cpu: string; name: string }> {
  const rows: Array<{ pid: string; cpu: string; name: string }> = [];
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+([\d.]+)\s+(\S+)/);
    if (!match) continue;
    rows.push({ pid: match[1], cpu: match[2], name: match[3] });
    if (rows.length === 5) break;
  }
  return rows;
}

export function formatBytes(bytes: number): string {
  const gb = bytes / 1073741824;
  return `${trimNumber(gb)} GB`;
}

export function formatPercent(value: number): string {
  return `${trimNumber(value)}%`;
}

export function trimNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
}

function rowsHtml(rows: Array<[string, string]>): string {
  if (rows.length === 0) return "";
  const body = rows
    .map(
      ([label, value]) => `<tr>
        <td style="padding:8px 12px 8px 0;border-bottom:1px solid #f3f4f6;font-size:14px;color:#111827;">${escapeHtml(label)}</td>
        <td align="right" style="padding:8px 0;border-bottom:1px solid #f3f4f6;font-size:14px;color:#111827;">${escapeHtml(value)}</td>
      </tr>`
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:18px;border-collapse:collapse;">${body}</table>`;
}

function windowsHtml(windows: [string, string, string] | undefined): string {
  if (!windows) return "";
  const labels = ["7-day", "24-hour", "Last hour"];
  const heads = labels
    .map((label) => `<th align="left" style="padding:0 12px 8px 0;border-bottom:1px solid #f3f4f6;font-size:12px;font-weight:400;color:#6b7280;">${label}</th>`)
    .join("");
  const cells = windows
    .map((value) => `<td style="padding:8px 12px 8px 0;border-bottom:1px solid #f3f4f6;font-size:18px;font-weight:600;color:#111827;">${escapeHtml(value)}</td>`)
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:18px;border-collapse:collapse;"><tr>${heads}</tr><tr>${cells}</tr></table>`;
}

function pairTable(left: string, right: string, rows: Array<[string, string]> | undefined): string {
  if (!rows || rows.length === 0) return "";
  const body = rows
    .map(
      ([label, value]) => `<tr>
        <td style="padding:8px 12px 8px 0;border-bottom:1px solid #f3f4f6;font-size:14px;color:#111827;">${escapeHtml(label)}</td>
        <td align="right" style="padding:8px 0;border-bottom:1px solid #f3f4f6;font-size:14px;color:#111827;">${escapeHtml(value)}</td>
      </tr>`
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:18px;border-collapse:collapse;">
    <tr>
      <th align="left" style="padding:0 12px 8px 0;border-bottom:1px solid #f3f4f6;font-size:12px;font-weight:400;color:#6b7280;">${escapeHtml(left)}</th>
      <th align="right" style="padding:0 0 8px 0;border-bottom:1px solid #f3f4f6;font-size:12px;font-weight:400;color:#6b7280;">${escapeHtml(right)}</th>
    </tr>
    ${body}
  </table>`;
}

function processTable(rows: Array<[string, string, string]> | undefined): string {
  if (!rows || rows.length === 0) return "";
  const body = rows
    .map(
      ([pid, name, cpu]) => `<tr>
        <td style="padding:8px 12px 8px 0;border-bottom:1px solid #f3f4f6;font-size:14px;color:#111827;">${escapeHtml(pid)}</td>
        <td style="padding:8px 12px 8px 0;border-bottom:1px solid #f3f4f6;font-size:14px;color:#111827;">${escapeHtml(name)}</td>
        <td align="right" style="padding:8px 0;border-bottom:1px solid #f3f4f6;font-size:14px;color:#111827;">${escapeHtml(cpu)}</td>
      </tr>`
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:18px;border-collapse:collapse;">
    <tr>
      <th align="left" style="padding:0 12px 8px 0;border-bottom:1px solid #f3f4f6;font-size:12px;font-weight:400;color:#6b7280;">PID</th>
      <th align="left" style="padding:0 12px 8px 0;border-bottom:1px solid #f3f4f6;font-size:12px;font-weight:400;color:#6b7280;">Process</th>
      <th align="right" style="padding:0 0 8px 0;border-bottom:1px solid #f3f4f6;font-size:12px;font-weight:400;color:#6b7280;">CPU</th>
    </tr>
    ${body}
  </table>`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
