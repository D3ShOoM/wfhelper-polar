import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  scripted: [] as Array<{ status: number; headers?: Record<string, string>; body?: string }>,
  requests: [] as Array<Record<string, string>>,
}));

vi.mock("node:https", () => {
  const request = (options: { headers: Record<string, string> }, cb: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & Record<string, unknown>;
    req.setHeader = () => {};
    req.write = () => {};
    req.destroy = (err: Error) => req.emit("error", err);
    req.end = () => {
      state.requests.push({ ...options.headers });
      const next = state.scripted.shift();
      if (!next) {
        queueMicrotask(() => req.emit("error", new Error("no scripted response left")));
        return;
      }
      const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
      res.statusCode = next.status;
      res.headers = next.headers ?? {};
      res.destroy = () => {};
      queueMicrotask(() => {
        cb(res);
        if (next.body) res.emit("data", Buffer.from(next.body, "utf-8"));
        res.emit("end");
      });
    };
    return req;
  };
  return { default: { request }, request };
});

import { request, __test__ } from "../../services/wfmClient";

// WFM answers /auctions/search with `auctions: []` to browser-style UAs, so the
// search must not borrow the Chromium UA the clearance was earned under.
describe("riven auction search user agent", () => {
  beforeEach(() => {
    state.scripted.length = 0;
    state.requests.length = 0;
    __test__.setClearanceForTest(null, null);
    __test__.setChallengeSolverForTest(null);
    __test__.resetClearanceCooldownForTest();
  });

  it("names the app instead of a browser UA", async () => {
    state.scripted.push({ status: 200, body: '{"payload":{"auctions":[]}}' });
    await request("GET", "/auctions/search?type=riven&weapon_url_name=torid&sort_by=price_asc");
    const ua = state.requests[0]["User-Agent"];
    expect(ua).toMatch(/^WFHelper\//);
    expect(ua).not.toMatch(/Mozilla/);
  });

  it("keeps the app UA and drops the clearance while one is held", async () => {
    __test__.setClearanceForTest("cf_clearance=held", "Mozilla/5.0 Chrome/146");
    state.scripted.push({ status: 200, body: '{"payload":{"auctions":[]}}' });
    await request("GET", "/auctions/search?type=riven&weapon_url_name=torid");
    expect(state.requests[0]["User-Agent"]).toMatch(/^WFHelper\//);
    expect(state.requests[0]["Cookie"] ?? "").not.toContain("cf_clearance");
  });

  it("other calls still ride the held clearance", async () => {
    __test__.setClearanceForTest("cf_clearance=held", "Mozilla/5.0 Chrome/146");
    state.scripted.push({ status: 200, body: '{"ok":true}' });
    await request("GET", "/items");
    expect(state.requests[0]["User-Agent"]).toBe("Mozilla/5.0 Chrome/146");
    expect(state.requests[0]["Cookie"]).toContain("cf_clearance=held");
  });
});
