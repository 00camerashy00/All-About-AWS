// Monday 6:00 IST: one overview to Ashish.
// Every day 6:00 IST: one mail per resource to ITS.
// A restart after 00:30 UTC still sends that day's mail once.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  alertEmailTo,
  attentionFindings,
  readSmtpSettings,
  renderAttentionEmail,
  type AttentionMail,
  type SmtpSettings,
} from "./attention";
import type { AttentionScan } from "./attention-mail";
import { isMondaySlot, scheduledSlot } from "./mail-slot";
import { actOnTargets, renderResourceAlert, type ActOnTarget, type ResourceAlert } from "./resource-alert";
import type { AlertScan } from "./resource-alert-aws";

export const WEEKLY_ALERT_EMAIL = "ashish@krishagni.com";

const globalStore = globalThis as typeof globalThis & {
  __aaaMailTimer?: boolean;
  __aaaMailRunning?: boolean;
  __aaaMailStateFile?: string;
};

export interface ScheduleState {
  daily: string;
  weekly: string;
  sent: Record<string, string[]>;
}

export type MailDeliver = (message: AttentionMail, settings: SmtpSettings) => Promise<void>;

export interface AttentionJobDeps {
  env: Record<string, string | undefined>;
  loadInventory: () => Promise<AttentionScan & AlertScan>;
  loadDetail: (target: ActOnTarget, scan: AttentionScan & AlertScan) => Promise<ResourceAlert>;
  deliver: MailDeliver;
  readState: () => ScheduleState;
  writeState: (state: ScheduleState) => void;
}

export function weeklyRecipients(env: Record<string, string | undefined>): string[] {
  const raw = (env.ALERT_EMAIL_WEEKLY ?? "").trim().replace(/^['"]|['"]$/g, "");
  return alertEmailTo(raw || WEEKLY_ALERT_EMAIL);
}

export function emptyScheduleState(): ScheduleState {
  return { daily: "", weekly: "", sent: {} };
}

export async function runScheduledAttention(now = new Date(), deps: AttentionJobDeps = defaultDeps()): Promise<{ daily: number; weekly: boolean }> {
  const slot = scheduledSlot(now);
  const key = slot.toISOString();
  const state = deps.readState();
  const dailyDue = state.daily !== key;
  const weeklyDue = isMondaySlot(slot) && state.weekly !== key;
  if (!dailyDue && !weeklyDue) return { daily: 0, weekly: false };

  const smtp = readSmtpSettings(deps.env);
  if ("warning" in smtp) {
    console.warn("attention email not sent: smtp not configured");
    return { daily: 0, weekly: false };
  }

  let scan: AttentionScan & AlertScan;
  try {
    scan = await deps.loadInventory();
  } catch (error) {
    console.warn("attention scan failed:", errorName(error));
    return { daily: 0, weekly: false };
  }

  const findings = attentionFindings(scan);
  let daily = 0;
  if (dailyDue) {
    const sent = new Set(state.sent[key] ?? []);
    const targets = actOnTargets(findings);
    for (const target of targets) {
      const id = [target.type, target.region, target.id].join("\n");
      if (sent.has(id)) continue;
      try {
        const alert = await deps.loadDetail(target, scan);
        await deps.deliver(renderResourceAlert(alert), { ...smtp.settings, to: smtp.settings.to });
        sent.add(id);
        state.sent = { [key]: Array.from(sent) };
        deps.writeState(state);
        daily += 1;
      } catch (error) {
        console.warn("attention resource email not sent:", errorName(error));
      }
    }
    const finished = targets.every((target) => sent.has([target.type, target.region, target.id].join("\n")));
    if (finished) {
      state.daily = key;
      state.sent = { [key]: Array.from(sent) };
      deps.writeState(state);
    }
  }

  let weekly = false;
  if (weeklyDue) {
    const recipients = weeklyRecipients(deps.env);
    if (findings.length === 0) {
      state.weekly = key;
      deps.writeState(state);
    } else if (recipients.length === 0 || recipients.some((address) => !address.includes("@"))) {
      console.warn("attention weekly email not sent: ALERT_EMAIL_WEEKLY is not a valid address");
    } else {
      try {
        await deps.deliver(renderAttentionEmail(findings, now), { ...smtp.settings, to: recipients });
        state.weekly = key;
        deps.writeState(state);
        weekly = true;
        console.info("attention weekly email sent");
      } catch (error) {
        console.warn("attention weekly email not sent:", errorName(error));
      }
    }
  }

  if (daily > 0) console.info(`attention daily email sent ${daily}`);
  return { daily, weekly };
}

export function startAttentionSchedule() {
  if (globalStore.__aaaMailTimer) return;
  globalStore.__aaaMailTimer = true;
  const tick = () => {
    if (globalStore.__aaaMailRunning) return;
    globalStore.__aaaMailRunning = true;
    void runScheduledAttention()
      .catch((error) => console.warn("attention schedule failed:", errorName(error)))
      .finally(() => {
        globalStore.__aaaMailRunning = false;
      });
  };
  setTimeout(tick, 15_000);
  setInterval(tick, 60_000);
}

export function useScheduleFile(file: string) {
  globalStore.__aaaMailStateFile = file;
}

function defaultDeps(): AttentionJobDeps {
  return {
    env: process.env,
    loadInventory: async () => {
      const { buildInventory } = await import("./aws-resources");
      return buildInventory();
    },
    loadDetail: async (target, scan) => {
      const { loadResourceAlert } = await import("./resource-alert-aws");
      return loadResourceAlert(target, scan);
    },
    deliver: deliverSmtp,
    readState: readState,
    writeState: writeState,
  };
}

async function deliverSmtp(message: AttentionMail, settings: SmtpSettings): Promise<void> {
  const { default: nodemailer } = await import("nodemailer");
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

function readState(): ScheduleState {
  try {
    const json = JSON.parse(fs.readFileSync(stateFile(), "utf8")) as Partial<ScheduleState>;
    return {
      daily: typeof json.daily === "string" ? json.daily : "",
      weekly: typeof json.weekly === "string" ? json.weekly : "",
      sent: json.sent && typeof json.sent === "object" ? json.sent : {},
    };
  } catch {
    return emptyScheduleState();
  }
}

function writeState(state: ScheduleState) {
  try {
    const file = stateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
  } catch (error) {
    console.warn("attention schedule state was not saved:", errorName(error));
  }
}

function stateFile(): string {
  if (globalStore.__aaaMailStateFile) return globalStore.__aaaMailStateFile;
  const local = path.join(process.cwd(), ".data");
  try {
    fs.mkdirSync(local, { recursive: true });
    fs.accessSync(local, fs.constants.W_OK);
    globalStore.__aaaMailStateFile = path.join(local, "attention-schedule.json");
  } catch {
    globalStore.__aaaMailStateFile = path.join(os.tmpdir(), "aaa-attention-schedule.json");
  }
  return globalStore.__aaaMailStateFile;
}

function errorName(error: unknown): string {
  return (error as { code?: string; name?: string })?.code || (error as { name?: string })?.name || "error";
}
