"""Capture telemetry: the interface's real sample rate, measured from delivered frames.

The audio interface runs on its own crystal; its rate differs slightly from the nominal 48 kHz and from
the PC clock. Blocks arrive with jitter, so the rate is a least-squares fit of frames over time across a
long window rather than a simple difference. The studio compensates drift itself (bp-asio-ingest); this
is reported so dropouts and clock problems can be diagnosed.
"""
from collections import deque


class CaptureRateMeter:
    def __init__(self, window_s=120.0, min_span_s=5.0):
        self.window_s = float(window_s)
        self.min_span_s = float(min_span_s)
        self.samples = deque()

    def reset(self):
        self.samples.clear()

    def update(self, total_frames, now):
        """total_frames: frames delivered so far (monotonic counter); now: monotonic seconds."""
        if self.samples and total_frames < self.samples[-1][1]:
            self.samples.clear()  # counter restarted (device switch)
        self.samples.append((float(now), float(total_frames)))
        while len(self.samples) > 2 and now - self.samples[0][0] > self.window_s:
            self.samples.popleft()

    def rate_hz(self):
        n = len(self.samples)
        if n < 3 or self.samples[-1][0] - self.samples[0][0] < self.min_span_s:
            return None
        t0 = self.samples[0][0]
        mean_t = sum(t - t0 for t, _ in self.samples) / n
        mean_f = sum(f for _, f in self.samples) / n
        num = sum((t - t0 - mean_t) * (f - mean_f) for t, f in self.samples)
        den = sum((t - t0 - mean_t) ** 2 for t, _ in self.samples)
        return num / den if den > 0 else None

    def drift_ppm(self, nominal_hz):
        rate = self.rate_hz()
        if rate is None or not nominal_hz:
            return None
        return (rate / float(nominal_hz) - 1.0) * 1e6
