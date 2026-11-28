/**
 * One segment of the export on several cores (live-stream-parallel-mix.js): a track's clips and part of its
 * effect rack, rendered block by block on the mix's own clock and handed back to the page.
 *
 * The page sends the URLs of its own engine scripts with "init", so this worker runs exactly the code the
 * page runs. Stems are read from their files page by page: through the local audio bridge for files in the
 * recordings folder (the same ws://127.0.0.1:17940 storage channel the page uses), or from a File.
 *
 * Messages (from the page): { id, msg }; replies: { id, ok, reply | error }.
 */
/* global importScripts */
"use strict";

let server = null;
let storage = null;

async function bridgeFile(desc) {
  const Storage = self.LiveStudioBridgeStorage;
  if (!storage) {
    storage = Storage.createBridgeStorage();
    await storage.connect();
  }
  return new Storage.LazyBridgeFile(storage, desc.path, desc.name, desc.lastModified || 0, desc.start || 0, desc.end, "");
}

async function openSource(desc, sampleRate) {
  const file = desc.kind === "bridge" ? await bridgeFile(desc) : desc.file;
  const pcm = await self.LiveStreamParallelMix.openFileSource(file, sampleRate);
  if (desc.expectFrames != null && pcm.length !== desc.expectFrames) {
    throw new Error(`"${desc.name || (file && file.name) || "a stem"}" has ${pcm.length} frames on disk, the DAW decoded ${desc.expectFrames}: it changed since it was opened.`);
  }
  return pcm;
}

self.onmessage = async (ev) => {
  const data = ev.data || {};
  const id = data.id;
  const msg = data.msg || {};
  try {
    if (msg.type === "init" && !server) {
      importScripts(...(msg.scripts || []));
      server = self.LiveStreamParallelMix.createSegmentServer({ openSource });
    }
    if (!server) throw new Error("The export worker was not initialised.");
    const reply = await server.handle(msg);
    const transfer = reply && reply.left && reply.left.buffer ? [reply.left.buffer, reply.right.buffer] : [];
    self.postMessage({ id, ok: true, reply }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: (err && err.message) || String(err) });
  }
};
