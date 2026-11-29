"""Physical input pins -> studio buses (CH1 Vocals, CH2 Instruments), pin level telemetry and the
Audition-style channel catalog. Pure Python; tested in tests/python/test_bridge_routing.py."""
import math
import re
import threading


def clean_hardware_name(raw_name):
    """Extracts a concise OS device name without hardcoded vendor lists, stripping USB VID:PID tags."""
    txt = str(raw_name or "").strip()
    if not txt:
        return "Audio Interface"
    txt = re.sub(r"\s*\([0-9a-fA-F]{4}:[0-9a-fA-F]{4}\)", "", txt).strip()
    paren_match = re.search(r"\(([^()]+)\)?\s*$", txt)
    if paren_match:
        inner = paren_match.group(1).strip()
        inner = re.sub(r"^\d+\s*-\s*", "", inner).strip()
        if inner:
            return inner
    return re.sub(r"^\d+\s*-\s*", "", txt).strip()


def compute_raw_channel_levels(channel_arrays, frames):
    """Computes pre-routing physical peak/RMS dBFS, correlation and active pin indices."""
    if not channel_arrays or frames <= 0:
        return {"channels": 0, "peaksDb": [], "rmsDb": [], "activePins": [], "corr01": 0.0, "duplicatedMono": False}
    peaks_db = []
    rms_db = []
    active_pins = []
    for ch_idx, samples in enumerate(channel_arrays):
        n = min(int(frames), len(samples))
        if n <= 0:
            peaks_db.append(-96.0)
            rms_db.append(-96.0)
            continue
        peak = 0.0
        sum_sq = 0.0
        for i in range(n):
            v = samples[i]
            av = -v if v < 0.0 else v
            if av > peak:
                peak = av
            sum_sq += v * v
        rms = math.sqrt(sum_sq / n)
        p_db = round(20.0 * math.log10(peak), 1) if peak > 1e-5 else -96.0
        r_db = round(20.0 * math.log10(rms), 1) if rms > 1e-5 else -96.0
        peaks_db.append(p_db)
        rms_db.append(r_db)
        if p_db > -45.0:
            active_pins.append(ch_idx)
    corr01 = 0.0
    duplicated = False
    if len(channel_arrays) >= 2:
        n2 = min(int(frames), len(channel_arrays[0]), len(channel_arrays[1]))
        if n2 > 0:
            c0, c1 = channel_arrays[0], channel_arrays[1]
            dot = e0 = e1 = 0.0
            for i in range(n2):
                a, b = c0[i], c1[i]
                dot += a * b
                e0 += a * a
                e1 += b * b
            if e0 > 1e-9 and e1 > 1e-9:
                corr01 = round(dot / math.sqrt(e0 * e1), 3)
            duplicated = corr01 > 0.97 and abs(peaks_db[0] - peaks_db[1]) < 1.2 and peaks_db[0] > -55.0
    return {
        "channels": len(channel_arrays),
        "peaksDb": peaks_db,
        "rmsDb": rms_db,
        "activePins": active_pins,
        "corr01": corr01,
        "duplicatedMono": duplicated,
    }


