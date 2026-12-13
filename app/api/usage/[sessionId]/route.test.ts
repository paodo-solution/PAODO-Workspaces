// The dashboard drawer gets each tool call's summary from here, so it names drives as the chat does.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usage/queries", () => ({
  getSessionDetail: (sessionId: string) =>
    sessionId === "s1"
      ? {
          session: { id: "s1" },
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
vi.mock("@/lib/drives/store", () => ({
  driveDisplayName: (ref: string) => (ref === "a808ecd5" ? "Supplier Invoices" : ref),
}));

import { NextRequest } from "next/server";
import { GET } from "./route";

const get = (sessionId: string) =>
  GET(new NextRequest(`http://localhost/api/usage/${sessionId}`), { params: Promise.resolve({ sessionId }) });

describe("GET /api/usage/{sessionId}", () => {
  it("names the drive in a tool call's summary", async () => {
    const body = await (await get("s1")).json();
    expect(body.turns[0].toolCalls[0]).toMatchObject({
      args: { drive_name: "a808ecd5", command: "python3 hello.py" },
      summary: "Supplier Invoices · python3 hello.py",
    });
  });

  it("answers 404 for an unknown session", async () => {
    expect((await get("missing")).status).toBe(404);
  });
});
