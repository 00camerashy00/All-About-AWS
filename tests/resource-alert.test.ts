import assert from "node:assert/strict";
import test from "node:test";
import { countsAsDataDisk } from "../lib/disk-mount";
import { isMondaySlot, scheduledSlot } from "../lib/mail-slot";
import { actOnTargets, formatBytes, parseFolders, parseProcesses, renderResourceAlert } from "../lib/resource-alert";

test("a database disk mail is the five summary rows", () => {
  const mail = renderResourceAlert({
    name: "indiana-production-query",
    id: "indiana-production-query",
    meta: "Database · mysql 8.4.9 · db.t3.xlarge · us-west-2",
    critical: true,
    figure: "87.7%",
    unit: "disk",
    subjectTail: "Disk 87.7%",
    rows: [
      ["Used", "199 GB"],
      ["Allocated", "227 GB"],
      ["Free", "28 GB"],
      ["Connections", "4"],
      ["Write", "3.7 IOPS"],
    ],
  });
  assert.equal(mail.subject, "AAA critical · indiana-production-query · Disk 87.7%");
  for (const label of ["Used", "Allocated", "Free", "Connections", "Write"]) {
    assert.match(mail.text, new RegExp(label));
  }
  assert.equal(mail.text.includes("80%"), false);
  assert.equal(mail.html.includes("Folder"), false);
  assert.equal(mail.html.includes("PID"), false);
  assert.match(mail.html, /199 GB/);
});

test("a server disk mail lists the largest folders and a cpu mail lists processes", () => {
  const disk = renderResourceAlert({
    name: "Indiana-Reporting",
    id: "i-030b500e414bf24e2",
    meta: "Server · t3.large · us-west-2a",
    critical: false,
    figure: "76.1%",
    unit: "disk",
    subjectTail: "Disk 76.1%",
    rows: [
      ["Used", "152 GB"],
      ["Allocated", "200 GB"],
      ["Free", "48 GB"],
    ],
    folders: [
      ["/var", "61 GB"],
      ["/home", "38 GB"],
    ],
  });
  assert.equal(disk.subject, "AAA · Indiana-Reporting · Disk 76.1%");
  assert.match(disk.text, /i-030b500e414bf24e2/);
  assert.match(disk.html, /\/var/);
  assert.equal(disk.html.includes("PID"), false);

  const cpu = renderResourceAlert({
    name: "UMCA-Prod",
    id: "i-01e77817291e28804",
    meta: "Server · t3.medium · eu-central-1a",
    critical: true,
    figure: "99.7%",
    unit: "CPU",
    subjectTail: "CPU 99.7%",
    rows: [],
    windows: ["99.7%", "99.7%", "99.7%"],
    processes: [["1842", "java", "86.2%"]],
  });
  assert.equal(cpu.subject, "AAA critical · UMCA-Prod · CPU 99.7%");
  assert.match(cpu.text, /7-day  99.7%    24-hour  99.7%    Last hour  99.7%/);
  assert.match(cpu.html, /1842/);
  assert.match(cpu.html, /java/);
  assert.equal(cpu.html.includes("Folder"), false);
});

test("folder and process output keeps the top five real entries", () => {
  const folders = parseFolders("100 /\n50 /var\n10 /usr\n40 /home\n5 /opt\n30 /tmp\n1 /bin\n");
  assert.deepEqual(folders.map((row) => row.path), ["/var", "/home", "/tmp", "/usr", "/opt"]);
  assert.equal(formatBytes(61 * 1073741824), "61 GB");
  const processes = parseProcesses("PID %CPU COMMAND\n1842 86.2 java\n912 4.8 dockerd\n");
  assert.equal(processes[0]?.name, "java");
  assert.equal(processes[1]?.pid, "912");
});

test("snap mounts are not treated as a full disk", () => {
  assert.equal(countsAsDataDisk([{ Name: "path", Value: "/snap/core22/2987" }, { Name: "fstype", Value: "squashfs" }]), false);
  assert.equal(countsAsDataDisk([{ Name: "path", Value: "/" }, { Name: "fstype", Value: "ext4" }]), true);
  assert.equal(countsAsDataDisk([{ Name: "path", Value: "/run" }, { Name: "fstype", Value: "tmpfs" }]), false);
});

test("6:00 IST is the 00:30 UTC slot, and Monday is the weekly day", () => {
  const before = scheduledSlot(new Date("2026-12-07T00:29:00.000Z"));
  assert.equal(before.toISOString(), "2026-12-06T00:30:00.000Z");
  assert.equal(isMondaySlot(before), false);
  const monday = scheduledSlot(new Date("2026-12-07T00:30:00.000Z"));
  assert.equal(monday.toISOString(), "2026-12-07T00:30:00.000Z");
  assert.equal(isMondaySlot(monday), true);
  const later = scheduledSlot(new Date("2026-12-08T15:00:00.000Z"));
  assert.equal(later.toISOString(), "2026-12-08T00:30:00.000Z");
  assert.equal(isMondaySlot(later), false);
});

test("disk and cpu on one server stay one target", () => {
  const targets = actOnTargets([
    { id: "i-1", name: "web", type: "Server", region: "us-west-2", reason: "disk-space", value: "Disk 90%" },
    { id: "i-1", name: "web", type: "Server", region: "us-west-2", reason: "under-provisioned", value: "CPU 95%" },
    { id: "i-1", name: "web", type: "Server", region: "us-west-2", reason: "over-provisioned", value: "CPU 1%" },
    { id: "quiet", name: "idle", type: "Server", region: "us-west-2", reason: "over-provisioned", value: "CPU 2%" },
  ]);
  assert.equal(targets.length, 1);
  assert.deepEqual(targets[0]?.reasons, ["disk-space", "under-provisioned"]);
});