class _RawPinLevelTracker:
    """Thread-safe adaptive noise-floor, SNR, correlation & transient peak/RMS tracker per physical pin."""

    def __init__(self, num_channels=2):
        self._lock = threading.Lock()
        n = max(0, int(num_channels or 0))
        self._channels = n
        self._peaks = [0.0] * n
        self._sum_sq = [0.0] * n
        self._counts = [0] * n
        self._floors_db = [None] * n
        self._dot01 = 0.0
        self._e0 = 0.0
        self._e1 = 0.0

    def reset(self, num_channels):
        with self._lock:
            n = max(0, int(num_channels or 0))
            self._channels = n
            self._peaks = [0.0] * n
            self._sum_sq = [0.0] * n
            self._counts = [0] * n
            self._floors_db = [None] * n
            self._dot01 = 0.0
            self._e0 = 0.0
            self._e1 = 0.0

    def update(self, channel_arrays, frames):
        if not channel_arrays or frames <= 0:
            return
        n_ch = len(channel_arrays)
        local_peaks = []
        local_sq = []
        local_n = []
        for ch_idx in range(n_ch):
            samples = channel_arrays[ch_idx]
            n = min(int(frames), len(samples))
            pk = 0.0
            sq = 0.0
            for i in range(n):
                v = samples[i]
                av = -v if v < 0.0 else v
                if av > pk:
                    pk = av
                sq += v * v
            local_peaks.append(pk)
            local_sq.append(sq)
            local_n.append(n)
        dot01 = e0 = e1 = 0.0
        if n_ch >= 2:
            n2 = min(int(frames), len(channel_arrays[0]), len(channel_arrays[1]))
            c0, c1 = channel_arrays[0], channel_arrays[1]
            for i in range(n2):
                a, b = c0[i], c1[i]
                dot01 += a * b
                e0 += a * a
                e1 += b * b
        with self._lock:
            if self._channels != n_ch:
                self._channels = n_ch
                self._peaks = [0.0] * n_ch
                self._sum_sq = [0.0] * n_ch
                self._counts = [0] * n_ch
                self._floors_db = [None] * n_ch
                self._dot01 = 0.0
                self._e0 = 0.0
                self._e1 = 0.0
            for c in range(n_ch):
                if local_peaks[c] > self._peaks[c]:
                    self._peaks[c] = local_peaks[c]
                self._sum_sq[c] += local_sq[c]
                self._counts[c] += local_n[c]
            self._dot01 += dot01
            self._e0 += e0
            self._e1 += e1

    def flush(self):
        with self._lock:
            n_ch = self._channels
            peaks_db = []
            rms_db = []
            floors_db = []
            snr_db_list = []
            active_pins = []
            for c in range(n_ch):
                pk = self._peaks[c]
                cnt = self._counts[c]
                rms = math.sqrt(self._sum_sq[c] / cnt) if cnt > 0 else 0.0
                p_db = round(20.0 * math.log10(pk), 1) if pk > 1e-5 else -96.0
                r_db = round(20.0 * math.log10(rms), 1) if rms > 1e-5 else -96.0
                if cnt > 0:
                    cur_fl = self._floors_db[c]
                    if cur_fl is None:
                        cur_fl = max(-90.0, min(-28.0, r_db if r_db > -92.0 else -72.0))
                    elif r_db < cur_fl:
                        cur_fl = cur_fl + 0.35 * (max(-90.0, r_db) - cur_fl)
                    elif (p_db - r_db) < 6.5 and r_db < -28.0:
                        cur_fl = cur_fl + 0.04 * (r_db - cur_fl)
                    cur_fl = max(-90.0, min(-28.0, cur_fl))
                    self._floors_db[c] = cur_fl
                floor_val = round(self._floors_db[c] if self._floors_db[c] is not None else -72.0, 1)
                snr_val = round(p_db - floor_val, 1)
                peaks_db.append(p_db)
                rms_db.append(r_db)
                floors_db.append(floor_val)
                snr_db_list.append(snr_val)
                if p_db > -45.0 and (snr_val >= 9.0 or p_db >= -24.0):
                    active_pins.append(c)
                self._peaks[c] = 0.0
                self._sum_sq[c] = 0.0
                self._counts[c] = 0
            corr01 = 0.0
            if n_ch >= 2 and self._e0 > 1e-9 and self._e1 > 1e-9:
                corr01 = round(self._dot01 / math.sqrt(self._e0 * self._e1), 3)
            self._dot01 = 0.0
            self._e0 = 0.0
            self._e1 = 0.0
            duplicated = (
                n_ch >= 2
                and corr01 > 0.97
                and abs(peaks_db[0] - peaks_db[1]) < 1.2
                and peaks_db[0] > -55.0
            )
            return {
                "channels": n_ch,
                "peaksDb": peaks_db,
                "rmsDb": rms_db,
                "noiseFloorsDb": floors_db,
                "snrDb": snr_db_list,
                "activePins": active_pins,
                "corr01": corr01,
                "duplicatedMono": duplicated,
            }


