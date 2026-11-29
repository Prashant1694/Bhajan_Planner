/**
 * A WAV source read from its file a page at a time, for the export's workers: a two-hour stem stays on the
 * SSD and only the pages the render is at are in memory (no copy of the stem per worker).
 *
 * The samples are exactly the DAW decoder's (live-stream-daw-media.js decodeWavProgressive): 24-bit
 * x / 8388608, 16-bit x / 32768, 32-bit integer x / 2147483648, 32-bit float as is, each stored as float32.
 * A CompactPcm stem (16-bit integers k with scale 1 / 32768) gives the mix engine the same products, because
 * k * 2^-15 is exact. So a mix rendered from a PagedPcm equals one rendered from the decoded stem, bit for bit.
 *
 *   const pcm = await PagedPcm.open(file, { sampleRate: 48000 });  // a File, Blob or LazyBridgeFile
 *   await pcm.ensure(sf0, sf1);   // before rendering: the source frames the next stretch reads
 *   const v = pcm.view(sf0, sf1); // synchronous: { L, R (null for mono), base }, sample sf is v.L[sf - v.base]
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./live-stream-daw-media"));
  } else {
    root.LiveStreamPagedPcm = factory(root.LiveStudioDawMedia);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (DawMedia) {
  "use strict";

  const PAGE_FRAMES = 1 << 18; // 262144 frames: 5.5 s at 48 kHz, 1 MB per channel
  const KEEP_PAGES = 6;

  // decodeWavProgressive's conversion, for `n` frames of interleaved PCM, into float32 channels
  function convert(raw, fmt, n, outs) {
    const { bits, format, channels } = fmt;
    const bps = bits / 8;
    const block = bps * channels;
    const isFloat = format === 3 && bits === 32;
    const b = new Uint8Array(raw);
    const v = new DataView(raw);
    for (let c = 0; c < outs.length; c += 1) {
      const out = outs[c];
      let p = c * bps;
      if (bits === 24) {
        for (let i = 0; i < n; i += 1, p += block) {
          let x = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16);
          if (x & 0x800000) x |= ~0xffffff;
          out[i] = x / 8388608;
        }
      } else if (bits === 16) {
        for (let i = 0; i < n; i += 1, p += block) out[i] = v.getInt16(p, true) / 32768;
      } else if (isFloat) {
        for (let i = 0; i < n; i += 1, p += block) out[i] = v.getFloat32(p, true);
      } else {
        for (let i = 0; i < n; i += 1, p += block) out[i] = v.getInt32(p, true) / 2147483648;
      }
    }
  }

  class PagedPcm {
    constructor(file, head, options) {
      const o = options || {};
      this.paged = true;
      this.file = file;
      this.fmt = head.fmt;
      this.dataOffset = head.dataOffset;
      this.block = (head.fmt.bits / 8) * head.fmt.channels;
      this.length = Math.floor(head.dataSize / this.block);
      this.sampleRate = head.fmt.sampleRate;
      this.numberOfChannels = Math.min(2, head.fmt.channels);
      this.duration = this.length / this.sampleRate;
      this.pageFrames = Math.max(1024, Number(o.pageFrames) || PAGE_FRAMES);
      this.keepPages = Math.max(2, Number(o.keepPages) || KEEP_PAGES);
      this.pages = new Map();
      this.tick = 0;
      this.loads = 0;
      this.scratchL = new Float32Array(0);
      this.scratchR = new Float32Array(0);
    }

    /** null when the file is not a WAV the DAW decoder reads, or has another rate than options.sampleRate. */
    static async open(file, options) {
      const o = options || {};
      const head = await DawMedia.readWavHead(file);
      if (!head) return null;
      const { format, channels, bits, sampleRate } = head.fmt;
      const isFloat = format === 3 && bits === 32;
      if (!(isFloat || (format === 1 && (bits === 16 || bits === 24 || bits === 32))) || channels < 1 || channels > 8) return null;
      if (o.sampleRate && Math.abs(sampleRate - o.sampleRate) > 0.5) return null;
      const pcm = new PagedPcm(file, head, o);
      return pcm.length > 0 ? pcm : null;
    }

    pageOf(sf) {
      return Math.floor(sf / this.pageFrames);
    }

    async load(p) {
      const f0 = p * this.pageFrames;
      const n = Math.min(this.pageFrames, this.length - f0);
      const raw = await this.file.slice(this.dataOffset + f0 * this.block, this.dataOffset + (f0 + n) * this.block).arrayBuffer();
      if (raw.byteLength < n * this.block) throw new Error(`"${this.file.name || "source"}" ended early while reading frame ${f0}.`);
      const outs = [new Float32Array(n)];
      if (this.numberOfChannels > 1) outs.push(new Float32Array(n));
      convert(raw, this.fmt, n, outs);
      this.loads += 1;
      return { L: outs[0], R: outs[1] || null };
    }

    /** Loads every page that [sf0, sf1) touches; older pages beyond the cache size are dropped. */
    async ensure(sf0, sf1) {
      const a = Math.max(0, Math.floor(sf0));
      const b = Math.min(this.length, Math.ceil(sf1));
      if (b <= a) return;
      const p0 = this.pageOf(a);
      const p1 = this.pageOf(b - 1);
      for (let p = p0; p <= p1; p += 1) {
        let pg = this.pages.get(p);
        if (!pg) {
          pg = await this.load(p);
          this.pages.set(p, pg);
        }
        pg.used = ++this.tick;
      }
      if (this.pages.size > this.keepPages) {
        const old = Array.from(this.pages.entries())
          .filter(([p]) => p < p0 || p > p1)
          .sort((x, y) => x[1].used - y[1].used);
        for (let k = 0; k < old.length && this.pages.size > this.keepPages; k += 1) this.pages.delete(old[k][0]);
      }
    }

    /** The samples [sf0, sf1) (clamped to the file), which ensure() must have loaded. */
    view(sf0, sf1) {
      const a = Math.max(0, Math.floor(sf0));
      const b = Math.min(this.length, Math.ceil(sf1));
      if (b <= a) return { L: this.scratchL, R: this.numberOfChannels > 1 ? this.scratchR : null, base: a };
      const p0 = this.pageOf(a);
      const p1 = this.pageOf(b - 1);
      if (p0 === p1) {
        const pg = this.pages.get(p0);
        if (!pg) throw new Error(`PagedPcm: frames ${a}..${b} were read before they were loaded.`);
        return { L: pg.L, R: pg.R, base: p0 * this.pageFrames };
      }
      // a stretch across a page boundary: copied into scratch arrays (the same float32 values)
      const n = b - a;
      if (this.scratchL.length < n) {
        this.scratchL = new Float32Array(n);
        if (this.numberOfChannels > 1) this.scratchR = new Float32Array(n);
      }
      for (let p = p0; p <= p1; p += 1) {
        const pg = this.pages.get(p);
        if (!pg) throw new Error(`PagedPcm: frames ${a}..${b} were read before they were loaded.`);
        const pageStart = p * this.pageFrames;
        const from = Math.max(a, pageStart);
        const to = Math.min(b, pageStart + pg.L.length);
        this.scratchL.set(pg.L.subarray(from - pageStart, to - pageStart), from - a);
        if (pg.R) this.scratchR.set(pg.R.subarray(from - pageStart, to - pageStart), from - a);
      }
      return { L: this.scratchL, R: this.numberOfChannels > 1 ? this.scratchR : null, base: a };
    }
  }

  return { PAGE_FRAMES, PagedPcm, convert };
});
