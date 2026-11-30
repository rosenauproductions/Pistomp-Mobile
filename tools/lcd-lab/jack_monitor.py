"""Audio-side measurements for lcd-lab, run in its own process.

Opens a passive JACK client that:
- counts xruns (JACK's xrun callback),
- samples JACK's DSP load,
- records the hardware inputs (system:capture_1/2) and the pedalboard's
  output as sent to the DAC (mod-monitor:out_1/2) for noise analysis. The
  output shows any interference picked up at the input *after* the
  pedalboard's gain, which is what you hear with a high-gain board.

It runs in a separate process from the renderer on purpose: the JACK process
callback needs the Python GIL, and a renderer busy in Python could otherwise
delay it and cause the very xruns we're trying to measure.
"""
from __future__ import annotations

import ctypes
import ctypes.util
import json
import math
import os
import sys
import time

os.environ.setdefault("JACK_PROMISCUOUS_SERVER", "jack")

JackClient = ctypes.c_void_p
JackPort = ctypes.c_void_p
nframes_t = ctypes.c_uint32
ProcessCB = ctypes.CFUNCTYPE(ctypes.c_int, nframes_t, ctypes.c_void_p)
XrunCB = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p)
JackPortIsInput = 0x1
JackNoStartServer = 0x01
CAPTURE_PORTS = ("system:capture_1", "system:capture_2", "mod-monitor:out_1", "mod-monitor:out_2")
LABELS = {"system:capture_1": "in1", "system:capture_2": "in2", "mod-monitor:out_1": "out1", "mod-monitor:out_2": "out2"}


def _jack():
    lib = ctypes.CDLL(ctypes.util.find_library("jack") or "libjack.so.0")
    lib.jack_client_open.restype = JackClient
    lib.jack_client_open.argtypes = [ctypes.c_char_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_int)]
    lib.jack_set_process_callback.argtypes = [JackClient, ProcessCB, ctypes.c_void_p]
    lib.jack_set_xrun_callback.argtypes = [JackClient, XrunCB, ctypes.c_void_p]
    lib.jack_port_register.restype = JackPort
    lib.jack_port_register.argtypes = [JackClient, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_ulong, ctypes.c_ulong]
    lib.jack_port_get_buffer.restype = ctypes.c_void_p
    lib.jack_port_get_buffer.argtypes = [JackPort, nframes_t]
    lib.jack_port_name.restype = ctypes.c_char_p
    lib.jack_port_name.argtypes = [JackPort]
    lib.jack_connect.argtypes = [JackClient, ctypes.c_char_p, ctypes.c_char_p]
    lib.jack_activate.argtypes = [JackClient]
    lib.jack_deactivate.argtypes = [JackClient]
    lib.jack_client_close.argtypes = [JackClient]
    lib.jack_cpu_load.restype = ctypes.c_float
    lib.jack_cpu_load.argtypes = [JackClient]
    lib.jack_get_sample_rate.restype = nframes_t
    lib.jack_get_sample_rate.argtypes = [JackClient]
    lib.jack_get_buffer_size.restype = nframes_t
    lib.jack_get_buffer_size.argtypes = [JackClient]
    return lib


