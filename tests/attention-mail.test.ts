import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AttentionMail, SmtpSettings } from "../lib/attention";
import { notifyAttention, resetAttentionMailState, useAttentionDedupFile } from "../lib/attention-mail";

const KEYS = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_USER",
  "SMTP_PASSWORD",
  "ALERT_EMAIL_FROM",
  "ALERT_EMAIL_TO",
] as const;

test("attention mail is handed to SMTP once, then skipped for a day", async () => {
  const saved = saveEnv();
  const file = path.join(os.tmpdir(), `aaa-attention-${process.pid}.json`);
  useAttentionDedupFile(file);
  process.env.SMTP_HOST = "smtp.example.com";
  process.env.SMTP_PORT = "587";
  delete process.env.SMTP_SECURE;
  process.env.SMTP_USER = "mailer";
  process.env.SMTP_PASSWORD = "secret-value";
  process.env.ALERT_EMAIL_FROM = "aaa@krishagni.com";
  process.env.ALERT_EMAIL_TO = "its@krishagni.com";
  const calls: Array<{ subject: string; host: string; passwordIncluded: boolean }> = [];
  const deliver = async (message: AttentionMail, settings: SmtpSettings) => {
    calls.push({
      subject: message.subject,
      host: settings.host,
      passwordIncluded: settings.auth?.password === "secret-value",
    });
  };
  const now = Date.parse("2026-12-02T12:00:00.000Z");
  try {
    const first = await notifyAttention(scan(), now, deliver);
    assert.equal(first.sent, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.host, "smtp.example.com");
    assert.equal(calls[0]?.passwordIncluded, true);
    assert.match(calls[0]?.subject ?? "", /to act on/);

    const again = await notifyAttention(scan(), now + 60_000, deliver);
    assert.equal(again.sent, false);
    assert.equal(calls.length, 1);

    const failed = await notifyAttention(scan(), now + 25 * 60 * 60 * 1000, async () => {
      throw Object.assign(new Error("no"), { name: "ECONNECTION" });
    });
    assert.equal(failed.sent, false);
    assert.match(failed.warning ?? "", /ECONNECTION/);
    assert.equal((failed.warning ?? "").includes("secret-value"), false);
  } finally {
    restoreEnv(saved);
    resetAttentionMailState();
    fs.rmSync(file, { force: true });
  }
});

test("a scan with no SMTP host does not hand the message to a sender", async () => {
  const saved = saveEnv();
  const file = path.join(os.tmpdir(), `aaa-attention-missing-${process.pid}.json`);
  useAttentionDedupFile(file);
  for (const key of KEYS) delete process.env[key];
  let called = false;
  try {
    const result = await notifyAttention(scan(), Date.now(), async () => {
      called = true;
    });
    assert.equal(result.sent, false);
    assert.match(result.warning ?? "", /SMTP_HOST/);
    assert.equal(called, false);
  } finally {
    restoreEnv(saved);
    resetAttentionMailState();
    fs.rmSync(file, { force: true });
  }
});

function scan() {
  return {
    instances: [
      {
        id: "i-web",
        name: "web-prod-1",
        state: "running",
        region: "us-west-2",
        cpuAvg7d: 90,
        diskUsedPct: 81,
        autoScalingGroup: null,
      },
    ],
  };
}

function saveEnv(): Partial<Record<(typeof KEYS)[number], string | undefined>> {
  const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};
  for (const key of KEYS) saved[key] = process.env[key];
  return saved;
}

function restoreEnv(saved: Partial<Record<(typeof KEYS)[number], string | undefined>>) {
  for (const key of KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
