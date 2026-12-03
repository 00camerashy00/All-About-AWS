/** Real filesystems only. Snap images and memory mounts are always full and are not disk alerts. */
export function countsAsDataDisk(dimensions: readonly { Name?: string; Value?: string }[]): boolean {
  let path = "";
  let fstype = "";
  for (const dimension of dimensions) {
    if (dimension.Name === "path" && dimension.Value) path = dimension.Value;
    if (dimension.Name === "fstype" && dimension.Value) fstype = dimension.Value.toLowerCase();
  }
  if (!path) return false;
  if (SKIP_TYPES.has(fstype)) return false;
  if (path === "/snap" || path.startsWith("/snap/")) return false;
  if (path === "/run" || path.startsWith("/run/")) return false;
  if (path === "/dev" || path.startsWith("/dev/")) return false;
  if (path === "/sys" || path.startsWith("/sys/")) return false;
  if (path === "/proc" || path.startsWith("/proc/")) return false;
  if (path === "/boot" || path.startsWith("/boot/")) return false;
  return true;
}

const SKIP_TYPES = new Set([
  "squashfs",
  "tmpfs",
  "devtmpfs",
  "overlay",
  "nsfs",
  "ramfs",
  "autofs",
  "proc",
  "sysfs",
  "cgroup",
  "cgroup2",
  "devpts",
  "securityfs",
  "pstore",
  "bpf",
  "tracefs",
  "debugfs",
  "fusectl",
  "configfs",
  "rpc_pipefs",
  "binfmt_misc",
]);
