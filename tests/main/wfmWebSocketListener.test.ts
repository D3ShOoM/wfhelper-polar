import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../services/logger", () => ({
  withScope: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

type Handler = (...args: unknown[]) => void;

class FakeSocket {
  handlers = new Map<string, Handler[]>();
  readyState = 1; // WebSocket.OPEN
  on(event: string, handler: Handler): this {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) handler(...args);
  }
  terminate(): void {}
  ping(): void {}
}

const sockets: FakeSocket[] = [];

vi.mock("../../services/wfmWebSocketCommon", () => ({
  WFM_WS_TIMEOUT_MS: 15_000,
  createWfmWebSocket: vi.fn(() => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  }),
  // Tests emit already-parsed objects; pass them straight through.
  parseWfmWsMessage: (data: unknown) => data,
  sendWfmWsMessage: vi.fn(),
}));

type Listener = typeof import("../../services/wfmWebSocketListener");

async function freshListener(): Promise<Listener> {
  vi.resetModules();
  sockets.length = 0;
  return import("../../services/wfmWebSocketListener");
}

function failSignIn(socket: FakeSocket): void {
  socket.emit("open");
  socket.emit("message", { route: "cmd/auth/signIn:error", payload: { code: 502 } });
}

async function advanceToNextSocket(): Promise<void> {
  // Backoff caps at 60s; run all pending timers to fire the reconnect.
  await vi.runOnlyPendingTimersAsync();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("wfmWebSocketListener sign-in errors", () => {
  it("retries a transient sign-in error and keeps delivering events after recovery", async () => {
    const listener = await freshListener();
    const onEvent = vi.fn();
    listener.startListening("token", onEvent);
    expect(sockets).toHaveLength(1);

    failSignIn(sockets[0]);
    await advanceToNextSocket();
    expect(sockets).toHaveLength(2);

    sockets[1].emit("open");
    sockets[1].emit("message", { route: "cmd/auth/signIn:ok", payload: {} });
    sockets[1].emit("message", { route: "event/orders/new", payload: { id: 1 } });
    expect(onEvent).toHaveBeenCalledWith("event/orders/new", { id: 1 });
  });

  it("stops for good and fires the give-up callback after three sign-in rejections", async () => {
    const listener = await freshListener();
    const onAuthGiveUp = vi.fn();
    listener.startListening("token", vi.fn(), onAuthGiveUp);

    failSignIn(sockets[0]);
    await advanceToNextSocket();
    failSignIn(sockets[1]);
    await advanceToNextSocket();
    expect(sockets).toHaveLength(3);
    expect(onAuthGiveUp).not.toHaveBeenCalled();

    failSignIn(sockets[2]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveLength(3);
    expect(onAuthGiveUp).toHaveBeenCalledTimes(1);
  });

  it("a successful sign-in resets the failure count", async () => {
    const listener = await freshListener();
    listener.startListening("token", vi.fn());

    failSignIn(sockets[0]);
    await advanceToNextSocket();

    sockets[1].emit("open");
    sockets[1].emit("message", { route: "cmd/auth/signIn:ok", payload: {} });

    // Two more failures after the reset: without it this would be the third
    // strike and the listener would stop instead of reconnecting.
    sockets[1].emit("message", { route: "cmd/auth/signIn:error", payload: {} });
    await advanceToNextSocket();
    failSignIn(sockets[2]);
    await advanceToNextSocket();
    expect(sockets).toHaveLength(4);
  });
});

describe("wfmWebSocketListener reconnect backoff", () => {
  function authenticateThenClose(socket: FakeSocket): void {
    socket.emit("open");
    socket.emit("message", { route: "cmd/auth/signIn:ok" });
    socket.emit("close");
  }

  it("backs off a server that authenticates and then drops the socket", async () => {
    const listener = await freshListener();
    listener.startListening("token", vi.fn());

    // Five rounds of authenticate-then-close, never holding long enough to settle.
    for (let round = 0; round < 5; round++) {
      authenticateThenClose(sockets[sockets.length - 1]);
      await advanceToNextSocket();
    }

    expect(sockets).toHaveLength(6);
    // A reset-on-signIn would reconnect at the 1s base delay forever; backing
    // off means the pending delay has grown well past it.
    vi.advanceTimersByTime(1_500);
    expect(sockets).toHaveLength(6);

    listener.stopListening();
  });

  it("resets the backoff once a connection has held", async () => {
    const listener = await freshListener();
    listener.startListening("token", vi.fn());

    authenticateThenClose(sockets[0]);
    await advanceToNextSocket();

    sockets[1].emit("open");
    sockets[1].emit("message", { route: "cmd/auth/signIn:ok" });
    await vi.advanceTimersByTimeAsync(60_000);
    sockets[1].emit("close");
    await advanceToNextSocket();

    expect(sockets).toHaveLength(3);

    listener.stopListening();
  });
});

describe("wfmWebSocketListener token rotation", () => {
  it("reconnects with the rotated token rather than the dead one", async () => {
    const listener = await freshListener();
    const common = await import("../../services/wfmWebSocketCommon");
    const send = vi.mocked(common.sendWfmWsMessage);
    listener.startListening("first", vi.fn());

    listener.updateListenerToken("second");
    sockets[0].emit("open");
    sockets[0].emit("close");
    await advanceToNextSocket();
    send.mockClear();
    sockets[1].emit("open");

    const sent = JSON.stringify(send.mock.calls);
    expect(sent).toContain("second");
    expect(sent).not.toContain("first");

    listener.stopListening();
  });

  it("ignores a rotation once listening has stopped", async () => {
    const listener = await freshListener();
    listener.startListening("first", vi.fn());
    listener.stopListening();

    expect(() => listener.updateListenerToken("second")).not.toThrow();
    expect(sockets).toHaveLength(1);
  });
});

describe("wfmWebSocketListener commands", () => {
  async function signedIn(onEvent = vi.fn(), onReconnected = vi.fn()) {
    const listener = await freshListener();
    const common = await import("../../services/wfmWebSocketCommon");
    const send = vi.mocked(common.sendWfmWsMessage);
    send.mockReturnValue("msg-1");
    listener.startListening("token", onEvent, undefined, onReconnected);
    sockets[0].emit("open");
    sockets[0].emit("message", { route: "@wfm|cmd/auth/signIn:ok" });
    return { listener, send, onEvent, onReconnected };
  }

  it("sends a status on the lasting socket and resolves with WFM's answer", async () => {
    const { listener, send, onEvent } = await signedIn();
    const answer = listener.sendCommand("@wfm|cmd/status/set", {
      status: "online",
      duration: null,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(send).toHaveBeenLastCalledWith(sockets[0], "@wfm|cmd/status/set", {
      status: "online",
      duration: null,
    });
    sockets[0].emit("message", {
      route: "@wfm|cmd/status/set:ok",
      refId: "msg-1",
      payload: { status: "online", statusUntil: null },
    });
    await expect(answer).resolves.toEqual({ status: "online", statusUntil: null });
    // Our own reply is not an outside status change.
    expect(onEvent).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    listener.stopListening();
  });

  it("rejects on a WFM error or a dropped socket", async () => {
    const { listener } = await signedIn();
    const refused = listener.sendCommand("@wfm|cmd/status/set", { status: "online" });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].emit("message", { route: "@wfm|cmd/status/set:error", payload: "app.nope" });
    await expect(refused).rejects.toThrow("app.nope");

    const dropped = listener.sendCommand("@wfm|cmd/status/set", { status: "online" });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].emit("close");
    await expect(dropped).rejects.toThrow("closed");
    listener.stopListening();
  });

  it("waits for a reconnect in progress before sending", async () => {
    const { listener, send } = await signedIn();
    sockets[0].emit("close");
    send.mockClear();

    const answer = listener.sendCommand("@wfm|cmd/status/set", { status: "ingame" });
    // First reconnect waits about a second; the command's own timeout is 15.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(2);
    expect(send).not.toHaveBeenCalledWith(
      expect.anything(),
      "@wfm|cmd/status/set",
      expect.anything(),
    );
    sockets[1].emit("open");
    sockets[1].emit("message", { route: "@wfm|cmd/auth/signIn:ok" });
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenLastCalledWith(sockets[1], "@wfm|cmd/status/set", { status: "ingame" });
    sockets[1].emit("message", { route: "@wfm|cmd/status/set:ok", payload: { status: "ingame" } });
    await expect(answer).resolves.toEqual({ status: "ingame" });
    listener.stopListening();
  });

  it("reports a reconnect, but not the first sign-in", async () => {
    const { listener, onReconnected } = await signedIn();
    expect(onReconnected).not.toHaveBeenCalled();

    sockets[0].emit("close");
    await advanceToNextSocket();
    sockets[1].emit("open");
    sockets[1].emit("message", { route: "@wfm|cmd/auth/signIn:ok" });
    expect(onReconnected).toHaveBeenCalledTimes(1);
    listener.stopListening();
  });

  it("refuses commands while not listening", async () => {
    const listener = await freshListener();
    await expect(listener.sendCommand("@wfm|cmd/status/set", {})).rejects.toThrow("not running");
  });
});
