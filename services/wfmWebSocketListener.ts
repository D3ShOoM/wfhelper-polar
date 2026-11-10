import WebSocket from "ws";

import { normalizeErrorMessage } from "../config/shared/errors";
import { withScope } from "./logger";
import {
  WFM_WS_TIMEOUT_MS,
  createWfmWebSocket,
  parseWfmWsMessage,
  sendWfmWsMessage,
} from "./wfmWebSocketCommon";

const log = withScope("wfmWebSocketListener");

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_CAP_MS = 60_000;
const RECONNECT_JITTER_MS = 500;
const PING_INTERVAL_MS = 30_000;
// Retry transient sign-in failures, but stop after repeated token rejection.
const MAX_SIGNIN_FAILURES = 3;

let _active = false;
let _token: string | null = null;
let _onEvent: ((type: string, payload: unknown) => void) | null = null;
let _onAuthGiveUp: (() => void) | null = null;
let _onReconnected: (() => void) | null = null;
// True between this socket's sign-in ack and its close: commands may go out.
let _authenticated = false;
// A sign-in after the first one in a listening run is a reconnect.
let _signedInOnce = false;

// WFM binds a status sent without a duration to the connection that sent it, so
// status commands ride this long-lived socket instead of a throwaway one.
interface PendingCommand {
  route: string;
  id: string | null;
  resolve: (payload: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
const _pending: PendingCommand[] = [];
const _authWaiters: Array<() => void> = [];

function _settleCommand(command: PendingCommand, err: Error | null, payload?: unknown): void {
  const index = _pending.indexOf(command);
  if (index >= 0) _pending.splice(index, 1);
  clearTimeout(command.timer);
  if (err) command.reject(err);
  else command.resolve(payload ?? null);
}

function _failPending(reason: string): void {
  for (const command of [..._pending]) _settleCommand(command, new Error(reason));
}

/** The command a `...:ok` / `...:error` reply answers: by its id, else the oldest of that route. */
function _commandFor(msg: Record<string, unknown>, route: string): PendingCommand | null {
  const base = route.replace(/:(ok|error)$/, "");
  // WFM echoes the command's id back as `id`; the docs call it `refId`.
  const raw = msg.refId ?? msg.id;
  const refId = typeof raw === "string" ? raw : null;
  return (
    (refId ? _pending.find((command) => command.id === refId) : undefined) ??
    _pending.find((command) => command.route === base) ??
    null
  );
}
let _reconnectAttempt = 0;
let _stableTimer: ReturnType<typeof setTimeout> | null = null;
const STABLE_AFTER_MS = 60_000;
let _signInFailures = 0;
let _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let _socket: WebSocket | null = null;
let _pingTimer: ReturnType<typeof setInterval> | null = null;

function _clearTimers(): void {
  if (_reconnectTimer) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
  }
  if (_pingTimer) {
    clearInterval(_pingTimer);
    _pingTimer = null;
  }
}

function _destroySocket(): void {
  _authenticated = false;
  if (!_socket) return;
  try {
    if (_socket.readyState === WebSocket.OPEN || _socket.readyState === WebSocket.CONNECTING) {
      _socket.terminate();
    }
  } catch {
    /* ignore */
  }
  _socket = null;
}

function _reconnectDelay(): number {
  const base = Math.min(RECONNECT_BASE_MS * Math.pow(2, _reconnectAttempt), RECONNECT_CAP_MS);
  const jitter = Math.floor(Math.random() * RECONNECT_JITTER_MS);
  return base + jitter;
}

function _clearStableTimer(): void {
  if (_stableTimer) clearTimeout(_stableTimer);
  _stableTimer = null;
}

function _scheduleReconnect(): void {
  if (!_active) return;
  _clearStableTimer();
  _clearTimers();
  _destroySocket();

  const delay = _reconnectDelay();
  _reconnectAttempt++;
  log.info(`[WFMListener] Reconnecting in ${delay}ms (attempt ${_reconnectAttempt})`);
  _reconnectTimer = setTimeout(() => {
    _reconnectTimer = null;
    if (_active && _token) _connect(_token);
  }, delay);
}

function _connect(token: string): void {
  if (!_active) return;

  _destroySocket();
  let reconnecting = false;
  const socket = createWfmWebSocket();

  _socket = socket;

  const reconnect = (): void => {
    if (reconnecting) return;
    reconnecting = true;
    _scheduleReconnect();
  };

  socket.on("open", () => {
    sendWfmWsMessage(socket, "@wfm|cmd/auth/signIn", { token });
    _pingTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, PING_INTERVAL_MS);
    const pingTimerRef = _pingTimer as { unref?: () => void } | null;
    if (typeof pingTimerRef?.unref === "function") pingTimerRef.unref();
  });

