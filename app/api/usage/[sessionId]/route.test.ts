// The dashboard drawer gets each tool call's label and summary from here, so it names drives as the chat does.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usage/queries", () => ({
  getSessionDetail: (sessionId: string) =>
    sessionId === "s1"
      ? {
          session: { id: "s1", workspaceId: "w1" },
          turns: [
            {
              id: "t1",
              toolCalls: [
                {
                  id: "c1",
                  name: "drive_terminal",
                  args: { drive_name: "a808ecd5", command: "python3 hello.py" },
                  output: "Hello, world!",
                  status: "success",
                },
              ],
            },
          ],
        }
      : undefined,
}));
const drives = vi.hoisted(() => ({ workspaceId: "" }));
vi.mock("@/lib/drives/store", () => ({
  driveNamer: (workspaceId: string) => {
    drives.workspaceId = workspaceId;
    return (ref: string) => (ref === "a808ecd5" ? "Supplier Invoices" : ref);
  },
}));

import { NextRequest } from "next/server";
import { GET } from "./route";

const get = (sessionId: string) =>
  GET(new NextRequest(`http://localhost/api/usage/${sessionId}`), { params: Promise.resolve({ sessionId }) });

describe("GET /api/usage/{sessionId}", () => {
  it("labels each tool call and names its drive, among the session's workspace's", async () => {
    const body = await (await get("s1")).json();
    expect(body.turns[0].toolCalls[0]).toMatchObject({
      args: { drive_name: "a808ecd5", command: "python3 hello.py" },
      label: "Running on drive",
      summary: "Supplier Invoices · python3 hello.py",
    });
    expect(drives.workspaceId).toBe("w1");
  });

  it("answers 404 for an unknown session", async () => {
    expect((await get("missing")).status).toBe(404);
  });
});
