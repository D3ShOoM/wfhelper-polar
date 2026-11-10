import WebSocket from "ws";

import { normalizeErrorMessage } from "../config/shared/errors";
import type { WfmStatus } from "../config/shared/wfm";
import { withScope } from "./logger";
import {
  WFM_WS_TIMEOUT_MS,
  createWfmWebSocket,
  parseWfmWsMessage,
  sendWfmWsMessage,
} from "./wfmWebSocketCommon";
import * as listener from "./wfmWebSocketListener";

const log = withScope("wfmWebSocket");

const STATUS_SET_ROUTE = "@wfm|cmd/status/set";

function statusUntilOf(payload: unknown): string | null {
  const until = (payload as { statusUntil?: unknown } | null)?.statusUntil;
  return typeof until === "string" ? until : null;
}

/** Set the account status. WFM keeps a status sent without a duration only while
 *  the connection that sent it stays up, so it goes over the listener's lasting
 *  socket; `durationSeconds` asks WFM to hold it past a disconnect, then expire it. */
export async function setStatusViaWebSocket(
  token: string,
  status: WfmStatus,
  durationSeconds: number | null = null,
): Promise<{ statusUntil: string | null }> {
  if (listener.isListening()) {
    const payload = await listener.sendCommand(STATUS_SET_ROUTE, {
      status,
      duration: durationSeconds,
    });
    return { statusUntil: statusUntilOf(payload) };
  }
  return setStatusOnShortSocket(token, status, durationSeconds);
}

/** Only for when no listener runs: a status without a duration ends with this socket. */
function setStatusOnShortSocket(
  token: string,
  status: WfmStatus,
  durationSeconds: number | null,
): Promise<{ statusUntil: string | null }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let statusOk = false;
    let statusUntil: string | null = null;
    const socket = createWfmWebSocket({ handshakeTimeout: WFM_WS_TIMEOUT_MS });

    const timer = setTimeout(() => {
      done(new Error("WFM WebSocket timeout"));
    }, WFM_WS_TIMEOUT_MS);

    function closeSocket(): void {
      try {
        if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
          socket.close(1000);
        }
      } catch (err) {
        log.warn("[WFMWebSocket] socket.close failed:", normalizeErrorMessage(err));
      }
    }

    function done(err?: Error | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeSocket();
      if (err) reject(err);
      else resolve({ statusUntil });
    }

    socket.on("open", () => {
      sendWfmWsMessage(socket, "@wfm|cmd/auth/signIn", { token });
    });

    socket.on("message", (data) => {
      const msg = parseWfmWsMessage(data);
      if (!msg) return;

      const route = typeof msg.route === "string" ? msg.route : "";
      log.info("[WFMWebSocket] <-", route);

      if (route.endsWith(":error")) {
        done(new Error(`WFM WS error: ${route} - ${JSON.stringify(msg.payload)}`));
        return;
      }

      if (route.includes("auth/signIn:ok")) {
        sendWfmWsMessage(socket, STATUS_SET_ROUTE, { status, duration: durationSeconds });
        return;
      }

      if (route.includes("status/set:ok")) {
        statusUntil = statusUntilOf(msg.payload);
        statusOk = true;
        done(null);
      }
    });

    socket.on("error", (err) => {
      done(err instanceof Error ? err : new Error(normalizeErrorMessage(err)));
    });

    socket.on("close", () => {
      done(statusOk ? null : new Error("WS closed unexpectedly"));
    });
  });
}