  socket.on("message", (data) => {
    const msg = parseWfmWsMessage(data);
    if (!msg) return;

    const route = typeof msg.route === "string" ? msg.route : "";
    log.info("[WFMListener] <-", route);

    // Replies to our own commands settle them and go no further.
    if (/:(ok|error)$/.test(route) && !route.includes("auth/signIn")) {
      const command = _commandFor(msg, route);
      if (command) {
        const failed = route.endsWith(":error");
        _settleCommand(
          command,
          failed ? new Error(`WFM WS error: ${route} - ${JSON.stringify(msg.payload)}`) : null,
          msg.payload,
        );
        return;
      }
    }

    if (route.endsWith(":error")) {
      log.warn("[WFMListener] Server error:", route, JSON.stringify(msg.payload));
      if (route.includes("auth/signIn")) {
        _signInFailures++;
        if (_signInFailures >= MAX_SIGNIN_FAILURES) {
          log.warn(
            "[WFMListener] Sign-in rejected repeatedly - stopping until the next manual login",
          );
          const notifyGiveUp = _onAuthGiveUp;
          stopListening();
          notifyGiveUp?.();
        } else {
          reconnect();
        }
      }
      return;
    }

    if (route.includes("auth/signIn:ok")) {
      _signInFailures = 0;
      // Backoff resets once the socket has held, not here: a server that
      // authenticates and then closes would otherwise reconnect every second.
      _clearStableTimer();
      _stableTimer = setTimeout(() => {
        _stableTimer = null;
        _reconnectAttempt = 0;
      }, STABLE_AFTER_MS);
      log.info("[WFMListener] Authenticated, listening for events");
      _authenticated = socket === _socket;
      for (const wake of _authWaiters.splice(0)) wake();
      const reconnected = _signedInOnce;
      _signedInOnce = true;
      if (reconnected) {
        try {
          _onReconnected?.();
        } catch (err) {
          log.warn("[WFMListener] onReconnected callback threw:", normalizeErrorMessage(err));
        }
      }
      return;
    }

    if (_onEvent && route && !route.includes("auth/")) {
      try {
        _onEvent(route, msg.payload ?? null);
      } catch (err) {
        log.warn("[WFMListener] onEvent callback threw:", normalizeErrorMessage(err));
      }
    }
  });

  socket.on("error", (err) => {
    log.warn("[WFMListener] Socket error:", normalizeErrorMessage(err));
    reconnect();
  });

  socket.on("close", () => {
    if (socket === _socket) _authenticated = false;
    _failPending("WFM socket closed");
    if (_active) {
      log.info("[WFMListener] Socket closed, will reconnect");
      reconnect();
    }
  });
}

export function startListening(
  token: string,
  onEvent: (type: string, payload: unknown) => void,
  onAuthGiveUp?: () => void,
  onReconnected?: () => void,
): void {
  stopListening();
  _active = true;
  _token = token;
  _onEvent = onEvent;
  _onAuthGiveUp = onAuthGiveUp ?? null;
  _onReconnected = onReconnected ?? null;
  _signedInOnce = false;
  _reconnectAttempt = 0;
  _signInFailures = 0;
  log.info("[WFMListener] Starting");
  _connect(token);
}

/** WFM rotates the session token on ordinary responses; without this the next
 *  reconnect would present the dead one and the listener would give up. */
export function updateListenerToken(token: string): void {
  if (!_active || !token || token === _token) return;
  _token = token;
}

/** True while the listener runs, signed in or on its way back. */
export function isListening(): boolean {
  return _active;
}

function _waitForAuth(timeoutMs: number): Promise<void> {
  if (_authenticated) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const wake = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const index = _authWaiters.indexOf(wake);
      if (index >= 0) _authWaiters.splice(index, 1);
      reject(new Error("WFM socket is not connected"));
    }, timeoutMs);
    _authWaiters.push(wake);
  });
}

/** Sends a command on the signed-in socket and resolves with its `:ok` payload.
 *  Waits out a reconnect in progress, up to the timeout. */
export async function sendCommand(
  route: string,
  payload: Record<string, unknown>,
  timeoutMs = WFM_WS_TIMEOUT_MS,
): Promise<unknown> {
  if (!_active) throw new Error("WFM listener is not running");
  await _waitForAuth(timeoutMs);
  const socket = _socket;
  if (!socket || !_authenticated) throw new Error("WFM socket is not connected");
  return new Promise((resolve, reject) => {
    const command: PendingCommand = {
      route,
      id: null,
      resolve,
      reject,
      timer: setTimeout(
        () => _settleCommand(command, new Error("WFM WebSocket timeout")),
        timeoutMs,
      ),
    };
    _pending.push(command);
    command.id = sendWfmWsMessage(socket, route, payload) ?? null;
    if (socket.readyState !== WebSocket.OPEN) {
      _settleCommand(command, new Error("WFM socket is not connected"));
    }
  });
}

export function stopListening(): void {
  _active = false;
  _token = null;
  _onEvent = null;
  _onAuthGiveUp = null;
  _onReconnected = null;
  _signedInOnce = false;
  _failPending("WFM listener stopped");
  _clearStableTimer();
  _clearTimers();
  _destroySocket();
  _reconnectAttempt = 0;
  log.info("[WFMListener] Stopped");
}
