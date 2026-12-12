// The cage's seccomp profile is Docker's default with exactly the link calls taken out, and its file is
// rewritten when it goes missing. driveSandbox.integration.test.ts checks the kernel enforces it.
import { describe, expect, it } from "vitest";
import fs from "fs";
import dockerDefault from "./dockerDefaultSeccomp.json";
import { driveCageSeccompPath, driveCageSeccompProfile, LINK_SYSCALLS, type SeccompProfile } from "./driveCageSeccomp";

const allowed = (profile: SeccompProfile) =>
  profile.syscalls.filter((rule) => rule.action === "SCMP_ACT_ALLOW").flatMap((rule) => rule.names);

describe("driveCageSeccompProfile", () => {
  const profile = driveCageSeccompProfile();

  it("denies by default with EPERM, on both production architectures", () => {
    expect(profile.defaultAction).toBe("SCMP_ACT_ERRNO");
    expect(profile.defaultErrnoRet).toBe(1);
    const arches = (profile.archMap as Array<{ architecture: string }>).map((arch) => arch.architecture);
    expect(arches).toEqual(expect.arrayContaining(["SCMP_ARCH_X86_64", "SCMP_ARCH_AARCH64"]));
  });

  it("allows no call that makes a link", () => {
    for (const name of LINK_SYSCALLS) expect(allowed(profile)).not.toContain(name);
  });

  it("keeps every other rule of Docker's default untouched", () => {
    const before = allowed(dockerDefault as SeccompProfile).filter((name) => !LINK_SYSCALLS.includes(name as never));
    expect(allowed(profile)).toEqual(before);
    expect(allowed(dockerDefault as SeccompProfile)).toEqual(expect.arrayContaining([...LINK_SYSCALLS]));
  });

  it("allows unshare and mount only with CAP_SYS_ADMIN, which the cage drops", () => {
    for (const name of ["unshare", "mount", "setns"]) {
      const rules = profile.syscalls.filter((rule) => rule.names.includes(name));
      expect(rules.length).toBeGreaterThan(0);
      for (const rule of rules) expect(rule.includes).toEqual({ caps: ["CAP_SYS_ADMIN"] });
    }
  });
});

describe("driveCageSeccompPath", () => {
  it("writes the profile once, read-only, and again if the file disappears", () => {
    const first = driveCageSeccompPath();
    expect(JSON.parse(fs.readFileSync(first, "utf8"))).toEqual(driveCageSeccompProfile());
    expect(fs.statSync(first).mode & 0o222).toBe(0);
    expect(driveCageSeccompPath()).toBe(first);

    fs.rmSync(first, { force: true });
    const second = driveCageSeccompPath();
    expect(second).not.toBe(first);
    expect(fs.existsSync(second)).toBe(true);
  });
});
