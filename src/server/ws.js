import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

const DEFAULT_MAX_PAYLOAD = 1024 * 1024; // 1 MiB

function encodeFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len > 0 ? Buffer.concat([header, payloadBuf]) : header;
}

/**
 * Production-grade zero-dependency RFC 6455 WebSocket connection wrapper.
 * Supports:
 * - 7/16/64-bit payload lengths & client frame unmasking
 * - Fragmented messages (FIN=0 + continuation frames)
 * - Automatic Ping/Pong keepalive & dead-peer detection
 * - Clean Close handshake & payload size cap
 */
export class WebSocketConnection extends EventEmitter {
  /**
   * @param {import("node:net").Socket} socket
   * @param {object} [options]
   * @param {number} [options.maxPayloadBytes]
   * @param {number} [options.pingIntervalMs]
   */
  constructor(socket, options = {}) {
    super();
    this.socket = socket;
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD;
    this.pingIntervalMs = options.pingIntervalMs ?? 25_000;
    this.closed = false;
    this._buffer = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;
    this._alive = true;

    socket.setNoDelay(true);

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("error", (err) => {
      if (!this.closed) {
        this.emit("error", err);
        this._finalize(1006, err.message);
      }
    });
    socket.on("close", () => {
      this._finalize(1006, "socket closed");
    });

    if (this.pingIntervalMs > 0) {
      this._heartbeat = setInterval(() => {
        if (this.closed) return;
        if (!this._alive) {
          this.close(1001, "heartbeat timeout");
          this.socket.destroy();
          return;
        }
        this._alive = false;
        this.ping();
      }, this.pingIntervalMs);
      if (typeof this._heartbeat.unref === "function") {
        this._heartbeat.unref();
      }
    }
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false;
    return this.socket.write(encodeFrame(OPCODE_TEXT, Buffer.from(String(text), "utf8")));
  }

  sendBinary(data) {
    if (this.closed || this.socket.destroyed) return false;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    return this.socket.write(encodeFrame(OPCODE_BINARY, buf));
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeFrame(OPCODE_PING, payload));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason || "").slice(0, 120), "utf8");
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      if (!this.socket.destroyed) {
        this.socket.write(encodeFrame(OPCODE_CLOSE, payload));
        this.socket.end();
      }
    } catch {
      // Ignore write-after-close
    }
    this._finalize(code, reason);
  }

  _finalize(code, reason) {
    if (this.closed) return;
    this.closed = true;
    if (this._heartbeat) clearInterval(this._heartbeat);
    this._buffer = Buffer.alloc(0);
    this._fragChunks = [];
    this.emit("close", { code, reason });
  }

  _onData(chunk) {
    if (this.closed) return;
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);

    while (this._buffer.length >= 2 && !this.closed) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      // Per RFC 6455 §5.1, all client-to-server frames MUST be masked
      if (!masked) {
        this.close(1002, "Client frames must be masked");
        return;
      }

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, "Message too big");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, "Message too big");
        return;
      }

      const frameSize = offset + 4 + payloadLen;
      if (this._buffer.length < frameSize) return;

      const maskKey = this._buffer.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(payloadLen);
      const dataStart = offset + 4;
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = this._buffer[dataStart + i] ^ maskKey[i & 3];
      }
      this._buffer = this._buffer.subarray(frameSize);

      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    this._alive = true;

    // Control frames may be interleaved inside fragmented messages
    if (opcode === OPCODE_PING) {
      if (!this.socket.destroyed) {
        this.socket.write(encodeFrame(OPCODE_PONG, payload));
      }
      return;
    }
    if (opcode === OPCODE_PONG) {
      return;
    }
    if (opcode === OPCODE_CLOSE) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
      this.close(code, reason);
      return;
    }

    if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (fin) {
        this._dispatchMessage(opcode, payload);
      } else {
        this._fragOpcode = opcode;
        this._fragChunks = [payload];
        this._fragBytes = payload.length;
      }
      return;
    }

    if (opcode === OPCODE_CONTINUATION) {
      if (this._fragOpcode === null) {
        this.close(1002, "Unexpected continuation frame");
        return;
      }
      this._fragBytes += payload.length;
      if (this._fragBytes > this.maxPayloadBytes) {
        this.close(1009, "Fragmented message too big");
        return;
      }
      this._fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragChunks);
        const op = this._fragOpcode;
        this._fragOpcode = null;
        this._fragChunks = [];
        this._fragBytes = 0;
        this._dispatchMessage(op, full);
      }
      return;
    }

    this.close(1002, `Unsupported opcode ${opcode}`);
  }

  _dispatchMessage(opcode, payload) {
    if (opcode === OPCODE_TEXT) {
      this.emit("message", { isBinary: false, data: payload.toString("utf8") });
    } else {
      this.emit("message", { isBinary: true, data: new Uint8Array(payload) });
    }
  }
}

/**
 * Perform RFC 6455 HTTP -> WebSocket upgrade handshake on an incoming Upgrade request.
 */
export function acceptWebSocketUpgrade(req, socket, head = Buffer.alloc(0), options = {}) {
  const upgrade = String(req.headers.upgrade || "").toLowerCase();
  const key = req.headers["sec-websocket-key"];
  const version = req.headers["sec-websocket-version"];

  if (upgrade !== "websocket" || !key || version !== "13") {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return null;
  }

  const accept = createHash("sha1")
    .update(`${key}${WS_MAGIC_GUID}`)
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n")
  );

  const ws = new WebSocketConnection(socket, options);
  if (head && head.length > 0) {
    const initial = Buffer.from(head);
    queueMicrotask(() => {
      if (!ws.closed) ws._onData(initial);
    });
  }
  return ws;
}

/**
 * Reject an HTTP Upgrade request with a clean HTTP status & JSON body.
 */
export function rejectUpgrade(socket, statusCode, message) {
  const statusText =
    statusCode === 401
      ? "Unauthorized"
      : statusCode === 403
        ? "Forbidden"
        : statusCode === 404
          ? "Not Found"
          : statusCode === 409
            ? "Conflict"
            : statusCode >= 500
              ? "Internal Server Error"
              : "Bad Request";
  const body = JSON.stringify({ error: { code: "UPGRADE_REJECTED", message } });
  socket.write(
    [
      `HTTP/1.1 ${statusCode} ${statusText}`,
      "Content-Type: application/json; charset=utf-8",
      `Content-Length: ${Buffer.byteLength(body)}`,
      "Connection: close",
      "",
      body,
    ].join("\r\n")
  );
  socket.destroy();
}
