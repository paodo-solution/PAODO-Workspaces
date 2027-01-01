import { describe, expect, it } from "vitest";
import {
  MAX_ALLOWED_DOMAINS,
  validateAllowedDomains,
  validateDomainRestriction,
  validateInternetAccess,
} from "./egressSettings";

describe("egress input validation", () => {
  it("rejects a non-boolean and names the field", () => {
    expect(() => validateInternetAccess("true")).toThrow("internetAccess must be true or false");
    expect(() => validateInternetAccess(1)).toThrow("internetAccess must be true or false");
  });

  it("returns the boolean it accepted", () => {
    expect(validateInternetAccess(true)).toBe(true);
  });
});

describe("domain allowlist input validation", () => {
  it("normalizes and deduplicates domains, keeping the caller's order", () => {
    expect(validateAllowedDomains(["https://API.Vercel.com/v9", "registry.npmjs.org", "api.vercel.com"])).toEqual([
      "api.vercel.com",
      "registry.npmjs.org",
    ]);
    expect(validateAllowedDomains([])).toEqual([]);
  });

  it("refuses a non-list, a non-hostname and an oversized list", () => {
    expect(() => validateAllowedDomains("api.vercel.com")).toThrow("allowedDomains must be a list of domains");
    for (const bad of [["localhost"], ["10.0.0.1"], [5], ["*.vercel.com"]]) {
      expect(() => validateAllowedDomains(bad)).toThrow(
        `allowedDomains: ${JSON.stringify(bad[0])} is not a public hostname`,
      );
    }
    const tooMany = Array.from({ length: MAX_ALLOWED_DOMAINS + 1 }, (_, i) => `h${i}.example.com`);
    expect(() => validateAllowedDomains(tooMany)).toThrow(`at most ${MAX_ALLOWED_DOMAINS}`);
  });

  it("requires a boolean restriction", () => {
    expect(() => validateDomainRestriction("yes")).toThrow("domainRestriction must be true or false");
    expect(validateDomainRestriction(true)).toBe(true);
  });
});
