/**
 * The laptop's recordings folder, reached through the local audio bridge (docs/bridge-protocol.md, Storage).
 *
 * The bridge keeps every session in a visible folder on this laptop (E:\BhajanPlanner by default, never
 * OneDrive) and records the CH1 / CH2 stems there itself, bit-exact. This module talks to it over
 * ws://127.0.0.1:17940/?mode=storage and exposes that folder as File System Access-style handles, so the
 * recorder, the session vault and the DAW use it exactly like a folder picked with showDirectoryPicker,
 * without any prompt. Writes go to a swap file that is fsynced and renamed into place on close(), the same
 * commit-on-close behaviour as the browser's own writable streams.
 */
(function (rootScope, factory) {
  const api = factory(rootScope);
  if (rootScope && typeof rootScope === "object") {
    rootScope.LiveStudioBridgeStorage = api;
  }
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : self), function (scope) {
  "use strict";

  const STORAGE_URL = "ws://127.0.0.1:17940/?mode=storage";
  const ROOT_NAME = "BhajanPlanner";
  const READ_CHUNK = 4 * 1024 * 1024;
  const HASH_TIMEOUT_MS = 10 * 60 * 1000; // a 2 GB master is hashed in a few seconds; slow disks get room
  const WRITE_CHUNK = 4 * 1024 * 1024;
  const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.()-]{0,127}$/;
  const textEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

  function namedError(name, message, code) {
    let err;
    try {
      err = new DOMException(message, name);
    } catch (_) {
      err = new Error(message);
      err.name = name;
    }
    if (code) {
      try { err.bridgeCode = code; } catch (_) { }
    }
    return err;
  }

  function responseError(res) {
    const code = (res && res.code) || "io";
    const message = (res && res.error) || "The audio bridge could not complete the request.";
    const name = code === "not_found"
      ? "NotFoundError"
      : code === "type_mismatch"
        ? "TypeMismatchError"
        : code === "disk_full"
          ? "QuotaExceededError"
          : code === "busy"
            ? "InvalidStateError"
            : "NotAllowedError";
    return namedError(name, message, code);
  }

  function checkName(name) {
    const n = String(name || "");
    if (!SAFE_NAME.test(n) || /[. ]$/.test(n)) throw new TypeError(`Name is not allowed: ${n.slice(0, 40)}`);
    return n;
  }

  function mimeFor(name) {
    const n = String(name).toLowerCase();
    if (n.endsWith(".wav")) return "audio/wav";
    if (n.endsWith(".mp3")) return "audio/mpeg";
    if (n.endsWith(".flac")) return "audio/flac";
    if (n.endsWith(".json")) return "application/json";
    if (n.endsWith(".csv")) return "text/csv";
    return "application/octet-stream";
  }

  async function toBytes(data) {
    if (data == null) return new Uint8Array(0);
    if (typeof data === "string") return textEncoder ? textEncoder.encode(data) : Uint8Array.from(globalThis.Buffer.from(data, "utf8"));
    if (data instanceof Uint8Array) return data;
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (typeof data.arrayBuffer === "function") return new Uint8Array(await data.arrayBuffer());
    throw new TypeError("Unsupported data type for write().");
  }

  // ---- request / response client -----------------------------------------------------------------
  function createStorageClient(options = {}) {
    const WS = options.WebSocketImpl || scope.WebSocket;
    const url = options.url || STORAGE_URL;
    const timeoutMs = options.timeoutMs || 30000;
    let ws = null;
    let nextId = 1;
    let info = null;
    let open = false;
    const pending = new Map();
    const closeListeners = new Set();

    function settle(id, ok, value) {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      clearTimeout(p.timer);
      if (ok) p.resolve(value);
      else p.reject(value);
    }

    function onMessage(data) {
      if (typeof data === "string") {
        let msg;
        try {
          msg = JSON.parse(data);
        } catch (_) {
          return;
        }
        if (msg && msg.type === "storage-info") {
          info = msg;
          return;
        }
        if (msg && msg.type === "res") settle(msg.id, Boolean(msg.ok), msg.ok ? msg : responseError(msg));
        return;
      }
      const buf = data instanceof ArrayBuffer ? data : (data && data.buffer instanceof ArrayBuffer ? data.buffer : null);
      if (!buf || buf.byteLength < 8) return;
      const view = new DataView(buf, data.byteOffset || 0);
      const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
      if (magic !== "BPFR") return;
      const id = view.getUint32(4, true);
      settle(id, true, new Uint8Array(buf, (data.byteOffset || 0) + 8, (data.byteLength || buf.byteLength) - 8));
    }

    function connect() {
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn(value);
        };
        try {
          ws = new WS(url);
        } catch (err) {
          reject(err);
          return;
        }
        ws.binaryType = "arraybuffer";
        const timer = setTimeout(() => {
          finish(reject, new Error("The audio bridge did not answer on the storage channel."));
          try { ws.close(); } catch (_) { }
        }, options.connectTimeoutMs || 4000);
        ws.onmessage = (ev) => {
          onMessage(ev.data);
          if (!settled && info) {
            open = true;
            finish(resolve, info);
          }
        };
        ws.onclose = () => {
          open = false;
          const err = new Error("The audio bridge storage connection closed.");
          for (const id of Array.from(pending.keys())) settle(id, false, err);
          finish(reject, err);
          closeListeners.forEach((fn) => {
            try { fn(); } catch (_) { }
          });
        };
        ws.onerror = () => { };
      });
    }

    function enqueue(id, op, send, ms) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => settle(id, false, new Error(`Audio bridge storage request timed out (${op}).`)), ms || timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          if (!ws || ws.readyState !== 1) throw new Error("The audio bridge is not connected.");
          send();
        } catch (err) {
          settle(id, false, err);
        }
      });
    }

    function request(op, fields = {}, ms) {
      const id = nextId++;
      return enqueue(id, op, () => ws.send(JSON.stringify(Object.assign({}, fields, { type: "req", id, op }))), ms);
    }

    // A request that carries bytes: "BPFW" | u32 id | u32 header length | JSON header | bytes.
    // File writes use it ({ path, offset }); so does audio for a hosted VST3 ({ op: "vst3-process", ... }),
    // whose reply is the processed audio.
    function sendBinary(fields, bytes, op, ms) {
      const id = nextId++;
      const header = textEncoder.encode(JSON.stringify(fields));
      const frame = new Uint8Array(12 + header.byteLength + bytes.byteLength);
      frame.set([66, 80, 70, 87], 0); // "BPFW"
      const view = new DataView(frame.buffer);
      view.setUint32(4, id, true);
      view.setUint32(8, header.byteLength, true);
      frame.set(header, 12);
      frame.set(bytes, 12 + header.byteLength);
      return enqueue(id, op, () => ws.send(frame.buffer), ms);
    }

    function writeBytes(path, offset, bytes) {
      return sendBinary({ path, offset }, bytes, "write");
    }

    function binaryRequest(fields, bytes, ms) {
      return sendBinary(fields, bytes, String((fields && fields.op) || "binary"), ms);
    }

    function close() {
      try {
        if (ws) ws.close();
      } catch (_) { }
    }

    return {
      connect,
      request,
      writeBytes,
      binaryRequest,
      close,
      onClose: (fn) => {
        closeListeners.add(fn);
        return () => closeListeners.delete(fn);
      },
      isOpen: () => open && Boolean(ws) && ws.readyState === 1,
      get info() {
        return info;
      }
    };
  }

  // ---- File System Access-style handles -------------------------------------------------------------
  class BridgeWritableFileStream {
    constructor(client, target, swap) {
      this._c = client;
      this._target = target;
      this._swap = swap;
      this._pos = 0;
      this._closed = false;
    }

    async write(chunk) {
      if (this._closed) throw namedError("InvalidStateError", "The stream is closed.");
      if (chunk && typeof chunk === "object" && typeof chunk.type === "string" &&
        !ArrayBuffer.isView(chunk) && !(chunk instanceof ArrayBuffer) && typeof chunk.arrayBuffer !== "function") {
        if (chunk.type === "seek") return this.seek(chunk.position);
        if (chunk.type === "truncate") return this.truncate(chunk.size);
        if (chunk.type === "write") {
          if (chunk.position != null) this._pos = Math.max(0, Number(chunk.position) || 0);
          return this.write(chunk.data);
        }
        throw new TypeError(`Unknown write command: ${chunk.type}`);
      }
      const bytes = await toBytes(chunk);
      for (let off = 0; off < bytes.byteLength; off += WRITE_CHUNK) {
        const part = bytes.subarray(off, Math.min(bytes.byteLength, off + WRITE_CHUNK));
        await this._c.writeBytes(this._swap, this._pos, part);
        this._pos += part.byteLength;
      }
      if (bytes.byteLength === 0) await this._c.writeBytes(this._swap, this._pos, bytes);
    }

    async seek(position) {
      this._pos = Math.max(0, Number(position) || 0);
    }

    async truncate(size) {
      const n = Math.max(0, Number(size) || 0);
      await this._c.request("truncate", { path: this._swap, size: n });
      if (this._pos > n) this._pos = n;
    }

    // A failed close (the bridge restarting) can be retried: the bytes are still in the swap file.
    async close() {
      if (this._committed) return;
      this._closed = true;
      await this._c.request("move", { path: this._swap, to: this._target });
      this._committed = true;
    }

    async abort() {
      this._closed = true;
      await this._c.request("remove", { path: this._swap }).catch(() => { });
    }
  }

  /**
   * A file in the recordings folder that is read only when needed: slice() / arrayBuffer() / text() /
   * stream() fetch just the bytes asked for. getFile() copies the whole file into the browser first, which
   * for a two-hour stem (a gigabyte) means that much memory or Chrome blob storage on C:. toBlob() makes a
   * real Blob when one is needed (a download link). `lazy` tells the two apart.
   */
  class LazyBridgeFile {
    constructor(client, path, name, lastModified, start, end, type) {
      this._c = client;
      this._path = path;
      this._start = start;
      this._end = end;
      this.name = name;
      this.lastModified = lastModified;
      this.type = type || "";
      this.size = Math.max(0, end - start);
      this.lazy = true;
    }

    /** Where the bytes are: enough for a worker to open the same file over its own bridge connection. */
    get bridgeRef() {
      return { path: this._path.slice(), start: this._start, end: this._end, name: this.name, lastModified: this.lastModified };
    }

    slice(start, end, type) {
      const n = this.size;
      const at = (v, d) => {
        let x = v == null ? d : Math.trunc(Number(v)) || 0;
        if (x < 0) x = Math.max(0, n + x);
        return Math.min(n, x);
      };
      const a = at(start, 0);
      const b = Math.max(a, at(end, n));
      return new LazyBridgeFile(this._c, this._path, this.name, this.lastModified, this._start + a, this._start + b, type || "");
    }

    async arrayBuffer() {
      const out = new Uint8Array(this.size);
      let got = 0;
      for (let off = this._start; off < this._end; off += READ_CHUNK) {
        const part = await this._c.request("read", { path: this._path, offset: off, length: Math.min(READ_CHUNK, this._end - off) });
        const bytes = part instanceof Uint8Array ? part : new Uint8Array(part);
        out.set(bytes.subarray(0, Math.min(bytes.length, this.size - got)), got);
        got += bytes.length;
        if (bytes.length < Math.min(READ_CHUNK, this._end - off)) break; // the file is shorter than it was
      }
      return got >= this.size ? out.buffer : out.buffer.slice(0, got);
    }

    async text() {
      return new TextDecoder().decode(await this.arrayBuffer());
    }

    stream() {
      let off = this._start;
      return new ReadableStream({
        pull: async (controller) => {
          if (off >= this._end) {
            controller.close();
            return;
          }
          const len = Math.min(READ_CHUNK, this._end - off);
          const part = await this._c.request("read", { path: this._path, offset: off, length: len });
          off += len;
          controller.enqueue(part instanceof Uint8Array ? part : new Uint8Array(part));
        }
      });
    }

    async toBlob() {
      const parts = [];
      for (let off = this._start; off < this._end; off += READ_CHUNK) {
        parts.push(await this._c.request("read", { path: this._path, offset: off, length: Math.min(READ_CHUNK, this._end - off) }));
      }
      return new File(parts, this.name, { type: this.type, lastModified: this.lastModified });
    }

    // The bridge hashes the file where it lies (no bytes cross the socket): { size, sha256, pcmSha256?,
    // pcmBytes? }. Only for the whole file; null for a slice. Rejects on a bridge without the "hash" op.
    async sha256() {
      if (this._start !== 0) return null;
      return this._c.request("hash", { path: this._path }, HASH_TIMEOUT_MS);
    }
  }

  class BridgeFileHandle {
    constructor(client, path, name) {
      this.kind = "file";
      this.name = name;
      this._c = client;
      this._path = path;
    }

    async _stat() {
      const st = await this._c.request("stat", { path: this._path });
      if (st.kind !== "file") throw namedError("NotFoundError", `${this.name} was not found.`, "not_found");
      return st;
    }

    // Not part of the File System Access API: the size without downloading the file.
    async getSize() {
      return (await this._stat()).size;
    }

    async getFile() {
      const st = await this._stat();
      const parts = [];
      for (let off = 0; off < st.size; off += READ_CHUNK) {
        parts.push(await this._c.request("read", { path: this._path, offset: off, length: Math.min(READ_CHUNK, st.size - off) }));
      }
      return new File(parts, this.name, { type: mimeFor(this.name), lastModified: st.mtime || Date.now() });
    }

    // Not part of the File System Access API: SHA-256 computed by the bridge (see LazyBridgeFile.sha256).
    async sha256() {
      return this._c.request("hash", { path: this._path }, HASH_TIMEOUT_MS);
    }

    // Not part of the File System Access API: the file without copying it into the browser (LazyBridgeFile).
    async getLazyFile() {
      const st = await this._stat();
      return new LazyBridgeFile(this._c, this._path, this.name, st.mtime || Date.now(), 0, st.size, mimeFor(this.name));
    }

    async createWritable(options = {}) {
      const dir = this._path.slice(0, -1);
      const swap = dir.concat(`${this.name}.${Math.random().toString(36).slice(2, 12)}.bpswap`);
      if (options.keepExistingData) {
        const st = await this._c.request("stat", { path: this._path });
        if (st.kind === "file") await this._c.request("copy", { path: this._path, to: swap });
        else await this._c.request("truncate", { path: swap, size: 0 });
      } else {
        await this._c.request("truncate", { path: swap, size: 0 });
      }
      return new BridgeWritableFileStream(this._c, this._path, swap);
    }

    async isSameEntry(other) {
      return Boolean(other && other._c === this._c && other._path && other._path.join("/") === this._path.join("/"));
    }

    async queryPermission() {
      return "granted";
    }

    async requestPermission() {
      return "granted";
    }
  }

  class BridgeDirectoryHandle {
    constructor(client, path, name) {
      this.kind = "directory";
      this.name = name;
      this._c = client;
      this._path = path;
      this.isBridgeStorage = true;
    }

    async getDirectoryHandle(name, options = {}) {
      const p = this._path.concat(checkName(name));
      const st = await this._c.request("stat", { path: p });
      if (st.kind === "file") throw namedError("TypeMismatchError", `${name} is a file.`, "type_mismatch");
      if (!st.kind) {
        if (!options.create) throw namedError("NotFoundError", `${name} was not found.`, "not_found");
        await this._c.request("mkdir", { path: p });
      }
      return new BridgeDirectoryHandle(this._c, p, name);
    }

    async getFileHandle(name, options = {}) {
      const p = this._path.concat(checkName(name));
      const st = await this._c.request("stat", { path: p });
      if (st.kind === "directory") throw namedError("TypeMismatchError", `${name} is a folder.`, "type_mismatch");
      if (!st.kind) {
        if (!options.create) throw namedError("NotFoundError", `${name} was not found.`, "not_found");
        await this._c.request("truncate", { path: p, size: 0 });
      }
      return new BridgeFileHandle(this._c, p, name);
    }

    async removeEntry(name, options = {}) {
      await this._c.request("remove", { path: this._path.concat(checkName(name)), recursive: Boolean(options.recursive) });
    }

    async *entries() {
      const res = await this._c.request("list", { path: this._path });
      for (const e of res.entries || []) {
        const p = this._path.concat(e.name);
        yield [e.name, e.kind === "directory" ? new BridgeDirectoryHandle(this._c, p, e.name) : new BridgeFileHandle(this._c, p, e.name)];
      }
    }

    async *values() {
      for await (const [, handle] of this.entries()) yield handle;
    }

    async *keys() {
      for await (const [name] of this.entries()) yield name;
    }

    [Symbol.asyncIterator]() {
      return this.entries();
    }

    async isSameEntry(other) {
      return Boolean(other && other._c === this._c && other._path && other._path.join("/") === this._path.join("/"));
    }

    async queryPermission() {
      return "granted";
    }

    async requestPermission() {
      return "granted";
    }

    // Not part of the File System Access API. Crash recovery of a .parts folder: a part that was still a
    // swap file when the page died becomes the part.
    async adoptSwapFiles() {
      return this._c.request("adopt-swaps", { path: this._path });
    }

    // On the root: "delete" a session by moving it to Deleted/<date>/<uid> on the laptop's disk.
    async trashSession(sessionDate, sessionUid) {
      try {
        return await this._c.request("trash", { path: this._path.concat(["Recordings", checkName(sessionDate), checkName(sessionUid)]) });
      } catch (err) {
        if (/Unknown storage operation/i.test(String(err && err.message))) {
          throw new Error("This audio bridge cannot move recordings to Deleted yet: update and restart it.");
        }
        throw err;
      }
    }
  }

  // One storage object per page. Handles route every request through whichever connection is current,
  // so a session's folder handles keep working if the bridge connection drops and comes back.
  function createBridgeStorage(options = {}) {
    let client = null;
    const closeListeners = new Set();
    const notConnected = () => Promise.reject(namedError("NotAllowedError", "The audio bridge is not connected.", "offline"));
    const transport = {
      request: (op, fields, ms) => (client ? client.request(op, fields, ms) : notConnected()),
      writeBytes: (path, offset, bytes) => (client ? client.writeBytes(path, offset, bytes) : notConnected()),
      binaryRequest: (fields, bytes, ms) => (client ? client.binaryRequest(fields, bytes, ms) : notConnected())
    };
    const root = new BridgeDirectoryHandle(transport, [], ROOT_NAME);
    return {
      async connect() {
        if (client && client.isOpen()) return client.info;
        const next = createStorageClient(options);
        const info = await next.connect();
        client = next;
        next.onClose(() => {
          if (client === next) client = null;
          closeListeners.forEach((fn) => {
            try { fn(); } catch (_) { }
          });
        });
        return info;
      },
      isOpen: () => Boolean(client && client.isOpen()),
      get info() {
        return client ? client.info : null;
      },
      onClose: (fn) => {
        closeListeners.add(fn);
        return () => closeListeners.delete(fn);
      },
      close: () => {
        if (client) client.close();
      },
      rootHandle: () => root,
      request: transport.request,
      binaryRequest: transport.binaryRequest,
      recordStart: (sessionDate, sessionUid) => transport.request("record-start", { sessionDate, sessionUid }, 15000),
      recordStop: () => transport.request("record-stop", {}, 60000),
      recordStatus: () => transport.request("record-status"),
      chooseFolder: () => transport.request("choose-folder", {}, 10 * 60 * 1000),
      refreshInfo: () => transport.request("info")
    };
  }

  return {
    STORAGE_URL,
    ROOT_NAME,
    createBridgeStorage,
    BridgeDirectoryHandle,
    BridgeFileHandle,
    LazyBridgeFile
  };
});
