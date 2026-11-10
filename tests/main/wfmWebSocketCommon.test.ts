import { describe, expect, it, vi } from "vitest";

const constructed: Array<{ url: string; protocol: string; options: Record<string, unknown> }> = [];
vi.mock("ws", () => {
  class FakeWebSocket {
    static OPEN = 1;
    constructor(url: string, protocol: string, options: Record<string, unknown>) {
      constructed.push({ url, protocol, options });
    }
  }
  return { default: FakeWebSocket };
});

describe("createWfmWebSocket", () => {
  it("sends a browser User-Agent, which Cloudflare requires on the upgrade", async () => {
    const client = await import("../../services/wfmClient");
    const { createWfmWebSocket } = await import("../../services/wfmWebSocketCommon");

    createWfmWebSocket();
    const headers = constructed[0]?.options.headers as Record<string, string>;
    expect(constructed[0]?.url).toBe("wss://ws.warframe.market/socket");
    expect(headers["User-Agent"]).toMatch(/^Mozilla\/5\.0 .*Chrome\//);
    expect(headers.Cookie).toBeUndefined();

    // An earned clearance travels with the UA it was earned under.
    client.__test__.setClearanceForTest("cf_clearance=abc", "Mozilla/5.0 Earned");
    createWfmWebSocket();
    expect(constructed[1]?.options.headers).toEqual({
      "User-Agent": "Mozilla/5.0 Earned",
      Cookie: "cf_clearance=abc",
    });
    client.__test__.setClearanceForTest(null, null);
  });
});
