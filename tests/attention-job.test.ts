import assert from "node:assert/strict";
import test from "node:test";
import type { AttentionMail, SmtpSettings } from "../lib/attention";
import { emptyScheduleState, runScheduledAttention, weeklyRecipients, type ScheduleState } from "../lib/attention-job";
import type { ResourceAlert } from "../lib/resource-alert";

test("monday sends one resource mail to ITS and the overview to Ashish", async () => {
  const sent: Array<{ subject: string; to: string[] }> = [];
  const state = emptyScheduleState();
  const deps = fakeDeps(sent, state);
  const monday = new Date("2026-12-07T00:30:00.000Z");
  const first = await runScheduledAttention(monday, deps);
  assert.equal(first.daily, 1);
  assert.equal(first.weekly, true);
  assert.deepEqual(sent.map((message) => message.to[0]), ["its@krishagni.com", "ashish@krishagni.com"]);
  assert.match(sent[0]?.subject ?? "", /AAA critical · UMCA-Prod · CPU 99%/);
  assert.match(sent[1]?.subject ?? "", /to act on/);

  sent.length = 0;
  const second = await runScheduledAttention(new Date("2026-12-07T06:00:00.000Z"), deps);
  assert.equal(second.daily, 0);
  assert.equal(second.weekly, false);
  assert.equal(sent.length, 0);

  const tuesday = await runScheduledAttention(new Date("2026-12-08T00:30:00.000Z"), deps);
  assert.equal(tuesday.daily, 1);
  assert.equal(tuesday.weekly, false);
  assert.equal(sent.at(-1)?.to[0], "its@krishagni.com");
});

test("a failed weekly send is tried again, and a sent resource is not repeated", async () => {
  const sent: Array<{ subject: string; to: string[] }> = [];
  const state = emptyScheduleState();
  let failWeekly = true;
  const deps = fakeDeps(sent, state, async (message, settings) => {
    if (failWeekly && message.subject.includes("to act on")) throw Object.assign(new Error("no"), { code: "ECONNECTION" });
    sent.push({ subject: message.subject, to: settings.to });
  });
  const monday = new Date("2026-12-07T00:30:00.000Z");
  const first = await runScheduledAttention(monday, deps);
  assert.equal(first.daily, 1);
  assert.equal(first.weekly, false);
  failWeekly = false;
  const retry = await runScheduledAttention(new Date("2026-12-07T01:00:00.000Z"), deps);
  assert.equal(retry.daily, 0);
  assert.equal(retry.weekly, true);
  assert.equal(sent.length, 2);
});

test("the weekly recipient defaults to ashish", () => {
  assert.deepEqual(weeklyRecipients({}), ["ashish@krishagni.com"]);
  assert.deepEqual(weeklyRecipients({ ALERT_EMAIL_WEEKLY: "audit@krishagni.com" }), ["audit@krishagni.com"]);
});

function fakeDeps(
  sent: Array<{ subject: string; to: string[] }>,
  state: ScheduleState,
  deliver?: (message: AttentionMail, settings: SmtpSettings) => Promise<void>
) {
  return {
    env: {
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "587",
      SMTP_USER: "mailer",
      SMTP_PASSWORD: "secret-value",
      ALERT_EMAIL_FROM: "aaa@krishagni.com",
      ALERT_EMAIL_TO: "its@krishagni.com",
    },
    loadInventory: async () => ({
      instances: [
        {
          id: "i-1",
          name: "UMCA-Prod",
          state: "running",
          region: "eu-central-1",
          type: "t3.medium",
          az: "eu-central-1a",
          cpuAvg7d: 99,
          diskUsedPct: null,
          diskGb: 100,
          autoScalingGroup: null,
          status: "critical" as const,
        },
      ],
      databases: [],
      autoScalingGroups: [],
    }),
    loadDetail: async (): Promise<ResourceAlert> => ({
      name: "UMCA-Prod",
      id: "i-1",
      meta: "Server · t3.medium · eu-central-1a",
      critical: true,
      figure: "99%",
      unit: "CPU",
      subjectTail: "CPU 99%",
      rows: [],
      windows: ["99%", "99%", "99%"],
    }),
    deliver: deliver ?? (async (message, settings) => {
      sent.push({ subject: message.subject, to: settings.to });
    }),
    readState: () => state,
    writeState: (next: ScheduleState) => {
      state.daily = next.daily;
      state.weekly = next.weekly;
      state.sent = next.sent;
    },
  };
}
