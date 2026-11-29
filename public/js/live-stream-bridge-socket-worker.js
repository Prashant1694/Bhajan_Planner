/* Web Worker: the audio bridge's live-input socket, off the page's main thread.
 *
 * In bridge mode the interface audio used to arrive on the studio page's main thread, which copied every
 * packet into the input worklet. Any long task there (a DAW render or preview, loading a session, a
 * background tab) starved the worklet and put gaps into the live stream and the monitor. This worker owns
 * that WebSocket instead: audio packets ("bpas") go straight to the input worklet through a MessagePort,
 * and everything else (text messages, multichannel taps) is passed on to the page.
 *
 * Page -> worker: {type:"open", url} | {type:"send", data} | {type:"close"} | {type:"pcm-port", port, channels}
 * Worker -> page: {type:"open"} | {type:"message", data} | {type:"error"} | {type:"close", code, reason}
 */
importScripts("/js/live-stream-bridge-protocol.js?v=1.2");

const Proto = self.LiveStudioBridgeProtocol;
let ws = null;
let pcmPort = null;
let channels = 2;

function onSocketMessage(ev) {
  const d = ev.data;
  if (typeof d === "string") {
    self.postMessage({ type: "message", data: d });
    return;
  }
  if (!(d instanceof ArrayBuffer)) return;
  if (pcmPort && Proto) {
    const pkt = Proto.parseBridgePacket(d);
    if (pkt && pkt.kind === "bpas") {
      if (!pkt.valid) return; // a truncated packet is one block of audio dropped, never an exception
      const c1 = new Float32Array(pkt.ch1);
      const c2 = new Float32Array(pkt.ch2);
      pcmPort.postMessage({ type: "asio-pcm", ch1: c1, ch2: c2, channels }, [c1.buffer, c2.buffer]);
      return;
    }
  }
  self.postMessage({ type: "message", data: d }, [d]);
}

self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type === "open" && !ws) {
    try {
      ws = new WebSocket(msg.url);
    } catch (_) {
      self.postMessage({ type: "error" });
      self.postMessage({ type: "close", code: 1006, reason: "could not open" });
      return;
    }
    ws.binaryType = "arraybuffer";
    ws.onopen = () => self.postMessage({ type: "open" });
    ws.onerror = () => self.postMessage({ type: "error" });
    ws.onclose = (e) => {
      ws = null;
      self.postMessage({ type: "close", code: e.code, reason: e.reason });
    };
    ws.onmessage = onSocketMessage;
  } else if (msg.type === "send") {
    if (ws && ws.readyState === 1) ws.send(msg.data);
  } else if (msg.type === "close") {
    if (ws) ws.close();
    else self.postMessage({ type: "close", code: 1000, reason: "" });
  } else if (msg.type === "pcm-port" && msg.port) {
    pcmPort = msg.port;
    channels = msg.channels === 1 ? 1 : 2;
  }
};
