import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer, type AddressInfo } from "ws";

// A local stand-in for ws.warframe.market that follows WFM's documented rule: a
// status sent without a duration lasts only while the connection that sent it
// stays up; when it closes, the account goes offline and other clients hear it.

vi.mock("../../services/logger", () => ({
  withScope: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

let port = 0;
vi.mock("../../services/wfmWebSocketCommon", async (importActual) => {
  const actual = await importActual<typeof import("../../services/wfmWebSocketCommon")>();
  return {
    ...actual,
    createWfmWebSocket: () => new WebSocket(`ws://127.0.0.1:${port}/socket`, "wfm"),
  };
});

interface Server {
  status: string;
  owner: WebSocket | null;
  clients: Set<WebSocket>;
}

const server: Server = { status: "offline", owner: null, clients: new Set() };
let wss: WebSocketServer;

function send(socket: WebSocket, route: string, payload: unknown, refId?: string): void {
  socket.send(JSON.stringify({ route, payload, ...(refId ? { refId } : {}) }));
}

function broadcast(except: WebSocket | null): void {
  for (const client of server.clients) {
    if (client !== except) send(client, "@wfm|event/status/set", { status: server.status });
  }
}

beforeAll(async () => {
  wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  port = (wss.address() as AddressInfo).port;
  wss.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as {
        route: string;
        payload: Record<string, unknown>;
        id: string;
      };
      if (msg.route === "@wfm|cmd/auth/signIn") {
        server.clients.add(socket);
        send(socket, "@wfm|cmd/auth/signIn:ok", null, msg.id);
        send(socket, "@wfm|event/status/set", { status: server.status });
        return;
      }
      if (msg.route === "@wfm|cmd/status/set") {
        server.status = String(msg.payload.status);
        server.owner = msg.payload.duration ? null : socket;
        send(
          socket,
          "@wfm|cmd/status/set:ok",
          { status: server.status, statusUntil: null },
          msg.id,
        );
        broadcast(socket);
      }
    });
    socket.on("close", () => {
      server.clients.delete(socket);
      if (server.owner === socket) {
        server.owner = null;
        server.status = "offline";
        broadcast(null);
      }
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => wss.close(() => resolve()));
});

async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("WFM status against a socket server that ties it to the connection", () => {
  it("stays online after the set, and comes back after the socket drops", async () => {
    const listener = await import("../../services/wfmWebSocketListener");
    const { setStatusViaWebSocket } = await import("../../services/wfmWebSocket");
    const reconnected = vi.fn();
    listener.startListening("token", vi.fn(), undefined, reconnected);
    await until(() => server.clients.size === 1);

    await setStatusViaWebSocket("token", "online", null);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.status).toBe("online");

    // The server drops our connection: the status goes with it, and the
    // listener's reconnect is reported so presence can put it back.
    for (const client of server.clients) client.terminate();
    await until(() => server.status === "offline");
    await until(() => reconnected.mock.calls.length === 1, 5_000);
    await setStatusViaWebSocket("token", "online", null);
    expect(server.status).toBe("online");

    listener.stopListening();
  });
});