def build_audition_channel_catalog(clean_name, num_channels, pin_names=None):
    """Builds Audition-style [01M] Mono / [01S] Stereo channel options for a device."""
    safe_name = clean_hardware_name(clean_name)
    total = max(1, int(num_channels or 1))
    pins = list(pin_names) if pin_names else []
    catalog = []

    for ch in range(total):
        code = f"{ch + 1:02d}M"
        pin = str(pins[ch]).strip() if ch < len(pins) and pins[ch] else ""
        if pin and "not connected" not in pin.lower():
            base_label = pin if re.search(r"\b\d+\s*$", pin) else f"{pin} {ch + 1}"
        else:
            base_label = f"{safe_name} {ch + 1}"
        catalog.append(
            {
                "id": str(ch),
                "index": ch,
                "code": code,
                "label": f"[{code}] {base_label}",
                "group": "Mono",
            }
        )

    pair_count = total // 2
    for pair_idx in range(pair_count):
        c1 = pair_idx * 2
        c2 = c1 + 1
        code = f"{pair_idx + 1:02d}S"
        ch_id = "stereo" if pair_idx == 0 else f"stereo:{c1}:{c2}"
        catalog.append(
            {
                "id": ch_id,
                "indices": [c1, c2],
                "code": code,
                "label": f"[{code}] {safe_name} {c1 + 1}/{c2 + 1}",
                "group": "Stereo",
            }
        )
    return catalog


def _channel_number(text, default):
    """A channel number from the studio's routing ("0", "3"), else `default`. "²" passes isdigit() but is
    not a number int() reads, and once raised in the capture thread (audit P2.9)."""
    t = str(text or "").strip()
    if not t.isdecimal():
        return default
    try:
        return int(t)
    except (TypeError, ValueError):
        return default


def _resolve_single_bus(channel_arrays, frames, spec, fallback_ch=0):
    num_ch = len(channel_arrays)
    if frames <= 0 or num_ch == 0:
        return [0.0] * max(0, frames)
    s = str(spec if spec is not None else fallback_ch).strip().lower()
    if s in ("none", "off", "-1", ""):
        return [0.0] * frames
    if s == "stereo":
        c0 = channel_arrays[0]
        c1 = channel_arrays[1] if num_ch > 1 else c0
        return [0.5 * (c0[i] + c1[i]) for i in range(frames)]
    if s.startswith("stereo:"):
        parts = s.split(":")[1:]
        i0 = _channel_number(parts[0], 0) if len(parts) > 0 else 0
        i1 = _channel_number(parts[1], i0 + 1) if len(parts) > 1 else (i0 + 1)
        i0 = i0 if 0 <= i0 < num_ch else 0
        i1 = i1 if 0 <= i1 < num_ch else i0
        c0 = channel_arrays[i0]
        c1 = channel_arrays[i1]
        return [0.5 * (c0[i] + c1[i]) for i in range(frames)]
    idx = _channel_number(s, None)
    if idx is not None:
        if 0 <= idx < num_ch:
            src = channel_arrays[idx]
            return src if isinstance(src, list) else list(src)
        return [0.0] * frames
    return [0.0] * frames


def route_channels_frame(channel_arrays, frames, routing):
    """Routes multi-channel physical inputs cleanly to Studio Bus 1 (Vocals) & Bus 2 (Inst)."""
    rt = routing if isinstance(routing, dict) else {}
    ch1_spec = rt.get("ch1", "0")
    ch2_spec = rt.get("ch2", "1" if len(channel_arrays) > 1 else "none")
    bus1 = _resolve_single_bus(channel_arrays, frames, ch1_spec, fallback_ch=0)
    bus2 = _resolve_single_bus(channel_arrays, frames, ch2_spec, fallback_ch=1)
    return bus1, bus2
