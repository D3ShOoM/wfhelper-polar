import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../services/logger", () => ({
  withScope: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const isListening = vi.fn(() => true);
const sendCommand = vi.fn(async () => ({ status: "online", statusUntil: "2026-10-21T12:00:00Z" }));
vi.mock("../../services/wfmWebSocketListener", () => ({
  isListening: () => isListening(),
  sendCommand: (...args: unknown[]) => sendCommand(...(args as [])),
}));

const createWfmWebSocket = vi.fn();
vi.mock("../../services/wfmWebSocketCommon", () => ({
  WFM_WS_TIMEOUT_MS: 15_000,
  createWfmWebSocket: () => createWfmWebSocket(),
  parseWfmWsMessage: (data: unknown) => data,
  sendWfmWsMessage: vi.fn(),
}));

beforeEach(() => {
  isListening.mockReturnValue(true);
  sendCommand.mockClear();
  createWfmWebSocket.mockClear();
});

describe("setStatusViaWebSocket", () => {
  it("sets the status on the listener's lasting socket, never a throwaway one", async () => {
    const { setStatusViaWebSocket } = await import("../../services/wfmWebSocket");

    const result = await setStatusViaWebSocket("token", "online", null);

    expect(sendCommand).toHaveBeenCalledWith("@wfm|cmd/status/set", {
      status: "online",
      duration: null,
    });
    expect(createWfmWebSocket).not.toHaveBeenCalled();
    expect(result).toEqual({ statusUntil: "2026-10-21T12:00:00Z" });
  });

  it("passes WFM's refusal on", async () => {
    sendCommand.mockRejectedValueOnce(new Error("WFM WS error: app.nope"));
    const { setStatusViaWebSocket } = await import("../../services/wfmWebSocket");

    await expect(setStatusViaWebSocket("token", "ingame", 1800)).rejects.toThrow("app.nope");
  });
});
