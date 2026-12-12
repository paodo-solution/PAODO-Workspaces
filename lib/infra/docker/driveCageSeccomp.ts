// The cage's seccomp profile: Docker's default (moby v28.1.1, profiles/seccomp/default.json, Apache-2.0)
// minus the calls that make links, so no link can be born on a drive and bridge it to /workspace.
import fs from "fs";
import os from "os";
import path from "path";
import dockerDefault from "./dockerDefaultSeccomp.json";

export const LINK_SYSCALLS = ["link", "linkat", "symlink", "symlinkat"] as const;

interface SeccompRule {
  names: string[];
  action: string;
  [key: string]: unknown;
}

export interface SeccompProfile {
  defaultAction: string;
  syscalls: SeccompRule[];
  [key: string]: unknown;
}

/** Calls left out of every allow rule fall to the default action, which fails them with EPERM. */
export function driveCageSeccompProfile(): SeccompProfile {
  const base = dockerDefault as SeccompProfile;
  const banned = new Set<string>(LINK_SYSCALLS);
  const syscalls = base.syscalls
    .map((rule) => ({ ...rule, names: rule.names.filter((name) => !banned.has(name)) }))
    .filter((rule) => rule.names.length > 0);
  return { ...base, syscalls };
}

let written: string | undefined;

// `docker run` reads the profile from a file on the app's side, so it is written once to a private folder,
// and again if a tmp cleaner removed it. A write that fails throws, and the cage does not start.
export function driveCageSeccompPath(): string {
  if (written && fs.existsSync(written)) return written;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paodo-cage-seccomp-"));
  const file = path.join(dir, "profile.json");
  fs.writeFileSync(file, JSON.stringify(driveCageSeccompProfile()), { mode: 0o444, flag: "wx" });
  written = file;
  return file;
}
