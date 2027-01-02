import { describe, expect, it } from "vitest";
import { deleteWorkspaceSecret, listWorkspaceSecrets, storeWorkspaceSecret, type SecretStore } from "./secrets";
import type { Workspace } from "@/lib/workspace/types";

const offline = {
  id: "ws-1",
  name: "Alpha",
  dir: "/private/alpha",
  createdAt: new Date("2026-01-02T03:04:05Z"),
  maxIterations: 30,
  maxRunMinutes: 20,
  internetAccess: false,
} satisfies Workspace;

const lookup = (workspace: Workspace | undefined) => ({ getWorkspace: () => workspace });

const secretStore = (overrides: Partial<SecretStore> = {}): SecretStore => ({
  save: (_id, name) => ({ name, createdAt: "2026-08-03T00:00:00.000Z", domains: ["api.example.com"] }),
  read: () => [],
  ...overrides,
});

describe("listing third-party secrets", () => {
  it("reports name, date and scoped hosts — never the value", () => {
    const read = () => [
      { name: "VERCEL_TOKEN", createdAt: "2026-08-03T00:00:00.000Z", domains: ["api.vercel.com"], value: "secret" },
    ];
    const result = listWorkspaceSecrets("ws-1", lookup(offline), secretStore({ read }));

    expect(result).toEqual([
      {
        name: "VERCEL_TOKEN",
        createdAt: "2026-08-03T00:00:00.000Z",
        domains: ["api.vercel.com"],
        // The workspace has internetAccess: false, so a scoped secret is still dormant.
        blockedBy: "internetAccess",
      },
    ]);
    // The store shape could grow a value-bearing field; the operation must keep projecting it away.
    expect(result[0]).not.toHaveProperty("value");
  });

  // Without this, `domains` next to internetAccess:false reads as a live capability to any caller
  // that does not already know the two interact.
  it("omits blockedBy entirely once the workspace has egress", () => {
    const read = () => [{ name: "VERCEL_TOKEN", createdAt: "2026-08-03T00:00:00.000Z", domains: ["api.vercel.com"] }];
    const result = listWorkspaceSecrets("ws-1", lookup({ ...offline, internetAccess: true }), secretStore({ read }));

    expect(result).toEqual([
      { name: "VERCEL_TOKEN", createdAt: "2026-08-03T00:00:00.000Z", domains: ["api.vercel.com"] },
    ]);
    expect(result[0]).not.toHaveProperty("blockedBy");
  });

  it("marks a secret blocked when the allowlist restricts away every one of its hosts", () => {
    const read = () => [
      { name: "VERCEL_TOKEN", createdAt: "2026-08-03T00:00:00.000Z", domains: ["api.vercel.com"] },
      { name: "OPENAI_KEY", createdAt: "2026-08-03T00:00:00.000Z", domains: ["api.openai.com"] },
    ];
    const restricted = {
      ...offline,
      internetAccess: true,
      domainAllowlist: { restricted: true, domains: ["api.vercel.com"] },
    };
    const result = listWorkspaceSecrets("ws-1", lookup(restricted), secretStore({ read }));
    expect(result[0]).not.toHaveProperty("blockedBy");
    expect(result[1]).toMatchObject({ name: "OPENAI_KEY", blockedBy: "domainAllowlist" });
  });

  it("lists no secrets for an unknown workspace instead of reading the secret store", () => {
    const read = () => {
      throw new Error("must not read secrets for a workspace that does not exist");
    };
    expect(listWorkspaceSecrets("missing", lookup(undefined), secretStore({ read }))).toEqual([]);
  });
});

describe("storing a third-party secret", () => {
  it("passes the secret through to the store and reports it without its value", () => {
    const saves: unknown[][] = [];
    const result = storeWorkspaceSecret(
      "ws-1",
      { name: "API_TOKEN", value: "top-secret", domains: ["API.EXAMPLE.COM"] },
      lookup({ ...offline, internetAccess: true }),
      secretStore({
        save: (id, name, value, domains) => {
          saves.push([id, name, value, domains]);
          return { name, createdAt: "2026-08-03T00:00:00.000Z", domains: ["api.example.com"] };
        },
      }),
    );

    expect(saves).toEqual([["ws-1", "API_TOKEN", "top-secret", ["API.EXAMPLE.COM"]]]);
    expect(result).toEqual({
      name: "API_TOKEN",
      createdAt: "2026-08-03T00:00:00.000Z",
      domains: ["api.example.com"],
    });
    expect(result).not.toHaveProperty("value");
  });

  // Adding a key to a workspace with no egress succeeds, but the caller has to learn immediately that
  // it will not be spent — this is the one rule the list and the write share.
  it("marks a freshly stored secret as blocked when the workspace has no egress", () => {
    expect(
      storeWorkspaceSecret(
        "ws-1",
        { name: "API_TOKEN", value: "v", domains: ["api.example.com"] },
        lookup(offline),
        secretStore(),
      ),
    ).toMatchObject({ blockedBy: "internetAccess" });
  });

  it("reports a secret as blocked when the workspace vanished during the write", () => {
    expect(
      storeWorkspaceSecret(
        "ws-1",
        { name: "API_TOKEN", value: "v", domains: ["api.example.com"] },
        lookup(undefined),
        secretStore(),
      ),
    ).toMatchObject({ blockedBy: "internetAccess" });
  });
});

describe("deleting a third-party secret", () => {
  it("delegates the store mutation through one operation", () => {
    const calls: unknown[][] = [];
    expect(
      deleteWorkspaceSecret("ws-1", "API_TOKEN", lookup(offline), {
        delete: (id, name) => {
          calls.push([id, name]);
          return true;
        },
      }),
    ).toBe(true);
    expect(calls).toEqual([["ws-1", "API_TOKEN"]]);
  });

  it("returns null without mutating secrets for an unknown workspace", () => {
    expect(
      deleteWorkspaceSecret("missing", "API_TOKEN", lookup(undefined), {
        delete: () => {
          throw new Error("must not delete for an unknown workspace");
        },
      }),
    ).toBeNull();
  });
});
