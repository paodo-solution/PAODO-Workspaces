import { describe, expect, it } from "vitest";
import { validateSecret } from "./secrets";

describe("third-party secret validation", () => {
  it("accepts a well-formed secret unchanged", () => {
    const input = { name: "API_TOKEN", value: "top-secret", domains: ["api.openai.com"] };
    expect(validateSecret(input)).toEqual(input);
  });

  // `secret` is the one object-valued field on the wire, so its shape is a claim. Reading `.name` off a
  // non-object threw a non-AppError 500; every malformed shape must be a named 400.
  it("refuses a secret that is not an object", () => {
    for (const input of [null, "TOKEN=x", 42, true, ["TOKEN"]]) {
      expect(() => validateSecret(input)).toThrow(expect.objectContaining({ code: "WORKSPACE_UPDATE_INVALID" }));
      expect(() => validateSecret(input)).toThrow("secret must be an object");
    }
  });

  // A missing member and a wrong-typed one are the same thing to a caller — a field not usably supplied
  // — so both get the message naming the accepted form rather than one of them getting a 500.
  it("refuses a wrong-typed member with the same message a missing one gets", () => {
    expect(() => validateSecret({})).toThrow("name must be uppercase");
    expect(() => validateSecret({ name: 5, value: "v", domains: ["api.example.com"] })).toThrow(
      "name must be uppercase",
    );
    expect(() => validateSecret({ name: "TOKEN", value: 5, domains: ["api.example.com"] })).toThrow("value required");
    expect(() => validateSecret({ name: "TOKEN", value: "v", domains: "api.example.com" })).toThrow(
      "add at least one allowed domain",
    );
    expect(() => validateSecret({ name: "TOKEN", value: "v", domains: [5] })).toThrow(
      "each allowed domain must be a hostname",
    );
    expect(() => validateSecret({ name: "TOKEN", value: "v", domains: [null] })).toThrow(
      "each allowed domain must be a hostname",
    );
  });

  it("requires an environment-variable name", () => {
    for (const name of ["bad-name", "lowercase", "1LEADING", ""]) {
      expect(() => validateSecret({ name, value: "v", domains: ["api.example.com"] })).toThrow(
        "name must be uppercase",
      );
    }
  });

  // Secrets go in as `docker exec -e`, outranking the container env, so names like the proxy, CA or shell vars
  // would break HTTPS in a way that looks like anything but a name clash.
  it("refuses names the container itself already uses", () => {
    for (const name of ["HTTPS_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "PATH", "BASH_ENV", "LD_PRELOAD"]) {
      expect(() => validateSecret({ name, value: "v", domains: ["api.example.com"] })).toThrow(
        expect.objectContaining({ code: "WORKSPACE_UPDATE_INVALID" }),
      );
      expect(() => validateSecret({ name, value: "v", domains: ["api.example.com"] })).toThrow("is reserved by PAODO");
    }
  });

  // GH_TOKEN is what buildExecEnv aliases the github.com-scoped secret to, so a user naming their
  // token that outright is the expected case — reserving it would reject the obvious spelling.
  it("still accepts GH_TOKEN", () => {
    const input = { name: "GH_TOKEN", value: "ghp_x", domains: ["github.com"] };
    expect(validateSecret(input)).toEqual(input);
  });

  it("requires a non-blank value", () => {
    expect(() => validateSecret({ name: "TOKEN", value: "   ", domains: ["api.example.com"] })).toThrow(
      "value required",
    );
  });

  it("requires at least one allowed domain", () => {
    expect(() => validateSecret({ name: "TOKEN", value: "v", domains: [] })).toThrow("add at least one allowed domain");
  });

  it("rejects anything that cannot be read as a public hostname", () => {
    for (const domain of ["not a host", "localhost", "example", "", "api_example.com"]) {
      expect(() => validateSecret({ name: "TOKEN", value: "v", domains: [domain] })).toThrow(
        "each allowed domain must be a hostname",
      );
    }
  });

  // Hosts are normalized (scheme, path and port stripped) before checking, so a pasted endpoint URL is reduced
  // to its host, not rejected, despite the "must be a hostname" message.
  it("accepts a host that only needs normalizing, including a pasted URL", () => {
    for (const domain of ["API.EXAMPLE.COM", "https://api.example.com/v1/chat", "api.example.com:8443", " host.io "]) {
      expect(() => validateSecret({ name: "TOKEN", value: "v", domains: [domain] })).not.toThrow();
    }
  });
});