def analyse(x, sr: int) -> dict:
    """Noise floor and the strongest tones of one channel (float32, ±1 = 0 dBFS)."""
    import numpy as np

    x = x.astype(np.float64)
    x = x - x.mean()
    rms = float(np.sqrt(np.mean(x * x))) if x.size else 0.0
    peak = float(np.max(np.abs(x))) if x.size else 0.0
    db = lambda v: round(20 * math.log10(v), 1) if v > 1e-9 else -180.0  # noqa: E731
    out = {"rms_dbfs": db(rms), "peak_dbfs": db(peak), "tones": []}
    n = 8192
    if x.size < n:
        return out
    win = np.hanning(n)
    step = n // 2
    acc = np.zeros(n // 2 + 1)
    count = 0
    for start in range(0, x.size - n + 1, step):
        acc += np.abs(np.fft.rfft(x[start : start + n] * win)) ** 2
        count += 1
    amp = 2 * np.sqrt(acc / count) / win.sum()  # sine amplitude per bin
    freqs = np.fft.rfftfreq(n, 1 / sr)
    band = (freqs >= 80) & (freqs <= min(20000, sr / 2 - 100))
    floor = float(np.median(amp[band])) or 1e-12
    idx = np.where(band)[0]
    peaks = [i for i in idx[1:-1] if amp[i] >= amp[i - 1] and amp[i] >= amp[i + 1] and amp[i] > floor * 10 ** (12 / 20)]
    peaks.sort(key=lambda i: amp[i], reverse=True)
    out["tones"] = [{"hz": round(float(freqs[i]), 1), "dbfs": db(float(amp[i]))} for i in peaks[:5]]
    out["floor_dbfs_per_bin"] = db(floor)
    return out


def run(seconds: float, out_path: str) -> dict:
    result: dict = {"available": False}
    try:
        return _run(seconds, out_path, result)
    finally:
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(result, f, indent=2)


def _run(seconds: float, out_path: str, result: dict) -> dict:
    try:
        import numpy as np
        jack = _jack()
    except Exception as exc:  # no libjack / numpy
        result["error"] = f"{type(exc).__name__}: {exc}"
        return result

    status = ctypes.c_int(0)
    client = jack.jack_client_open(b"lcd-lab-mon", JackNoStartServer, ctypes.byref(status))
    if not client:
        result["error"] = f"JACK not running (status {status.value})"
        return result

    sr = int(jack.jack_get_sample_rate(client))
    bufsize = int(jack.jack_get_buffer_size(client))
    max_frames = int(sr * (seconds + 2))
    bufs = [np.zeros(max_frames, np.float32) for _ in CAPTURE_PORTS]
    ptrs = [b.ctypes.data for b in bufs]
    state = {"pos": 0, "rec": False, "xruns": 0}

    ports = []
    for name in (b"in_1", b"in_2", b"out_1", b"out_2"):
        p = jack.jack_port_register(client, name, b"32 bit float mono audio", JackPortIsInput, 0)
        ports.append(p)

    @ProcessCB
    def _process(nframes, _arg):
        # Only a C memcpy per port: keep the RT callback as short as possible.
        if not state["rec"]:
            return 0
        pos = state["pos"]
        if pos + nframes > max_frames:
            state["rec"] = False
            return 0
        for i, port in enumerate(ports):
            src = jack.jack_port_get_buffer(port, nframes)
            if src:
                ctypes.memmove(ptrs[i] + pos * 4, src, nframes * 4)
        state["pos"] = pos + nframes
        return 0

    @XrunCB
    def _xrun(_arg):
        state["xruns"] += 1
        return 0

    jack.jack_set_process_callback(client, _process, None)
    jack.jack_set_xrun_callback(client, _xrun, None)
    if jack.jack_activate(client) != 0:
        jack.jack_client_close(client)
        result["error"] = "jack_activate failed"
        return result
    connected = []
    for src, port in zip(CAPTURE_PORTS, ports):
        dst = jack.jack_port_name(port)
        if jack.jack_connect(client, src.encode(), dst) == 0:
            connected.append(src)

    loads = []
    state["rec"] = True
    t_end = time.monotonic() + seconds
    while time.monotonic() < t_end:
        time.sleep(0.25)
        loads.append(float(jack.jack_cpu_load(client)))
    state["rec"] = False
    time.sleep(0.05)
    jack.jack_deactivate(client)
    jack.jack_client_close(client)

    n = state["pos"]
    result.update(
        {
            "available": True,
            "sample_rate": sr,
            "buffer_size": bufsize,
            "xruns": state["xruns"],
            "dsp_load_avg": round(sum(loads) / len(loads), 1) if loads else None,
            "dsp_load_max": round(max(loads), 1) if loads else None,
            "seconds_recorded": round(n / sr, 2),
            "inputs": {LABELS[src]: analyse(bufs[i][:n], sr) for i, src in enumerate(CAPTURE_PORTS) if src in connected},
        }
    )
    return result


if __name__ == "__main__":
    run(float(sys.argv[1]), sys.argv[2])
