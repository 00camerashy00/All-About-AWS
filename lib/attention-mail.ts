// Sends one digest after a live scan. Mail failure must not fail the scan.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import nodemailer from "nodemailer";
import {
  ATTENTION_DEDUP_MS,
  attentionFindings,
  dueFindings,
  readSmtpSettings,
  renderAttentionEmail,
  stampSent,
  type AttentionAsg,
  type AttentionDatabase,
  type AttentionFinding,
  type AttentionInstance,
  type AttentionMail,
  type SmtpSettings,
} from "./attention";

export interface AttentionMailResult {
  sent: boolean;
  warning?: string;
}

export interface AttentionScan {
  instances?: readonly AttentionInstance[];
  databases?: readonly AttentionDatabase[];
  autoScalingGroups?: readonly AttentionAsg[];
}

const globalStore = globalThis as typeof globalThis & {
  __awsDashAttentionSent?: Record<string, number>;
  __awsDashAttentionFile?: string;
};

export type MailDeliver = (message: AttentionMail, settings: SmtpSettings) => Promise<void>;

export async function notifyAttention(
  scan: AttentionScan,
  now = Date.now(),
  deliver: MailDeliver = deliverSmtp
): Promise<AttentionMailResult> {
  const findings = attentionFindings(scan);
  if (findings.length === 0) return { sent: false };

  const book = loadBook(now);
  const due = dueFindings(findings, book, now);
  if (due.length === 0) return { sent: false };

  const smtp = readSmtpSettings(process.env);
  if ("warning" in smtp) {
    console.warn("attention email not sent: smtp not configured");
    return { sent: false, warning: smtp.warning };
  }

  const message = renderAttentionEmail(due, new Date(now));
  try {
    await deliver(message, smtp.settings);
  } catch (error) {
    const name = (error as { name?: string })?.name ?? "error";
    const code = (error as { code?: string })?.code;
    const reason = code || name;
    console.warn("attention email not sent:", reason);
    return {
      sent: false,
      warning: `SMTP could not send the attention email (${reason}). The scan completed.`,
    };
  }

  saveBook(stampSent(book, due, now));
  console.info("attention email sent");
  return { sent: true };
}

function loadBook(now: number): Record<string, number> {
  if (!globalStore.__awsDashAttentionSent) globalStore.__awsDashAttentionSent = readBook(now);
  const fresh: Record<string, number> = {};
  const book = globalStore.__awsDashAttentionSent;
  for (const key of Object.keys(book)) {
    const at = book[key];
    if (typeof at === "number" && now - at < ATTENTION_DEDUP_MS) fresh[key] = at;
  }
  globalStore.__awsDashAttentionSent = fresh;
  return fresh;
}

function readBook(now: number): Record<string, number> {
  try {
    const raw = fs.readFileSync(dedupFile(), "utf8");
    const json = JSON.parse(raw) as { sent?: Record<string, number> };
    const sent = json.sent;
    if (!sent || typeof sent !== "object") return {};
    const fresh: Record<string, number> = {};
    for (const key of Object.keys(sent)) {
      const at = sent[key];
      if (typeof at === "number" && now - at < ATTENTION_DEDUP_MS) fresh[key] = at;
    }
    return fresh;
  } catch {
    return {};
  }
}

function saveBook(book: Record<string, number>) {
  globalStore.__awsDashAttentionSent = book;
  try {
    const file = dedupFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ sent: book }));
  } catch (error) {
    const name = (error as { name?: string })?.name ?? "error";
    console.warn("attention email dedup was kept in memory only:", name);
  }
}

function dedupFile(): string {
  if (globalStore.__awsDashAttentionFile) return globalStore.__awsDashAttentionFile;
  const local = path.join(process.cwd(), ".data");
  try {
    fs.mkdirSync(local, { recursive: true });
    fs.accessSync(local, fs.constants.W_OK);
    globalStore.__awsDashAttentionFile = path.join(local, "attention-sent.json");
  } catch {
    globalStore.__awsDashAttentionFile = path.join(os.tmpdir(), "aaa-attention-sent.json");
  }
  return globalStore.__awsDashAttentionFile;
}

export function resetAttentionMailState() {
  globalStore.__awsDashAttentionSent = {};
  globalStore.__awsDashAttentionFile = undefined;
}

export function useAttentionDedupFile(file: string) {
  globalStore.__awsDashAttentionSent = {};
  globalStore.__awsDashAttentionFile = file;
}

async function deliverSmtp(message: AttentionMail, settings: SmtpSettings): Promise<void> {
  const transport = nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    requireTLS: settings.requireTls,
    auth: settings.auth ? { user: settings.auth.user, pass: settings.auth.password } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 15_000,
  });
  try {
    await transport.sendMail({
      from: settings.from,
      to: settings.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
  } finally {
    transport.close();
  }
}

export type { AttentionFinding };
