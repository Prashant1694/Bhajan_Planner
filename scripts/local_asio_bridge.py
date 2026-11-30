"""
Bhajan Planner Local Native Audio Bridge (Zero-Cost Zero-Pip Companion)

Streams 2 routed audio buses (Ch1: Vocals, Ch2: Instruments) at 48 kHz Float32 PCM
over ws://127.0.0.1:17940 directly to the Bhajan Planner Live Studio browser tab
(`bp-asio-ingest` AudioWorklet), bypassing Windows Shared Mode 1-channel mono summing.

Capture backends (in automatic priority order):
  1. WASAPI Exclusive (`AUDCLNT_SHAREMODE_EXCLUSIVE` via ctypes COM):
     Acquires true discrete 2-ch+ hardware inputs (e.g. Behringer UMC / USB Audio CODEC)
     at the ADC's physical channel count even when Windows Sound Control Panel
     defaults Shared Mode to 1 channel, with ZERO third-party pip packages.
  2. Native 64-bit COM ASIO (`IASIO` via HKLM\\SOFTWARE\\ASIO):
     Connects directly to ASIO drivers (ASIO4ALL v2, Behringer USB ASIO, Soundcraft, etc.)
     when selected or matched to external USB pins.
  3. PortAudio `sounddevice` (when installed) or Windows WaveIn (`winmm`) fallback.
"""

import argparse
import asyncio
import base64
import ctypes
from ctypes import wintypes
import collections
import hashlib
import json
import math
import os
import queue
import re
import signal
import struct
import subprocess
import sys
import threading
import time
import uuid

# Pure protocol / routing / telemetry code lives in the bp_bridge package next to this script (unit-tested).
# Capture backends and the WebSocket server stay here; ASIO workers re-launch this file by path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bp_bridge.protocol import (  # noqa: E402
    BRIDGE_VERSION,
    CAPABILITIES,
    PROTOCOL_VERSION,
    pack_bpas_packet,
    pack_bpmc_packet,
    version_fields,
)
from bp_bridge.routing import (  # noqa: E402
    _RawPinLevelTracker,
    _resolve_single_bus,
    build_audition_channel_catalog,
    clean_hardware_name,
    compute_raw_channel_levels,
    route_channels_frame,
)
from bp_bridge.telemetry import CaptureRateMeter  # noqa: E402
from bp_bridge.protocol import pack_file_read_reply, parse_file_write  # noqa: E402
from bp_bridge.storage import (  # noqa: E402
    MIN_FREE_BYTES_TO_RECORD,
    RECORDINGS_DIR,
    RecordingsStore,
    StemRecorder,
    StorageError,
    default_root,
    load_config,
    resolve_root,
    save_config,
)
from bp_bridge.origin import OriginPolicy, tk_allow_prompt, tk_choose_folder, tk_choose_vst3_folder  # noqa: E402
from bp_bridge.vst3_host import Vst3Error, Vst3Host  # noqa: E402
from urllib.parse import parse_qs, urlsplit  # noqa: E402

DEFAULT_HOST = "127.0.0.1"
# The bridge listens on this laptop only: on any other address the whole network would get its rights
# (recordings, the audio interface, plugins). Audit P2.9.
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
DEFAULT_PORT = 17940
DEFAULT_RATE = 48000
DEFAULT_BLOCKSIZE = 512
MAX_WS_FRAME_BYTES = 16 * 1024 * 1024 + 65536

# Bit-exact stem tap: run_bridge points this at StemRecorder.feed. It receives the routed CH1 / CH2 buses of
# every captured block, the same samples that go into the BPAS packets, before anything else touches them.
_STEM_SINK = None
# Synthetic capture device for testing without hardware (--test-source); listed before the real devices.
_TEST_SOURCE = None

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

AUDCLNT_SHAREMODE_SHARED = 0
AUDCLNT_SHAREMODE_EXCLUSIVE = 1
AUDCLNT_E_DEVICE_INVALIDATED = 0x88890004
AUDCLNT_E_DEVICE_IN_USE = 0x8889000A
AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED = 0x88890019




def enumerate_windows_asio_registry():
    """Reads registered ASIO drivers directly from Windows Registry (HKLM\\SOFTWARE\\ASIO)."""
    if sys.platform != "win32":
        return []
    drivers = []
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\ASIO") as key:
            count = winreg.QueryInfoKey(key)[0]
            for i in range(count):
                sub_name = winreg.EnumKey(key, i)
                desc = sub_name
                clsid_str = ""
                dll_path = ""
                try:
                    with winreg.OpenKey(key, sub_name) as sub:
                        try:
                            desc, _ = winreg.QueryValueEx(sub, "Description")
                        except OSError:
                            pass
                        try:
                            clsid_str, _ = winreg.QueryValueEx(sub, "CLSID")
                        except OSError:
                            pass
                except OSError:
                    pass
                if clsid_str:
                    try:
                        with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, rf"CLSID\{clsid_str}\InprocServer32") as ck:
                            dll_path, _ = winreg.QueryValueEx(ck, "")
                    except OSError:
                        pass
                drivers.append({"name": sub_name, "description": desc, "clsid": clsid_str, "dllPath": dll_path})
    except OSError:
        pass
    return drivers


# ==============================================================================
# NATIVE WINDOWS COM DEFINITIONS (WASAPI EXCLUSIVE + 64-BIT COM ASIO)
# ==============================================================================

if sys.platform == "win32":
    class _COM_GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", ctypes.c_uint32),
            ("Data2", ctypes.c_uint16),
            ("Data3", ctypes.c_uint16),
            ("Data4", ctypes.c_ubyte * 8),
        ]

    def _guid(s):
        return _COM_GUID.from_buffer_copy(uuid.UUID(s).bytes_le)

    class _PROPERTYKEY(ctypes.Structure):
        _fields_ = [("fmtid", _COM_GUID), ("pid", ctypes.c_uint32)]

    class _PROPVARIANT(ctypes.Structure):
        _fields_ = [
            ("vt", ctypes.c_uint16),
            ("wReserved1", ctypes.c_uint16),
            ("wReserved2", ctypes.c_uint16),
            ("wReserved3", ctypes.c_uint16),
            ("pVal", ctypes.c_void_p),
            ("pPad", ctypes.c_void_p),
        ]

    class _WAVEFORMATEX(ctypes.Structure):
        _pack_ = 1
        _fields_ = [
            ("wFormatTag", ctypes.c_uint16),
            ("nChannels", ctypes.c_uint16),
            ("nSamplesPerSec", ctypes.c_uint32),
            ("nAvgBytesPerSec", ctypes.c_uint32),
            ("nBlockAlign", ctypes.c_uint16),
            ("wBitsPerSample", ctypes.c_uint16),
            ("cbSize", ctypes.c_uint16),
        ]

    class _WAVEFORMATEXTENSIBLE(ctypes.Structure):
        _pack_ = 1
        _fields_ = [
            ("Format", _WAVEFORMATEX),
            ("wValidBitsPerSample", ctypes.c_uint16),
            ("dwChannelMask", ctypes.c_uint32),
            ("SubFormat", _COM_GUID),
        ]

    class _ASIOChannelInfo(ctypes.Structure):
        _pack_ = 4
        _fields_ = [
            ("channel", ctypes.c_int32),
            ("isInput", ctypes.c_int32),
            ("isActive", ctypes.c_int32),
            ("channelGroup", ctypes.c_int32),
            ("type", ctypes.c_int32),
            ("name", ctypes.c_char * 32),
        ]

    class _ASIOBufferInfo(ctypes.Structure):
        _pack_ = 4
        _fields_ = [
            ("isInput", ctypes.c_int32),
            ("channelNum", ctypes.c_int32),
            ("buffers", ctypes.c_void_p * 2),
        ]

    class _ASIOCallbacks(ctypes.Structure):
        _fields_ = [
            ("bufferSwitch", ctypes.c_void_p),
            ("sampleRateDidChange", ctypes.c_void_p),
            ("asioMessage", ctypes.c_void_p),
            ("bufferSwitchTimeInfo", ctypes.c_void_p),
        ]

    CLSID_MMDeviceEnumerator = _guid("{BCDE0395-E52F-467C-8E3D-C4579291692E}")
    IID_IMMDeviceEnumerator = _guid("{A95664D2-9614-4F35-A746-DE8DB63617E6}")
    IID_IAudioClient = _guid("{1CB9AD4C-DBFA-4c32-B178-C2F568A703B2}")
    IID_IAudioCaptureClient = _guid("{C8ADBD64-E71E-48a0-A4DE-185C395CD317}")
    PKEY_Device_DeviceDesc = _PROPERTYKEY(_guid("{a45c254e-df1c-4efd-8020-67d146a850e0}"), 2)
    PKEY_Device_FriendlyName = _PROPERTYKEY(_guid("{a45c254e-df1c-4efd-8020-67d146a850e0}"), 14)
    PKEY_Device_EnumeratorName = _PROPERTYKEY(_guid("{a45c254e-df1c-4efd-8020-67d146a850e0}"), 24)
    PKEY_DeviceInterface_FriendlyName = _PROPERTYKEY(_guid("{026e516e-b814-414b-83cd-856d6fef4822}"), 2)
    PKEY_Device_BusReportedDeviceDesc = _PROPERTYKEY(_guid("{540b947e-8b40-45bc-a8a2-6a0b894cbda2}"), 4)
    PKEY_AudioEndpoint_FormFactor = _PROPERTYKEY(_guid("{1da5d803-d492-4edd-8c23-e0c0ffee7f0e}"), 0)
    KSDATAFORMAT_SUBTYPE_PCM = _guid("{00000001-0000-0010-8000-00aa00389b71}")
    KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = _guid("{00000003-0000-0010-8000-00aa00389b71}")

    _WIN32_APIS = None

    def _get_win32_apis():
        global _WIN32_APIS
        if _WIN32_APIS is not None:
            return _WIN32_APIS
        ole32 = ctypes.windll.ole32
        user32 = ctypes.windll.user32

        ole32.CoInitialize.argtypes = [ctypes.c_void_p]
        ole32.CoInitialize.restype = ctypes.c_int32
        ole32.CoInitializeEx.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        ole32.CoInitializeEx.restype = ctypes.c_int32
        ole32.CoUninitialize.argtypes = []
        ole32.CoUninitialize.restype = None
        ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
        ole32.CoTaskMemFree.restype = None
        ole32.CoCreateInstance.argtypes = [
            ctypes.POINTER(_COM_GUID),
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.POINTER(_COM_GUID),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        ole32.CoCreateInstance.restype = ctypes.c_int32

        user32.CreateWindowExW.argtypes = [
            ctypes.c_uint32,
            ctypes.c_wchar_p,
            ctypes.c_wchar_p,
            ctypes.c_uint32,
            ctypes.c_int32,
            ctypes.c_int32,
            ctypes.c_int32,
            ctypes.c_int32,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
        ]
        user32.CreateWindowExW.restype = ctypes.c_void_p
        user32.DestroyWindow.argtypes = [ctypes.c_void_p]
        user32.DestroyWindow.restype = ctypes.c_int32
        user32.PeekMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32]
        user32.PeekMessageW.restype = ctypes.c_int32
        user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
        user32.TranslateMessage.restype = ctypes.c_int32
        user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
        user32.DispatchMessageW.restype = ctypes.c_ssize_t

        _WIN32_APIS = (ole32, user32)
        return _WIN32_APIS


def _make_waveformat(channels, rate, bits, is_float=False):
    block_align = channels * (bits // 8)
    if is_float or bits == 24 or channels > 2:
        wf = _WAVEFORMATEXTENSIBLE()
        wf.Format.wFormatTag = 0xFFFE
        wf.Format.nChannels = channels
        wf.Format.nSamplesPerSec = rate
        wf.Format.nAvgBytesPerSec = rate * block_align
        wf.Format.nBlockAlign = block_align
        wf.Format.wBitsPerSample = bits
        wf.Format.cbSize = 22
        wf.wValidBitsPerSample = bits
        wf.dwChannelMask = 0x3 if channels == 2 else (0x1 if channels == 1 else ((1 << channels) - 1))
        wf.SubFormat = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT if is_float else KSDATAFORMAT_SUBTYPE_PCM
        return wf
    return _WAVEFORMATEX(
        wFormatTag=1,
        nChannels=channels,
        nSamplesPerSec=rate,
        nAvgBytesPerSec=rate * block_align,
        nBlockAlign=block_align,
        wBitsPerSample=bits,
        cbSize=0,
    )


def _probe_wasapi_exclusive_format(ac_vtbl, ac_ptr, preferred_rate=48000):
    is_supported = ctypes.WINFUNCTYPE(
        ctypes.c_int32, ctypes.c_void_p, ctypes.c_int32, ctypes.c_void_p, ctypes.c_void_p
    )(ac_vtbl[7])

    rates = [preferred_rate, 44100] if preferred_rate != 44100 else [44100, 48000]
    for ch in (8, 6, 4, 2, 1):
        for rate in rates:
            for bits, is_float in ((24, False), (32, True), (16, False), (32, False)):
                wf = _make_waveformat(ch, rate, bits, is_float=is_float)
                hr = is_supported(ac_ptr, AUDCLNT_SHAREMODE_EXCLUSIVE, ctypes.byref(wf), None)
                if hr == 0:
                    return {
                        "channels": ch,
                        "rate": rate,
                        "bits": bits,
                        "isFloat": is_float,
                    }
    return None


def _read_prop_value(ole32, svt, store, pkey):
    pv = _PROPVARIANT()
    hr = ctypes.WINFUNCTYPE(
        ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(_PROPERTYKEY), ctypes.POINTER(_PROPVARIANT)
    )(svt[5])(store, ctypes.byref(pkey), ctypes.byref(pv))
    if hr != 0:
        return None
    if pv.vt == 31 and pv.pVal:  # VT_LPWSTR
        val = ctypes.wstring_at(pv.pVal)
        ole32.CoTaskMemFree(ctypes.c_void_p(pv.pVal))
        return val
    if pv.vt == 19:  # VT_UI4
        return int(pv.pVal or 0) & 0xFFFFFFFF
    return None


def _get_active_capture_endpoint_ids():
    """Returns frozenset of currently ACTIVE Core Audio capture IMMDevice endpoint IDs."""
    if sys.platform != "win32":
        return frozenset()
    ids = set()
    coinit_done = False
    try:
        ole32, _ = _get_win32_apis()
        hr_co = ole32.CoInitialize(None)
        coinit_done = hr_co in (0, 1)
        enum_ptr = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(
            ctypes.byref(CLSID_MMDeviceEnumerator), None, 1, ctypes.byref(IID_IMMDeviceEnumerator), ctypes.byref(enum_ptr)
        )
        if hr != 0 or not enum_ptr.value:
            return frozenset()
        evt = ctypes.cast(ctypes.cast(enum_ptr, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
        coll = ctypes.c_void_p()
        ctypes.WINFUNCTYPE(
            ctypes.c_int32, ctypes.c_void_p, ctypes.c_int32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p)
        )(evt[3])(enum_ptr, 1, 1, ctypes.byref(coll))
        if coll.value:
            cvt = ctypes.cast(ctypes.cast(coll, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
            cnt = ctypes.c_uint32()
            ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32))(cvt[3])(coll, ctypes.byref(cnt))
            for idx in range(cnt.value):
                dev = ctypes.c_void_p()
                if ctypes.WINFUNCTYPE(
                    ctypes.c_int32, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p)
                )(cvt[4])(coll, idx, ctypes.byref(dev)) == 0 and dev.value:
                    dvt = ctypes.cast(ctypes.cast(dev, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
                    id_ptr = ctypes.c_wchar_p()
                    if ctypes.WINFUNCTYPE(
                        ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_wchar_p)
                    )(dvt[5])(dev, ctypes.byref(id_ptr)) == 0 and id_ptr.value:
                        ids.add(id_ptr.value)
                        ole32.CoTaskMemFree(ctypes.cast(id_ptr, ctypes.c_void_p))
                    ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(dvt[2])(dev)
            ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(cvt[2])(coll)
        ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(evt[2])(enum_ptr)
    except Exception:
        return frozenset()
    finally:
        if coinit_done:
            ole32.CoUninitialize()
    return frozenset(ids)


def _enumerate_wasapi_devices(include_loopback=False):
    """Enumerates active Windows audio inputs with true Core Audio PnP topology and WASAPI Exclusive capabilities."""
    if sys.platform != "win32":
        return []
    out = []
    coinit_done = False
    try:
        ole32, _ = _get_win32_apis()
        hr_co = ole32.CoInitialize(None)
        coinit_done = hr_co in (0, 1)
        enum_ptr = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(
            ctypes.byref(CLSID_MMDeviceEnumerator),
            None,
            1,
            ctypes.byref(IID_IMMDeviceEnumerator),
            ctypes.byref(enum_ptr),
        )
        if hr != 0 or not enum_ptr.value:
            return []

        evt = ctypes.cast(ctypes.cast(enum_ptr, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))

        # Check unplugged HDAUDIO jack state for accurate topology hint on onboard devices
        has_unplugged_hd_jack = False
        all_coll = ctypes.c_void_p()
        ctypes.WINFUNCTYPE(
            ctypes.c_int32, ctypes.c_void_p, ctypes.c_int32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p)
        )(evt[3])(enum_ptr, 1, 0x8, ctypes.byref(all_coll))
        if all_coll.value:
            acvt_all = ctypes.cast(ctypes.cast(all_coll, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
            unplugged_cnt = ctypes.c_uint32()
            ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32))(acvt_all[3])(
                all_coll, ctypes.byref(unplugged_cnt)
            )
            has_unplugged_hd_jack = unplugged_cnt.value > 0
            ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(acvt_all[2])(all_coll)

        coll = ctypes.c_void_p()
        ctypes.WINFUNCTYPE(
            ctypes.c_int32, ctypes.c_void_p, ctypes.c_int32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p)
        )(evt[3])(enum_ptr, 1, 1, ctypes.byref(coll))
        if not coll.value:
            ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(evt[2])(enum_ptr)
            return []

        cvt = ctypes.cast(ctypes.cast(coll, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
        cnt = ctypes.c_uint32()
        ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32))(cvt[3])(
            coll, ctypes.byref(cnt)
        )

        for idx in range(cnt.value):
            dev = ctypes.c_void_p()
            if ctypes.WINFUNCTYPE(
                ctypes.c_int32, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p)
            )(cvt[4])(coll, idx, ctypes.byref(dev)) != 0:
                continue
            dvt = ctypes.cast(ctypes.cast(dev, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))

            # Device Endpoint ID
            ep_id = str(idx)
            id_ptr = ctypes.c_wchar_p()
            if ctypes.WINFUNCTYPE(
                ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_wchar_p)
            )(dvt[5])(dev, ctypes.byref(id_ptr)) == 0 and id_ptr.value:
                ep_id = id_ptr.value
                ole32.CoTaskMemFree(ctypes.cast(id_ptr, ctypes.c_void_p))

            # Core Audio Property Store (FriendlyName, EnumeratorName USB/HDAUDIO/ROOT, FormFactor)
            fname = f"Audio Device {idx}"
            enumerator = ""
            iface_name = ""
            bus_desc = ""
            ep_desc = ""
            form_factor = 0
            store = ctypes.c_void_p()
            if ctypes.WINFUNCTYPE(
                ctypes.c_int32, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p)
            )(dvt[4])(dev, 0, ctypes.byref(store)) == 0 and store.value:
                svt = ctypes.cast(
                    ctypes.cast(store, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p)
                )
                fname = _read_prop_value(ole32, svt, store, PKEY_Device_FriendlyName) or fname
                enumerator = str(_read_prop_value(ole32, svt, store, PKEY_Device_EnumeratorName) or "")
                iface_name = str(_read_prop_value(ole32, svt, store, PKEY_DeviceInterface_FriendlyName) or "")
                bus_desc = str(_read_prop_value(ole32, svt, store, PKEY_Device_BusReportedDeviceDesc) or "")
                ep_desc = str(_read_prop_value(ole32, svt, store, PKEY_Device_DeviceDesc) or "")
                ff_val = _read_prop_value(ole32, svt, store, PKEY_AudioEndpoint_FormFactor)
                if isinstance(ff_val, int):
                    form_factor = ff_val
                ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(svt[2])(store)

            ac = ctypes.c_void_p()
            hr_ac = ctypes.WINFUNCTYPE(
                ctypes.c_int32,
                ctypes.c_void_p,
                ctypes.POINTER(_COM_GUID),
                ctypes.c_uint32,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_void_p),
            )(dvt[3])(dev, ctypes.byref(IID_IAudioClient), 1, None, ctypes.byref(ac))

            shared_ch = 2
            excl_fmt = None
            if hr_ac == 0 and ac.value:
                acvt = ctypes.cast(
                    ctypes.cast(ac, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p)
                )
                mix_ptr = ctypes.POINTER(_WAVEFORMATEX)()
                if ctypes.WINFUNCTYPE(
                    ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.POINTER(_WAVEFORMATEX))
                )(acvt[8])(ac, ctypes.byref(mix_ptr)) == 0 and mix_ptr:
                    shared_ch = int(mix_ptr.contents.nChannels)
                    ole32.CoTaskMemFree(mix_ptr)
                excl_fmt = _probe_wasapi_exclusive_format(acvt, ac, DEFAULT_RATE)
                ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(acvt[2])(ac)

            ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(dvt[2])(dev)

            if not excl_fmt:
                continue

            is_loopback = (form_factor == 10) or ("stereo mix" in ep_desc.lower()) or ("stereo mix" in fname.lower())
            if is_loopback and not include_loopback:
                continue

            bus_upper = enumerator.strip().upper()
            if is_loopback:
                dev_category = "loopback"
            elif bus_upper in ("USB", "USB4", "1394", "THUNDERBOLT"):
                dev_category = "external_interface"
            elif bus_upper in ("ROOT", "SWD", "BTHENUM", "BTHHFENUM"):
                dev_category = "virtual"
            else:
                dev_category = "onboard"

            meta_clean = re.sub(r"^\d+\s*-\s*", "", (bus_desc or iface_name or "")).strip()
            clean = meta_clean or clean_hardware_name(fname)
            topo_hint = (
                "USB Hardware"
                if dev_category == "external_interface"
                else ("Virtual Audio Driver" if dev_category == "virtual" else ("Built-in Array" + (" (Ext Jack Unplugged)" if has_unplugged_hd_jack else "")))
            )
            out.append(
                {
                    "id": f"wasapi_excl:{idx}",
                    "endpointId": ep_id,
                    "index": idx,
                    "name": fname,
                    "cleanName": clean,
                    "busType": bus_upper or "UNKNOWN",
                    "deviceCategory": dev_category,
                    "isLoopback": is_loopback,
                    "topologyHint": topo_hint,
                    "hostApi": "WASAPI Exclusive",
                    "isAsio": False,
                    "isExclusive": True,
                    "backend": "wasapi_exclusive",
                    "maxInputChannels": excl_fmt["channels"],
                    "sharedChannels": shared_ch,
                    "defaultSampleRate": excl_fmt["rate"],
                    "bitDepth": excl_fmt["bits"],
                    "isFloat": excl_fmt["isFloat"],
                    "channelsCatalog": build_audition_channel_catalog(clean, excl_fmt["channels"]),
                }
            )
        ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(cvt[2])(coll)
        ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(evt[2])(enum_ptr)
    except Exception:
        return []
    finally:
        if coinit_done:
            ole32.CoUninitialize()
    return out


def _run_asio_probe_worker(drv_name, clsid_str):
    """Probes a single 64-bit COM IASIO driver inside an isolated child process."""
    if sys.platform != "win32" or not clsid_str:
        print(json.dumps({"ok": False, "error": "Unsupported platform or empty CLSID"}), flush=True)
        os._exit(0)
    try:
        ole32, user32 = _get_win32_apis()
        ole32.CoInitialize(None)
        hwnd = user32.CreateWindowExW(0, "STATIC", "BPAsioProbe", 0, 0, 0, 0, 0, None, None, None, None)
        clsid = _guid(clsid_str)
        ptr = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(ctypes.byref(clsid), None, 1, ctypes.byref(clsid), ctypes.byref(ptr))
        if hr != 0 or not ptr.value:
            print(json.dumps({"ok": False, "error": f"CoCreateInstance failed ({hex(hr & 0xFFFFFFFF)})"}), flush=True)
            os._exit(0)

        vtbl = ctypes.cast(ctypes.cast(ptr, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
        init_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.c_void_p)(vtbl[3])
        ch_fn = ctypes.WINFUNCTYPE(
            ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_int32), ctypes.POINTER(ctypes.c_int32)
        )(vtbl[9])
        sr_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_double))(vtbl[13])
        info_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(_ASIOChannelInfo))(vtbl[18])

        pin_names = []
        nin_val = 0
        sr_val = DEFAULT_RATE
        if init_fn(ptr, hwnd):
            nin, nout = ctypes.c_int32(), ctypes.c_int32()
            ch_fn(ptr, ctypes.byref(nin), ctypes.byref(nout))
            sr = ctypes.c_double()
            if sr_fn(ptr, ctypes.byref(sr)) == 0 and sr.value > 0:
                sr_val = int(round(sr.value))
            nin_val = max(0, int(nin.value))
            for ch in range(nin_val):
                ci = _ASIOChannelInfo(channel=ch, isInput=1)
                if info_fn(ptr, ctypes.byref(ci)) == 0:
                    pin_names.append(ci.name.decode("latin1", errors="ignore").rstrip("\x00"))
                else:
                    pin_names.append(f"Input {ch + 1}")
        print(
            json.dumps({"ok": nin_val > 0, "name": drv_name, "channels": nin_val, "sampleRate": sr_val, "pinNames": pin_names}),
            flush=True,
        )
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), flush=True)
    os._exit(0)


def _enumerate_asio_com_devices(has_active_external_usb=False, in_use=None):
    """Enumerates registered 64-bit ASIO drivers cleanly via isolated probe subprocesses. in_use: the device the
    bridge is capturing from now; its driver is not opened a second time (many ASIO drivers take one client, and
    a probe from another process could disturb or reset the running capture: audit P7.14), its entry is kept."""
    in_use_clsid = str((in_use or {}).get("clsid") or "").strip().lower()
    if sys.platform != "win32":
        return []
    drivers = enumerate_windows_asio_registry()
    if not drivers:
        return []
    out = []
    script_path = os.path.abspath(__file__)
    no_win = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    for drv in drivers:
        clsid_str = drv.get("clsid") or ""
        if not clsid_str:
            continue
        if in_use_clsid and clsid_str.strip().lower() == in_use_clsid:
            out.append(dict(in_use))
            continue
        try:
            res = subprocess.run(
                [sys.executable, "-u", script_path, "--asio-probe-single", drv["name"], clsid_str],
                capture_output=True,
                text=True,
                timeout=3.5,
                creationflags=no_win,
            )
            if res.returncode != 0 or not res.stdout.strip():
                continue
            info = json.loads(res.stdout.strip().splitlines()[-1])
            nin_val = int(info.get("channels") or 0)
            if not info.get("ok") or nin_val <= 0:
                continue
            pin_names = list(info.get("pinNames") or [])
            sr_val = int(info.get("sampleRate") or DEFAULT_RATE)
            dll_lower = str(drv.get("dllPath") or "").lower()
            is_system_dir = ("\\windows\\system32\\" in dll_lower) or ("\\windows\\syswow64\\" in dll_lower)
            is_generic_wrapper = "asio4all" in dll_lower
            all_hd_pins = bool(pin_names) and all("hd audio" in str(p).lower() for p in pin_names)
            if not is_system_dir and not is_generic_wrapper:
                dev_category = "external_interface"
                bus_type = "ASIO"
            elif is_generic_wrapper and has_active_external_usb and not all_hd_pins:
                dev_category = "external_interface"
                bus_type = "ASIO_WRAPPER"
            else:
                dev_category = "onboard_asio"
                bus_type = "ASIO_ONBOARD"
            clean = clean_hardware_name(drv["name"])
            out.append(
                {
                    "id": f"asio:{drv['name']}",
                    "clsid": clsid_str,
                    "dllPath": drv.get("dllPath") or "",
                    "index": drv["name"],
                    "name": f"{drv['name']} ({', '.join(pin_names[:2])})" if pin_names else drv["name"],
                    "cleanName": clean,
                    "busType": bus_type,
                    "deviceCategory": dev_category,
                    "isLoopback": False,
                    "topologyHint": "Dedicated ASIO Driver" if dev_category == "external_interface" else "Onboard System ASIO",
                    "hostApi": "ASIO",
                    "isAsio": True,
                    "isExclusive": True,
                    "backend": "asio_com",
                    "maxInputChannels": nin_val,
                    "defaultSampleRate": sr_val,
                    "pinNames": pin_names,
                    "channelsCatalog": build_audition_channel_catalog(clean, nin_val, pin_names),
                }
            )
        except Exception:
            continue
    return out


def _enumerate_winmm_devices():
    """Enumerates Windows WaveIn audio capture devices using ctypes.windll.winmm."""
    if sys.platform != "win32":
        return []

    class WAVEINCAPSW(ctypes.Structure):
        _fields_ = [
            ("wMid", wintypes.WORD),
            ("wPid", wintypes.WORD),
            ("vDriverVersion", wintypes.UINT),
            ("szPname", wintypes.WCHAR * 32),
            ("dwFormats", wintypes.DWORD),
            ("wChannels", wintypes.WORD),
            ("wReserved1", wintypes.WORD),
        ]

    class WAVEFORMATEX_Q(ctypes.Structure):
        _fields_ = [
            ("wFormatTag", wintypes.WORD),
            ("nChannels", wintypes.WORD),
            ("nSamplesPerSec", wintypes.DWORD),
            ("nAvgBytesPerSec", wintypes.DWORD),
            ("nBlockAlign", wintypes.WORD),
            ("wBitsPerSample", wintypes.WORD),
            ("cbSize", wintypes.WORD),
        ]

    winmm = ctypes.windll.winmm
    num_devs = int(winmm.waveInGetNumDevs())
    out = []
    for idx in range(num_devs):
        caps = WAVEINCAPSW()
        rc = winmm.waveInGetDevCapsW(idx, ctypes.byref(caps), ctypes.sizeof(caps))
        if rc == 0:
            ch = int(caps.wChannels)
            if ch <= 0 or ch > 32:
                # Probe actual hardware format support via WAVE_FORMAT_QUERY (0x0001) instead of guessing 2ch
                probed_ch = 0
                for cand_ch in (2, 1):
                    ba = cand_ch * 2
                    wfx_q = WAVEFORMATEX_Q(
                        wFormatTag=1,
                        nChannels=cand_ch,
                        nSamplesPerSec=DEFAULT_RATE,
                        nAvgBytesPerSec=DEFAULT_RATE * ba,
                        nBlockAlign=ba,
                        wBitsPerSample=16,
                        cbSize=0,
                    )
                    if winmm.waveInOpen(None, idx, ctypes.byref(wfx_q), 0, 0, 0x0001) == 0:
                        probed_ch = cand_ch
                        break
                ch = probed_ch or 1
            clean = clean_hardware_name(caps.szPname)
            out.append(
                {
                    "id": f"winmm:{idx}",
                    "index": idx,
                    "name": caps.szPname,
                    "cleanName": clean,
                    "hostApi": "Windows MME (Shared Fallback)",
                    "isAsio": False,
                    "isExclusive": False,
                    "backend": "winmm",
                    "maxInputChannels": ch,
                    "defaultSampleRate": DEFAULT_RATE,
                    "channelsCatalog": build_audition_channel_catalog(clean, ch),
                }
            )
    return out


def list_audio_devices(include_loopback=False, in_use=None):
    """in_use: the device being captured now (its ASIO driver is not probed again)."""
    devices = _list_hardware_audio_devices(include_loopback=include_loopback, in_use=in_use)
    if _TEST_SOURCE is not None:
        devices = [dict(_TEST_SOURCE)] + devices
    return devices


def _list_hardware_audio_devices(include_loopback=False, in_use=None):
    asio_regs = enumerate_windows_asio_registry()
    reg_names = [r["name"] for r in asio_regs]

    if sys.platform == "win32":
        wasapi_devs = _enumerate_wasapi_devices(include_loopback=include_loopback)
        has_ext_usb = any(d.get("deviceCategory") == "external_interface" for d in wasapi_devs)
        asio_com_devs = _enumerate_asio_com_devices(has_active_external_usb=has_ext_usb, in_use=in_use)
        # Skip duplicate MME devices when WASAPI Exclusive already exposes the endpoint
        combined = wasapi_devs + asio_com_devs
        if not wasapi_devs:
            combined = combined + _enumerate_winmm_devices()
        for d in combined:
            d["registeredAsioDrivers"] = reg_names
        return combined

    try:
        import sounddevice as sd

        host_apis = sd.query_hostapis()
        devices = sd.query_devices()
        sd_out = []
        for idx, dev in enumerate(devices):
            ch = int(dev.get("max_input_channels", 0))
            if ch < 1:
                continue
            api_idx = int(dev.get("hostapi", 0))
            api_name = host_apis[api_idx]["name"] if api_idx < len(host_apis) else "Unknown"
            name = dev.get("name", f"Device {idx}")
            clean = clean_hardware_name(name)
            is_asio = "asio" in api_name.lower()
            sd_out.append(
                {
                    "id": f"sd:{idx}",
                    "index": idx,
                    "name": name,
                    "cleanName": clean,
                    "hostApi": api_name,
                    "isAsio": is_asio,
                    "isExclusive": is_asio or ("exclusive" in api_name.lower()),
                    "deviceCategory": "external_interface" if is_asio else "onboard",
                    "backend": "sounddevice",
                    "maxInputChannels": ch,
                    "defaultSampleRate": int(dev.get("default_samplerate", DEFAULT_RATE)),
                    "channelsCatalog": build_audition_channel_catalog(clean, ch),
                    "registeredAsioDrivers": reg_names,
                }
            )
        return sd_out
    except ImportError:
        return []


def same_physical_device(devices, cur):
    """The entry in `devices` for the interface `cur` describes. Matched by its stable endpoint id: list
    positions (wasapi_excl:{idx}) change when another device is plugged in, e.g. Bluetooth earphones.
    Backends without an endpoint id are matched by id and name."""
    if cur is None:
        return None
    endpoint = cur.get("endpointId")
    if endpoint:
        return next(
            (d for d in devices if d.get("endpointId") == endpoint and d.get("backend") == cur.get("backend")),
            None,
        )
    return next(
        (d for d in devices if str(d.get("id", "")) == str(cur.get("id", "")) and d.get("name") == cur.get("name")),
        None,
    )


def resolve_device_index(devices, requested_name, allow_onboard_fallback=False):
    if requested_name:
        needle = str(requested_name).strip().lower()
        if needle in ("none", "standby", "off"):
            return None
        for dev in devices:
            if str(dev.get("id", "")).lower() == needle:
                return dev
        excl_matches = [d for d in devices if needle in d["name"].lower() and d.get("isExclusive")]
        if excl_matches:
            return excl_matches[0]
        any_matches = [d for d in devices if needle in d["name"].lower()]
        if any_matches:
            return any_matches[0]

    ext_devs = [d for d in devices if d.get("deviceCategory") == "external_interface"]
    if ext_devs:
        ext_asio = [d for d in ext_devs if d.get("isAsio") and d.get("maxInputChannels", 0) >= 2]
        if ext_asio:
            return ext_asio[0]
        ext_wasapi = [d for d in ext_devs if d.get("backend") == "wasapi_exclusive" and d.get("maxInputChannels", 0) >= 2]
        if ext_wasapi:
            return ext_wasapi[0]
        return ext_devs[0]

    if not allow_onboard_fallback:
        return None

    stereo_any = [d for d in devices if d.get("maxInputChannels", 0) >= 2]
    return stereo_any[0] if stereo_any else (devices[0] if devices else None)


# ==============================================================================
# WEBSOCKET PROTOCOL HELPERS
# ==============================================================================

def _ws_build_frame(opcode, data_bytes):
    length = len(data_bytes)
    header = bytearray([0x80 | (opcode & 0x0F)])
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", length))
    return bytes(header) + data_bytes


def _ws_unmask(payload, mask_key):
    """RFC 6455 client-to-server unmasking at C speed (a per-byte Python loop is far too slow for files)."""
    n = len(payload)
    try:
        import numpy as np

        data = np.frombuffer(payload, dtype=np.uint8)
        key = np.frombuffer((bytes(mask_key) * (n // 4 + 1))[:n], dtype=np.uint8)
        return np.bitwise_xor(data, key).tobytes()
    except Exception:
        key = (bytes(mask_key) * (n // 4 + 1))[:n]
        return (int.from_bytes(payload, "little") ^ int.from_bytes(key, "little")).to_bytes(n, "little")


# A studio connection that cannot take the audio as fast as it comes (a busy browser, a stalled tab) is
# dropped once its oldest waiting message is this old; it reconnects. It used to hold up every other client:
# the audio was sent to each in turn, waiting for each (audit P3.5).
SEND_LAG_LIMIT_S = 2.0
OUTBOX_MAX_BYTES = 16 * 1024 * 1024


class ClientOutbox:
    """What waits to be sent to one client, sent in order by a task of its own.

    send(payload, is_text) is a coroutine that sends one message; on_drop(reason) is called once when the
    client falls SEND_LAG_LIMIT_S behind (or its send fails), and nothing more is sent to it."""

    def __init__(self, send, on_drop, clock=time.monotonic, lag_limit_s=SEND_LAG_LIMIT_S, max_bytes=OUTBOX_MAX_BYTES):
        self._send = send
        self._on_drop = on_drop
        self._clock = clock
        self._lag_limit_s = lag_limit_s
        self._max_bytes = max_bytes
        self._items = collections.deque()
        self._bytes = 0
        self._wakeup = asyncio.Event()
        self.closed = False
        self.dropped = None
        self._task = asyncio.ensure_future(self._run())

    def put(self, payload, is_text=False):
        """Queues a message; False when the client is (now) dropped."""
        if self.closed:
            return False
        now = self._clock()
        if self._items and now - self._items[0][2] > self._lag_limit_s:
            self._drop(f"{self._lag_limit_s:g} s behind")
            return False
        if self._bytes + len(payload) > self._max_bytes:
            self._drop("too much waiting")
            return False
        self._items.append((payload, is_text, now))
        self._bytes += len(payload)
        self._wakeup.set()
        return True

    def waiting(self):
        return len(self._items)

    async def _run(self):
        try:
            while not self.closed:
                if not self._items:
                    self._wakeup.clear()
                    await self._wakeup.wait()
                    continue
                payload, is_text, _ = self._items.popleft()
                self._bytes -= len(payload)
                await self._send(payload, is_text)
        except asyncio.CancelledError:
            pass
        except Exception:
            self._drop("send failed")

    def _drop(self, reason):
        if self.closed:
            return
        self.closed = True
        self.dropped = reason
        self._items.clear()
        self._bytes = 0
        self._wakeup.set()
        try:
            self._on_drop(reason)
        except Exception:
            pass

    def close(self):
        self.closed = True
        self._items.clear()
        self._wakeup.set()
        if self._task is not None and not self._task.done():
            self._task.cancel()


class StdlibWsClient:
    """Minimal asyncio WebSocket peer supporting RFC-6455 text/binary frames."""

    def __init__(self, reader, writer):
        self.reader = reader
        self.writer = writer
        self.closed = False

    async def send_text(self, text):
        if self.closed:
            return
        self.writer.write(_ws_build_frame(0x1, text.encode("utf-8")))
        await self.writer.drain()

    async def send_binary(self, payload):
        if self.closed:
            return
        self.writer.write(_ws_build_frame(0x2, payload))
        await self.writer.drain()

    async def read_message(self):
        """Next complete message: str (text), bytes (binary), "" (control frame handled), None (closed)."""
        chunks = []
        msg_opcode = None
        while True:
            hdr = await self.reader.readexactly(2)
            fin = bool(hdr[0] & 0x80)
            opcode = hdr[0] & 0x0F
            masked = bool(hdr[1] & 0x80)
            length = hdr[1] & 0x7F
            if length == 126:
                length = struct.unpack("!H", await self.reader.readexactly(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
            if length > MAX_WS_FRAME_BYTES:
                self.closed = True
                return None
            mask_key = await self.reader.readexactly(4) if masked else b""
            payload = await self.reader.readexactly(length) if length > 0 else b""
            if masked and length > 0:
                payload = _ws_unmask(payload, mask_key)
            if opcode == 0x8:
                self.closed = True
                return None
            if opcode == 0x9:
                self.writer.write(_ws_build_frame(0xA, bytes(payload)))
                await self.writer.drain()
                if msg_opcode is None:
                    return ""
                continue
            if opcode == 0xA:
                if msg_opcode is None:
                    return ""
                continue
            if opcode in (0x1, 0x2):
                msg_opcode = opcode
                chunks = [payload]
            elif opcode == 0x0 and msg_opcode is not None:
                chunks.append(payload)
                if sum(len(c) for c in chunks) > MAX_WS_FRAME_BYTES:
                    self.closed = True
                    return None
            else:
                return ""
            if fin:
                break
        data = b"".join(chunks)
        return data.decode("utf-8", errors="replace") if msg_opcode == 0x1 else data

    def close(self):
        self.closed = True
        try:
            self.writer.close()
        except Exception:
            pass


# ==============================================================================
# CAPTURE BACKENDS (WASAPI EXCLUSIVE, COM ASIO, SOUNDDEVICE, WINMM FALLBACK)
# ==============================================================================

def _decode_interleaved_pcm(raw_bytes, n_frames, channels, bits, is_float=False):
    ch_arrays = [[] for _ in range(channels)]
    total_samples = n_frames * channels
    if total_samples <= 0:
        return ch_arrays

    if is_float and bits == 32:
        floats = struct.unpack(f"<{total_samples}f", raw_bytes)
        for i in range(n_frames):
            base = i * channels
            for c in range(channels):
                ch_arrays[c].append(float(floats[base + c]))
    elif bits == 16:
        shorts = struct.unpack(f"<{total_samples}h", raw_bytes)
        inv = 1.0 / 32768.0
        for i in range(n_frames):
            base = i * channels
            for c in range(channels):
                ch_arrays[c].append(shorts[base + c] * inv)
    elif bits == 24:
        inv = 1.0 / 8388608.0
        mv = memoryview(raw_bytes)
        for i in range(n_frames):
            base = i * channels * 3
            for c in range(channels):
                off = base + c * 3
                b0, b1, b2 = mv[off], mv[off + 1], mv[off + 2]
                val = b0 | (b1 << 8) | ((b2 if b2 < 128 else b2 - 256) << 16)
                ch_arrays[c].append(val * inv)
    elif bits == 32:
        ints = struct.unpack(f"<{total_samples}i", raw_bytes)
        inv = 1.0 / 2147483648.0
        for i in range(n_frames):
            base = i * channels
            for c in range(channels):
                ch_arrays[c].append(ints[base + c] * inv)
    return ch_arrays


def _push_audio_frame_block(
    ch_arrays, nf, routing_state, pcm_queue, stats, level_tracker=None, raw_mc_queue=None, raw_mc_state=None
):
    """Updates pin telemetry, pushes optional BPMC multichannel frames, and emits routed BPAS packets."""
    if level_tracker is not None:
        level_tracker.update(ch_arrays, nf)
    if raw_mc_queue is not None and raw_mc_state and raw_mc_state.get("enabled"):
        try:
            raw_mc_queue.put_nowait(pack_bpmc_packet(ch_arrays, nf))
        except queue.Full:
            pass
    stats["framesCaptured"] = stats.get("framesCaptured", 0) + nf
    b1, b2 = route_channels_frame(ch_arrays, nf, routing_state)
    sink = _STEM_SINK
    if sink is not None:
        sink(b1, b2, nf)
    pkt = pack_bpas_packet(b1, b2)
    try:
        pcm_queue.put_nowait(pkt)
    except queue.Full:
        stats["droppedFrames"] += nf
        stats["droppedBlocks"] = stats.get("droppedBlocks", 0) + 1


def _start_wasapi_exclusive_capture(
    device_info, blocksize, pcm_queue, stats, routing_state, stop_event, level_tracker=None, raw_mc_queue=None, raw_mc_state=None
):
    endpoint_id = device_info.get("endpointId")
    channels = int(device_info.get("maxInputChannels", 2))
    rate = int(device_info.get("defaultSampleRate", DEFAULT_RATE))
    bits = int(device_info.get("bitDepth", 16))
    is_float = bool(device_info.get("isFloat", False))
    frame_bytes = channels * (bits // 8)
    ready_evt = threading.Event()
    err_holder = [None]

    def _worker():
        ole32, _ = _get_win32_apis()
        ole32.CoInitializeEx(None, 0)  # COINIT_MULTITHREADED
        ac = ctypes.c_void_p()
        cap = ctypes.c_void_p()
        enum_ptr = ctypes.c_void_p()
        dev_ptr = ctypes.c_void_p()
        started = False

        try:
            hr_enum = ole32.CoCreateInstance(
                ctypes.byref(CLSID_MMDeviceEnumerator), None, 1, ctypes.byref(IID_IMMDeviceEnumerator), ctypes.byref(enum_ptr)
            )
            if hr_enum != 0 or not enum_ptr.value:
                raise RuntimeError(f"IMMDeviceEnumerator creation failed ({hex(hr_enum & 0xFFFFFFFF)})")
            evt = ctypes.cast(ctypes.cast(enum_ptr, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))

            # Try GetDevice by Endpoint ID first, else fall back to Collection[index]
            hr_get = ctypes.WINFUNCTYPE(
                ctypes.c_int32, ctypes.c_void_p, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_void_p)
            )(evt[5])(enum_ptr, str(endpoint_id), ctypes.byref(dev_ptr))
            if hr_get != 0 or not dev_ptr.value:
                coll = ctypes.c_void_p()
                hr_coll = ctypes.WINFUNCTYPE(
                    ctypes.c_int32, ctypes.c_void_p, ctypes.c_int32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p)
                )(evt[3])(enum_ptr, 1, 1, ctypes.byref(coll))
                if hr_coll == 0 and coll.value:
                    cvt = ctypes.cast(ctypes.cast(coll, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
                    ctypes.WINFUNCTYPE(
                        ctypes.c_int32, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p)
                    )(cvt[4])(coll, int(device_info.get("index", 0)), ctypes.byref(dev_ptr))
                    ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(cvt[2])(coll)

            if not dev_ptr.value:
                raise RuntimeError(f"WASAPI audio endpoint not found: {device_info.get('name')}")

            dvt = ctypes.cast(ctypes.cast(dev_ptr, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
            activate_fn = ctypes.WINFUNCTYPE(
                ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(_COM_GUID), ctypes.c_uint32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)
            )(dvt[3])
            hr_act = activate_fn(dev_ptr, ctypes.byref(IID_IAudioClient), 1, None, ctypes.byref(ac))
            if hr_act != 0 or not ac.value:
                raise RuntimeError(f"IAudioClient Activate failed ({hex(hr_act & 0xFFFFFFFF)})")
            acvt = ctypes.cast(ctypes.cast(ac, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))

            wf = _make_waveformat(channels, rate, bits, is_float=is_float)
            def_per = ctypes.c_int64()
            min_per = ctypes.c_int64()
            ctypes.WINFUNCTYPE(
                ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_int64), ctypes.POINTER(ctypes.c_int64)
            )(acvt[9])(ac, ctypes.byref(def_per), ctypes.byref(min_per))
            buf_hns = max(int(def_per.value) * 2, 200000)

            init_fn = ctypes.WINFUNCTYPE(
                ctypes.c_int32, ctypes.c_void_p, ctypes.c_int32, ctypes.c_uint32, ctypes.c_int64, ctypes.c_int64, ctypes.c_void_p, ctypes.c_void_p
            )(acvt[3])
            hr = init_fn(ac, AUDCLNT_SHAREMODE_EXCLUSIVE, 0, buf_hns, 0, ctypes.byref(wf), None)

            if (hr & 0xFFFFFFFF) == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED:
                aligned_frames = ctypes.c_uint32()
                ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32))(acvt[4])(
                    ac, ctypes.byref(aligned_frames)
                )
                ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(acvt[2])(ac)
                ac = ctypes.c_void_p()
                hr_act2 = activate_fn(dev_ptr, ctypes.byref(IID_IAudioClient), 1, None, ctypes.byref(ac))
                if hr_act2 != 0 or not ac.value:
                    raise RuntimeError(f"IAudioClient Re-Activate failed ({hex(hr_act2 & 0xFFFFFFFF)})")
                acvt = ctypes.cast(ctypes.cast(ac, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
                buf_hns = int((10000000.0 * aligned_frames.value / rate) + 0.5)
                hr = ctypes.WINFUNCTYPE(
                    ctypes.c_int32, ctypes.c_void_p, ctypes.c_int32, ctypes.c_uint32, ctypes.c_int64, ctypes.c_int64, ctypes.c_void_p, ctypes.c_void_p
                )(acvt[3])(ac, AUDCLNT_SHAREMODE_EXCLUSIVE, 0, buf_hns, 0, ctypes.byref(wf), None)

            if hr != 0:
                code_u = hr & 0xFFFFFFFF
                if code_u == AUDCLNT_E_DEVICE_IN_USE:
                    raise RuntimeError(
                        "USB interface is locked in Exclusive Mode by another app (e.g. Adobe Audition). Close Audition and click Refresh."
                    )
                raise RuntimeError(f"WASAPI Exclusive Initialize failed ({hex(code_u)})")

            hr_svc = ctypes.WINFUNCTYPE(
                ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(_COM_GUID), ctypes.POINTER(ctypes.c_void_p)
            )(acvt[14])(ac, ctypes.byref(IID_IAudioCaptureClient), ctypes.byref(cap))
            if hr_svc != 0 or not cap.value:
                raise RuntimeError(f"IAudioCaptureClient GetService failed ({hex(hr_svc & 0xFFFFFFFF)})")
            capvt = ctypes.cast(ctypes.cast(cap, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
            get_next_pkt_sz = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32))(capvt[5])
            get_buf = ctypes.WINFUNCTYPE(
                ctypes.c_int32,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.POINTER(ctypes.c_ubyte)),
                ctypes.POINTER(ctypes.c_uint32),
                ctypes.POINTER(ctypes.c_uint32),
                ctypes.c_void_p,
                ctypes.c_void_p,
            )(capvt[3])
            rel_buf = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.c_uint32)(capvt[4])

            hr_st = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p)(acvt[10])(ac)  # Start()
            if hr_st != 0:
                raise RuntimeError(f"WASAPI Start() failed ({hex(hr_st & 0xFFFFFFFF)})")
            started = True
            ready_evt.set()

            accum = [[] for _ in range(channels)]
            pkt_sz = ctypes.c_uint32()
            p_data = ctypes.POINTER(ctypes.c_ubyte)()
            n_frames = ctypes.c_uint32()
            flags = ctypes.c_uint32()

            while not stop_event.is_set():
                hr_np = get_next_pkt_sz(cap, ctypes.byref(pkt_sz))
                if hr_np != 0:
                    if (hr_np & 0xFFFFFFFF) == AUDCLNT_E_DEVICE_INVALIDATED:
                        stats["disconnected"] = True
                        raise RuntimeError("Audio interface disconnected")
                    time.sleep(0.004)
                    continue
                if pkt_sz.value == 0:
                    time.sleep(0.004)
                    continue
                while pkt_sz.value > 0 and not stop_event.is_set():
                    hr_gb = get_buf(cap, ctypes.byref(p_data), ctypes.byref(n_frames), ctypes.byref(flags), None, None)
                    if hr_gb != 0:
                        if (hr_gb & 0xFFFFFFFF) == AUDCLNT_E_DEVICE_INVALIDATED:
                            stats["disconnected"] = True
                            raise RuntimeError("Audio interface disconnected")
                        break
                    nf = int(n_frames.value)
                    if nf > 0:
                        if flags.value & 0x00000001:  # AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY
                            stats["xruns"] += 1
                        if (flags.value & 0x00000002) or not p_data:  # AUDCLNT_BUFFERFLAGS_SILENT or null data ptr
                            for c in range(channels):
                                accum[c].extend([0.0] * nf)
                        else:
                            raw = ctypes.string_at(p_data, nf * frame_bytes)
                            decoded = _decode_interleaved_pcm(raw, nf, channels, bits, is_float=is_float)
                            for c in range(channels):
                                accum[c].extend(decoded[c])
                    rel_buf(cap, nf)

                    while len(accum[0]) >= blocksize:
                        chunk_ch = [accum[c][:blocksize] for c in range(channels)]
                        for c in range(channels):
                            del accum[c][:blocksize]
                        _push_audio_frame_block(
                            chunk_ch,
                            blocksize,
                            routing_state,
                            pcm_queue,
                            stats,
                            level_tracker=level_tracker,
                            raw_mc_queue=raw_mc_queue,
                            raw_mc_state=raw_mc_state,
                        )

                    hr_np2 = get_next_pkt_sz(cap, ctypes.byref(pkt_sz))
                    if hr_np2 != 0:
                        if (hr_np2 & 0xFFFFFFFF) == AUDCLNT_E_DEVICE_INVALIDATED:
                            stats["disconnected"] = True
                            raise RuntimeError("Audio interface disconnected")
                        break
        except Exception as exc:
            err_holder[0] = str(exc)
            stats["warning"] = str(exc)
            ready_evt.set()
        finally:
            try:
                if started and ac.value:
                    acvt = ctypes.cast(ctypes.cast(ac, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
                    ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p)(acvt[11])(ac)
                if cap.value:
                    capvt = ctypes.cast(ctypes.cast(cap, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
                    ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(capvt[2])(cap)
                if ac.value:
                    acvt = ctypes.cast(ctypes.cast(ac, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
                    ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(acvt[2])(ac)
                if dev_ptr.value:
                    dvt = ctypes.cast(ctypes.cast(dev_ptr, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
                    ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(dvt[2])(dev_ptr)
                if enum_ptr.value:
                    evt = ctypes.cast(ctypes.cast(enum_ptr, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
                    ctypes.WINFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p)(evt[2])(enum_ptr)
            except Exception:
                pass
            ole32.CoUninitialize()

    t = threading.Thread(target=_worker, daemon=True)
    t.start()
    ready_evt.wait(timeout=3.0)
    return t, err_holder[0]


def _decode_asio_channel(buf_ptr, frames, sample_type):
    if not buf_ptr or frames <= 0:
        return [0.0] * max(0, frames)
    if sample_type == 16:  # ASIOSTInt16LSB
        raw = ctypes.string_at(buf_ptr, frames * 2)
        return [v / 32768.0 for v in struct.unpack(f"<{frames}h", raw)]
    if sample_type == 17:  # ASIOSTInt24LSB
        raw = ctypes.string_at(buf_ptr, frames * 3)
        mv = memoryview(raw)
        inv = 1.0 / 8388608.0
        out = []
        for i in range(frames):
            off = i * 3
            b0, b1, b2 = mv[off], mv[off + 1], mv[off + 2]
            out.append((b0 | (b1 << 8) | ((b2 if b2 < 128 else b2 - 256) << 16)) * inv)
        return out
    if sample_type == 18:  # ASIOSTInt32LSB
        raw = ctypes.string_at(buf_ptr, frames * 4)
        return [v / 2147483648.0 for v in struct.unpack(f"<{frames}i", raw)]
    if sample_type == 19:  # ASIOSTFloat32LSB
        raw = ctypes.string_at(buf_ptr, frames * 4)
        return list(struct.unpack(f"<{frames}f", raw))
    return [0.0] * frames


def _read_exact(stream, n):
    """Reads exactly n bytes from a binary stream, returning None on EOF."""
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def _run_asio_capture_worker(drv_name, clsid_str, requested_rate, max_channels):
    """Runs COM IASIO capture in an isolated child process, piping raw Float32 BPCH frames on binary stdout."""
    if sys.platform != "win32":
        os._exit(1)
    import msvcrt

    msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    out_bin = sys.stdout.buffer

    def send_status(payload):
        raw = json.dumps(payload).encode("utf-8")
        out_bin.write(b"BPST" + struct.pack("<I", len(raw)) + raw)
        out_bin.flush()

    local_stop_evt = threading.Event()
    local_panel_evt = threading.Event()

    def _stdin_watcher():
        try:
            while not local_stop_evt.is_set():
                line = sys.stdin.readline()
                if not line:
                    local_stop_evt.set()
                    break
                cmd = line.strip().lower()
                if cmd == "stop":
                    local_stop_evt.set()
                    break
                if cmd == "panel":
                    local_panel_evt.set()
        except Exception:
            local_stop_evt.set()

    threading.Thread(target=_stdin_watcher, daemon=True).start()

    ole32, user32 = _get_win32_apis()
    ole32.CoInitialize(None)
    hwnd = user32.CreateWindowExW(0, "STATIC", "BPAsioWorker", 0, 0, 0, 0, 0, None, None, None, None)
    ptr = ctypes.c_void_p()
    started = False
    buffers_created = False
    pcm_out_q = queue.Queue(maxsize=64)
    # Blocks dropped because the parent did not keep up: [frames, blocks], reported to the bridge (audit P7.14).
    dropped = [0, 0]
    reported_drops = [0]
    last_drop_report = [0.0]
    # The driver asked for a reset or changed its rate (its panel, a new buffer size): this capture ends and the
    # bridge opens the interface again. Not from inside the driver's callback: the main loop does it.
    driver_reset = threading.Event()

    try:
        clsid = _guid(clsid_str)
        hr = ole32.CoCreateInstance(ctypes.byref(clsid), None, 1, ctypes.byref(clsid), ctypes.byref(ptr))
        if hr != 0 or not ptr.value:
            raise RuntimeError(f"COM ASIO CoCreateInstance failed ({hex(hr & 0xFFFFFFFF)})")

        vtbl = ctypes.cast(ctypes.cast(ptr, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
        init_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.c_void_p)(vtbl[3])
        get_err_fn = ctypes.WINFUNCTYPE(None, ctypes.c_void_p, ctypes.c_char_p)(vtbl[6])
        start_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p)(vtbl[7])
        stop_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p)(vtbl[8])
        ch_fn = ctypes.WINFUNCTYPE(
            ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(ctypes.c_int32), ctypes.POINTER(ctypes.c_int32)
        )(vtbl[9])
        bufsz_fn = ctypes.WINFUNCTYPE(
            ctypes.c_int32,
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_int32),
            ctypes.POINTER(ctypes.c_int32),
            ctypes.POINTER(ctypes.c_int32),
            ctypes.POINTER(ctypes.c_int32),
        )(vtbl[11])
        can_sr_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.c_double)(vtbl[12])
        set_sr_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.c_double)(vtbl[14])
        info_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(_ASIOChannelInfo))(vtbl[18])
        create_bufs_fn = ctypes.WINFUNCTYPE(
            ctypes.c_int32, ctypes.c_void_p, ctypes.POINTER(_ASIOBufferInfo), ctypes.c_int32, ctypes.c_int32, ctypes.POINTER(_ASIOCallbacks)
        )(vtbl[19])
        dispose_bufs_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p)(vtbl[20])
        panel_fn = ctypes.WINFUNCTYPE(ctypes.c_int32, ctypes.c_void_p)(vtbl[21])

        if not init_fn(ptr, hwnd):
            ebuf = ctypes.create_string_buffer(128)
            try:
                get_err_fn(ptr, ebuf)
            except Exception:
                pass
            detail = ebuf.value.decode("latin1", errors="ignore").strip()
            suffix = f" ({detail})" if detail else ""
            raise RuntimeError(f"ASIO driver init failed for {drv_name}{suffix}")

        if can_sr_fn(ptr, float(requested_rate)) == 0:
            set_sr_fn(ptr, float(requested_rate))

        nin, nout = ctypes.c_int32(), ctypes.c_int32()
        ch_fn(ptr, ctypes.byref(nin), ctypes.byref(nout))
        num_in = min(max(1, int(max_channels or 2)), max(1, int(nin.value)))

        mn, mx, pref, gran = ctypes.c_int32(), ctypes.c_int32(), ctypes.c_int32(), ctypes.c_int32()
        bufsz_fn(ptr, ctypes.byref(mn), ctypes.byref(mx), ctypes.byref(pref), ctypes.byref(gran))
        buf_size = int(pref.value) if pref.value > 0 else 512

        sample_types = []
        buf_infos = (_ASIOBufferInfo * num_in)()
        for ch in range(num_in):
            ci = _ASIOChannelInfo(channel=ch, isInput=1)
            info_fn(ptr, ctypes.byref(ci))
            sample_types.append(int(ci.type))
            buf_infos[ch].isInput = 1
            buf_infos[ch].channelNum = ch

        def _on_switch(double_buf_idx, _direct):
            if local_stop_evt.is_set() or not buffers_created:
                return
            idx = 1 if double_buf_idx else 0
            ch_arrays = [
                _decode_asio_channel(buf_infos[c].buffers[idx], buf_size, sample_types[c])
                for c in range(num_in)
            ]
            payload = b"".join(struct.pack(f"<{buf_size}f", *ch_arr) for ch_arr in ch_arrays)
            frame = b"BPCH" + struct.pack("<II", num_in, buf_size) + payload
            try:
                pcm_out_q.put_nowait(frame)
            except queue.Full:
                dropped[0] += buf_size
                dropped[1] += 1

        def _on_sr(_srate):
            driver_reset.set()

        def _on_msg(selector, value, _msg, _opt):
            # 1 kAsioSelectorSupported, 2 kAsioEngineVersion, 3 kAsioResetRequest, 4 kAsioBufferSizeChange,
            # 7 kAsioSupportsTimeInfo
            if selector == 1:
                return 1 if value in (1, 2, 3, 4, 7) else 0
            if selector == 2:
                return 2
            if selector in (3, 4):
                driver_reset.set()
                return 1
            return 0

        def _on_switch_time(_params, double_buf_idx, direct):
            _on_switch(double_buf_idx, direct)
            return None

        cb_switch = ctypes.CFUNCTYPE(None, ctypes.c_int32, ctypes.c_int32)(_on_switch)
        cb_sr = ctypes.CFUNCTYPE(None, ctypes.c_double)(_on_sr)
        cb_msg = ctypes.CFUNCTYPE(ctypes.c_int32, ctypes.c_int32, ctypes.c_int32, ctypes.c_void_p, ctypes.c_void_p)(_on_msg)
        cb_time = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int32, ctypes.c_int32)(_on_switch_time)
        callbacks = _ASIOCallbacks(
            bufferSwitch=ctypes.cast(cb_switch, ctypes.c_void_p).value,
            sampleRateDidChange=ctypes.cast(cb_sr, ctypes.c_void_p).value,
            asioMessage=ctypes.cast(cb_msg, ctypes.c_void_p).value,
            bufferSwitchTimeInfo=ctypes.cast(cb_time, ctypes.c_void_p).value,
        )

        if create_bufs_fn(ptr, buf_infos, num_in, buf_size, ctypes.byref(callbacks)) != 0:
            raise RuntimeError("ASIO createBuffers failed")
        buffers_created = True
        if start_fn(ptr) != 0:
            raise RuntimeError("ASIO start() failed")
        started = True
        send_status({"ok": True, "channels": num_in, "bufSize": buf_size})

        msg = wintypes.MSG()
        while not local_stop_evt.is_set():
            if driver_reset.is_set():
                send_status({
                    "ok": False,
                    "reset": True,
                    "error": f"The ASIO driver of {drv_name} was reset (its settings changed); the bridge opens it again.",
                })
                break
            if dropped[1] != reported_drops[0] and time.monotonic() - last_drop_report[0] >= 1.0:
                reported_drops[0] = dropped[1]
                last_drop_report[0] = time.monotonic()
                send_status({"ok": True, "droppedFrames": dropped[0], "droppedBlocks": dropped[1]})
            if local_panel_evt.is_set():
                local_panel_evt.clear()
                try:
                    panel_fn(ptr)
                except Exception:
                    pass
            while user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 1):
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
            flushed = False
            while not local_stop_evt.is_set():
                try:
                    pkt = pcm_out_q.get_nowait()
                    out_bin.write(pkt)
                    flushed = True
                except queue.Empty:
                    break
            if flushed:
                out_bin.flush()
            else:
                time.sleep(0.003)

        if started:
            stop_fn(ptr)
            time.sleep(0.02)
        if buffers_created:
            dispose_bufs_fn(ptr)
        out_bin.flush()
    except Exception as exc:
        try:
            send_status({"ok": False, "error": str(exc)})
        except Exception:
            pass
    # Exit directly without calling vendor DLL IUnknown::Release/CoUninitialize, avoiding rthdasio64.dll 0xc0000374 heap faults
    os._exit(0)


# While the capture is marked disconnected and the device endpoints do not change, the devices are listed again with
# a growing pause (1.5 s, 3 s, 6 s ... up to 30 s) instead of every 1.5 s for as long as it lasts: each listing
# starts a probe process per ASIO driver (audit P7.15).
HOTPLUG_DISCONNECTED_MAX_S = 30.0


def hotplug_should_refresh(ids_changed, disconnected, now, backoff):
    """True when the hot-plug loop lists the devices again now. backoff ({"next", "wait"}) carries the retry
    schedule while disconnected; a change of the endpoints, or a capture that is fine again, resets it."""
    if ids_changed or not disconnected:
        backoff["next"] = 0.0
        backoff["wait"] = 1.5
        return bool(ids_changed)
    if now >= backoff.get("next", 0.0):
        wait = backoff.get("wait", 1.5)
        backoff["next"] = now + wait
        backoff["wait"] = min(HOTPLUG_DISCONNECTED_MAX_S, wait * 2)
        return True
    return False


def _drain_tail(stream, limit=8192):
    """Reads a child's pipe until it closes, keeping its last `limit` bytes (for an error message): an unread pipe
    fills and blocks the child's next write, which froze the capture (audit P7.14). Returns (thread, bytearray)."""
    tail = bytearray()

    def _run():
        try:
            while True:
                chunk = stream.read1(4096) if hasattr(stream, "read1") else stream.read(4096)
                if not chunk:
                    break
                tail.extend(chunk)
                if len(tail) > limit:
                    del tail[: len(tail) - limit]
        except Exception:
            pass

    t = threading.Thread(target=_run, daemon=True)
    t.start()
    return t, tail


def _apply_capture_child_status(meta, stats, seen):
    """One status message of the ASIO capture child: "ready", "error", "reset" (the driver was reset: the capture
    ends as disconnected, so the bridge opens it again) or "drops" (the child's running totals of dropped blocks,
    added to the bridge's counts once). seen: {"frames", "blocks"} reported before."""
    if not meta.get("ok"):
        msg = str(meta.get("error") or "The ASIO driver failed.")
        stats["warning"] = msg
        if meta.get("reset"):
            stats["disconnected"] = True
            return "reset"
        return "error"
    if "droppedBlocks" in meta:
        frames = int(meta.get("droppedFrames") or 0)
        blocks = int(meta.get("droppedBlocks") or 0)
        stats["droppedFrames"] = stats.get("droppedFrames", 0) + max(0, frames - seen.get("frames", 0))
        stats["droppedBlocks"] = stats.get("droppedBlocks", 0) + max(0, blocks - seen.get("blocks", 0))
        seen["frames"] = max(frames, seen.get("frames", 0))
        seen["blocks"] = max(blocks, seen.get("blocks", 0))
        return "drops"
    return "ready"


def _start_asio_com_capture(
    device_info, requested_rate, pcm_queue, stats, routing_state, stop_event, panel_event, level_tracker=None, raw_mc_queue=None, raw_mc_state=None
):
    """Starts isolated child-process 64-bit COM IASIO audio capture."""
    clsid_str = device_info.get("clsid")
    channels = int(device_info.get("maxInputChannels", 2))
    ready_evt = threading.Event()
    err_holder = [None]
    script_path = os.path.abspath(__file__)
    no_win = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    def _worker():
        proc = None
        try:
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-u",
                    script_path,
                    "--asio-capture-worker",
                    str(device_info.get("name", "ASIO")),
                    str(clsid_str or ""),
                    str(int(requested_rate or DEFAULT_RATE)),
                    str(max(1, channels)),
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=no_win,
            )
            err_thread, err_tail = _drain_tail(proc.stderr)
            child_drops = {"frames": 0, "blocks": 0}

            def _ctrl_pump():
                while not stop_event.is_set() and proc.poll() is None:
                    if panel_event.is_set():
                        panel_event.clear()
                        try:
                            if proc.stdin:
                                proc.stdin.write(b"panel\n")
                                proc.stdin.flush()
                        except Exception:
                            pass
                    time.sleep(0.02)
                if proc.poll() is None:
                    try:
                        if proc.stdin:
                            proc.stdin.write(b"stop\n")
                            proc.stdin.flush()
                            proc.stdin.close()
                    except Exception:
                        pass
                    try:
                        proc.wait(timeout=0.6)
                    except subprocess.TimeoutExpired:
                        try:
                            proc.kill()
                        except Exception:
                            pass

            threading.Thread(target=_ctrl_pump, daemon=True).start()

            while not stop_event.is_set():
                magic = _read_exact(proc.stdout, 4)
                if magic is None:
                    if not ready_evt.is_set():
                        err_txt = ""
                        try:
                            err_thread.join(timeout=1.0)
                            err_txt = bytes(err_tail).decode("utf-8", errors="ignore").strip()
                        except Exception:
                            pass
                        msg = err_txt or f"ASIO worker exited before ready ({device_info.get('name')})"
                        err_holder[0] = msg
                        stats["warning"] = msg
                        ready_evt.set()
                    elif not stop_event.is_set():
                        stats["disconnected"] = True
                        stats["warning"] = f"ASIO driver disconnected ({device_info.get('name')})"
                    break
                if magic == b"BPST":
                    ln_raw = _read_exact(proc.stdout, 4)
                    if ln_raw is None:
                        break
                    ln = struct.unpack("<I", ln_raw)[0]
                    meta_raw = _read_exact(proc.stdout, ln)
                    if meta_raw is None:
                        break
                    meta = json.loads(meta_raw.decode("utf-8", errors="replace"))
                    if not meta.get("ok") and not meta.get("error"):
                        meta["error"] = f"ASIO driver failed for {device_info.get('name')}"
                    kind = _apply_capture_child_status(meta, stats, child_drops)
                    if kind in ("error", "reset"):
                        if not ready_evt.is_set():
                            err_holder[0] = stats["warning"]
                        ready_evt.set()
                        break
                    ready_evt.set()
                elif magic == b"BPCH":
                    hdr_raw = _read_exact(proc.stdout, 8)
                    if hdr_raw is None:
                        break
                    num_in, nf = struct.unpack("<II", hdr_raw)
                    payload_bytes = num_in * nf * 4
                    raw_floats = _read_exact(proc.stdout, payload_bytes)
                    if raw_floats is None:
                        break
                    ch_arrays = [
                        list(struct.unpack_from(f"<{nf}f", raw_floats, c * nf * 4))
                        for c in range(num_in)
                    ]
                    _push_audio_frame_block(
                        ch_arrays,
                        nf,
                        routing_state,
                        pcm_queue,
                        stats,
                        level_tracker=level_tracker,
                        raw_mc_queue=raw_mc_queue,
                        raw_mc_state=raw_mc_state,
                    )
                else:
                    break
        except Exception as exc:
            err_holder[0] = str(exc)
            stats["warning"] = str(exc)
            ready_evt.set()
        finally:
            stop_event.set()
            if proc is not None and proc.poll() is None:
                try:
                    proc.terminate()
                    proc.wait(timeout=0.5)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass

    t = threading.Thread(target=_worker, daemon=True)
    t.start()
    ready_evt.wait(timeout=5.0)
    return t, err_holder[0]


def _start_winmm_capture(
    device_index,
    sample_rate,
    channels,
    blocksize,
    pcm_queue,
    stats,
    routing_state,
    stop_event,
    level_tracker=None,
    raw_mc_queue=None,
    raw_mc_state=None,
):
    """Background thread streaming PCM via Windows waveIn API when exclusive backends are unavailable."""
    class WAVEFORMATEX(ctypes.Structure):
        _fields_ = [
            ("wFormatTag", wintypes.WORD),
            ("nChannels", wintypes.WORD),
            ("nSamplesPerSec", wintypes.DWORD),
            ("nAvgBytesPerSec", wintypes.DWORD),
            ("nBlockAlign", wintypes.WORD),
            ("wBitsPerSample", wintypes.WORD),
            ("cbSize", wintypes.WORD),
        ]

    class WAVEHDR(ctypes.Structure):
        _fields_ = [
            ("lpData", ctypes.c_char_p),
            ("dwBufferLength", wintypes.DWORD),
            ("dwBytesRecorded", wintypes.DWORD),
            ("dwUser", ctypes.c_size_t),
            ("dwFlags", wintypes.DWORD),
            ("dwLoops", wintypes.DWORD),
            ("lpNext", ctypes.c_void_p),
            ("reserved", ctypes.c_size_t),
        ]

    winmm = ctypes.windll.winmm
    block_align = channels * 2
    wfx = WAVEFORMATEX(
        wFormatTag=1,
        nChannels=channels,
        nSamplesPerSec=sample_rate,
        nAvgBytesPerSec=sample_rate * block_align,
        nBlockAlign=block_align,
        wBitsPerSample=16,
        cbSize=0,
    )
    hwi = ctypes.c_void_p()
    rc = winmm.waveInOpen(ctypes.byref(hwi), int(device_index), ctypes.byref(wfx), 0, 0, 0)
    if rc != 0:
        raise RuntimeError(f"waveInOpen failed with error code {rc}")

    buf_bytes = blocksize * block_align
    buf_count = 4
    buffers = [ctypes.create_string_buffer(buf_bytes) for _ in range(buf_count)]
    headers = []
    for buf in buffers:
        hdr = WAVEHDR(lpData=ctypes.cast(buf, ctypes.c_char_p), dwBufferLength=buf_bytes)
        winmm.waveInPrepareHeader(hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
        winmm.waveInAddBuffer(hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
        headers.append((hdr, buf))

    winmm.waveInStart(hwi)
    WHDR_DONE = 0x00000001

    def _worker():
        idx = 0
        try:
            while not stop_event.is_set():
                hdr, buf = headers[idx]
                if not (hdr.dwFlags & WHDR_DONE):
                    time.sleep(0.004)
                    continue
                rec_bytes = hdr.dwBytesRecorded
                sample_pairs = rec_bytes // block_align
                if sample_pairs > 0:
                    raw = buf.raw[: sample_pairs * block_align]
                    ch_arrays = _decode_interleaved_pcm(raw, sample_pairs, channels, 16, is_float=False)
                    _push_audio_frame_block(
                        ch_arrays,
                        sample_pairs,
                        routing_state,
                        pcm_queue,
                        stats,
                        level_tracker=level_tracker,
                        raw_mc_queue=raw_mc_queue,
                        raw_mc_state=raw_mc_state,
                    )
                winmm.waveInUnprepareHeader(hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
                hdr.dwFlags = 0
                hdr.dwBytesRecorded = 0
                winmm.waveInPrepareHeader(hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
                winmm.waveInAddBuffer(hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
                idx = (idx + 1) % buf_count
        finally:
            try:
                winmm.waveInStop(hwi)
                winmm.waveInReset(hwi)
                for hdr, _ in headers:
                    winmm.waveInUnprepareHeader(hwi, ctypes.byref(hdr), ctypes.sizeof(hdr))
                winmm.waveInClose(hwi)
            except Exception:
                pass

    t = threading.Thread(target=_worker, daemon=True)
    t.start()
    return t


def make_test_source_device(rate=DEFAULT_RATE, ppm=0.0):
    return {
        "id": "test:source",
        "endpointId": "",
        "index": -1,
        "name": "Bridge Test Source (triangle + noise)",
        "cleanName": "Bridge Test Source",
        "busType": "TEST",
        "deviceCategory": "external_interface",
        "isLoopback": False,
        "topologyHint": "Synthetic test signal",
        "hostApi": "Test Source",
        "isAsio": False,
        "isExclusive": True,
        "backend": "test_source",
        "maxInputChannels": 2,
        "sharedChannels": 2,
        "defaultSampleRate": int(rate),
        "testPpm": float(ppm),
    }


class _TestSignal:
    """Exact integer test signal, as a 16-bit interface delivers it (values k / 32768): CH1 = 1 kHz triangle at
    -6 dBFS (48-sample period), CH2 = white noise at about -18 dBFS from xorshift32 (seed 0x2545F491). Every
    sample of both stems can be checked, and a dropped or repeated block shows up."""

    SEED = 0x2545F491

    def __init__(self):
        self.n = 0
        self.x = self.SEED

    def block(self, frames):
        ch1 = [0.0] * frames
        ch2 = [0.0] * frames
        x = self.x
        n = self.n
        for i in range(frames):
            ph = n % 48
            ch1[i] = ((ph if ph < 24 else 48 - ph) * 1365 - 16380) / 32768.0
            x ^= (x << 13) & 0xFFFFFFFF
            x ^= x >> 17
            x ^= (x << 5) & 0xFFFFFFFF
            ch2[i] = (((x >> 16) - 32768) >> 3) / 32768.0
            n += 1
        self.x = x
        self.n = n
        return ch1, ch2


def _start_test_source_capture(
    dev, blocksize, pcm_queue, stats, routing_state, stop_event, level_tracker=None, raw_mc_queue=None, raw_mc_state=None
):
    """Paces the test signal in real time on a clock that may run fast / slow (testPpm), like a real device."""
    rate = int(dev.get("defaultSampleRate") or DEFAULT_RATE)
    clock_rate = rate * (1.0 + float(dev.get("testPpm") or 0.0) / 1e6)
    sig = _TestSignal()

    def _worker():
        t0 = time.perf_counter()
        produced = 0
        while not stop_event.is_set():
            due = int((time.perf_counter() - t0) * clock_rate)
            while produced + blocksize <= due and not stop_event.is_set():
                ch1, ch2 = sig.block(blocksize)
                _push_audio_frame_block(
                    [ch1, ch2],
                    blocksize,
                    routing_state,
                    pcm_queue,
                    stats,
                    level_tracker=level_tracker,
                    raw_mc_queue=raw_mc_queue,
                    raw_mc_state=raw_mc_state,
                )
                produced += blocksize
            time.sleep(0.002)

    thr = threading.Thread(target=_worker, name="bp-test-source", daemon=True)
    thr.start()
    return thr, None


class _ActiveCaptureController:
    """Manages active hardware capture lifecycle so UI can switch devices, enter Standby, and handle hot-plug."""

    def __init__(
        self,
        devices,
        selected,
        requested_rate,
        blocksize,
        pcm_queue,
        stats,
        routing_state,
        level_tracker=None,
        raw_mc_queue=None,
        raw_mc_state=None,
    ):
        self.devices = devices
        self.selected = selected
        self.requested_rate = requested_rate
        self.blocksize = blocksize
        self.pcm_queue = pcm_queue
        self.stats = stats
        self.routing_state = routing_state
        n_ch = int(selected.get("maxInputChannels", 2)) if selected else 0
        self.level_tracker = level_tracker or _RawPinLevelTracker(n_ch)
        self.raw_mc_queue = raw_mc_queue
        self.raw_mc_state = raw_mc_state
        self._lock = threading.RLock()
        self.thr_stop = threading.Event()
        self.panel_evt = threading.Event()
        self.sd_stream = None
        self.thread = None
        # Whether the device should be open. With hold=False (the default since the bridge can run all
        # day) it opens only while the studio is connected or a recording runs: acquire() / release().
        self.active = True
        self.running = False

    def acquire(self):
        """Open the selected device if it is not open yet (a studio connected, or a recording starts)."""
        with self._lock:
            if self.active and self.running:
                return False
            self.active = True
            self.start()
            return True

    def release(self):
        """Close the device so other programs can use the interface (nobody is using the bridge)."""
        with self._lock:
            if not self.active:
                return False
            self.active = False
            self.stop()
            return True

    def start(self):
        with self._lock:
            self.stop()
            self.thr_stop = threading.Event()
            self.panel_evt = threading.Event()
            self.stats["warning"] = None
            self.stats["disconnected"] = False
            dev = self.selected
            if dev is None:
                self.level_tracker.reset(0)
                return
            if not self.active:
                self.level_tracker.reset(int(dev.get("maxInputChannels", 2)))
                return
            self.running = True
            self.level_tracker.reset(int(dev.get("maxInputChannels", 2)))
            backend = dev.get("backend")

            if backend == "sounddevice":
                import sounddevice as sd
                import numpy as np

                ch_count = max(1, int(dev.get("maxInputChannels", 2)))
                rate = int(dev.get("defaultSampleRate") or self.requested_rate)

                def audio_callback(indata, frames, _time_info, status):
                    if status and (status.input_overflow or status.input_underflow):
                        self.stats["xruns"] += 1
                    ch_arrays = [np.ascontiguousarray(indata[:, c], dtype=np.float32).tolist() for c in range(ch_count)]
                    _push_audio_frame_block(
                        ch_arrays,
                        frames,
                        self.routing_state,
                        self.pcm_queue,
                        self.stats,
                        level_tracker=self.level_tracker,
                        raw_mc_queue=self.raw_mc_queue,
                        raw_mc_state=self.raw_mc_state,
                    )

                self.sd_stream = sd.InputStream(
                    device=dev["index"],
                    channels=ch_count,
                    samplerate=rate,
                    blocksize=self.blocksize,
                    dtype="float32",
                    callback=audio_callback,
                )
                self.sd_stream.start()
                return

            if backend == "test_source":
                thr, _err = _start_test_source_capture(
                    dev,
                    self.blocksize,
                    self.pcm_queue,
                    self.stats,
                    self.routing_state,
                    self.thr_stop,
                    self.level_tracker,
                    raw_mc_queue=self.raw_mc_queue,
                    raw_mc_state=self.raw_mc_state,
                )
                self.thread = thr
                return

            if backend == "wasapi_exclusive":
                thr, err = _start_wasapi_exclusive_capture(
                    dev,
                    self.blocksize,
                    self.pcm_queue,
                    self.stats,
                    self.routing_state,
                    self.thr_stop,
                    self.level_tracker,
                    raw_mc_queue=self.raw_mc_queue,
                    raw_mc_state=self.raw_mc_state,
                )
                self.thread = thr
                if err:
                    print(f"[BhajanPlanner Audio Bridge] WARNING: {err}", file=sys.stderr)
                return

            if backend == "asio_com":
                thr, err = _start_asio_com_capture(
                    dev,
                    self.requested_rate,
                    self.pcm_queue,
                    self.stats,
                    self.routing_state,
                    self.thr_stop,
                    self.panel_evt,
                    self.level_tracker,
                    raw_mc_queue=self.raw_mc_queue,
                    raw_mc_state=self.raw_mc_state,
                )
                self.thread = thr
                if err:
                    print(f"[BhajanPlanner Audio Bridge] WARNING: {err}", file=sys.stderr)
                return

            ch_count = min(2, max(1, int(dev.get("maxInputChannels", 2))))
            self.thread = _start_winmm_capture(
                dev["index"],
                int(dev.get("defaultSampleRate") or self.requested_rate),
                ch_count,
                self.blocksize,
                self.pcm_queue,
                self.stats,
                self.routing_state,
                self.thr_stop,
                self.level_tracker,
                raw_mc_queue=self.raw_mc_queue,
                raw_mc_state=self.raw_mc_state,
            )

    def switch_device(self, device_id):
        with self._lock:
            needle = str(device_id if device_id is not None else "").strip().lower()
            if needle in ("none", "standby", "off", ""):
                self.selected = None
                self.routing_state["ch1"] = "none"
                self.routing_state["ch2"] = "none"
                self.stop()
                self.level_tracker.reset(0)
                print("[BhajanPlanner Audio Bridge] Switched to Standby (no hardware input active)")
                return True
            match = next(
                (d for d in self.devices if str(d.get("id")) == str(device_id) or str(d.get("name")) == str(device_id)),
                None,
            )
            if not match:
                return False
            self.selected = match
            n_ch = int(match.get("maxInputChannels", 2))
            self.routing_state["ch1"] = "0"
            self.routing_state["ch2"] = "1" if n_ch >= 2 else "none"
            print(
                f"[BhajanPlanner Audio Bridge] Switching to [{match.get('id')}] {match['name']} "
                f"({match.get('hostApi')}) @ {match.get('defaultSampleRate', self.requested_rate)} Hz, {n_ch} ch"
            )
            self.start()
            return True

    def refresh_devices(self, prefer_external=True, include_loopback=False, keep_selected=False):
        """Re-reads the device list after a hot-plug. keep_selected (stems are being recorded): update the
        list but never switch, restart or re-route the interface, which would change the stems silently;
        the full refresh runs when the recording stops."""
        with self._lock:
            cur = self.selected
            capturing = self.running and cur is not None and not self.stats.get("disconnected")
            in_use = dict(cur) if capturing and cur.get("backend") == "asio_com" else None
        new_devices = list_audio_devices(include_loopback=include_loopback, in_use=in_use)
        with self._lock:
            old_sig = [(d.get("id"), d.get("name"), d.get("deviceCategory")) for d in self.devices]
            new_sig = [(d.get("id"), d.get("name"), d.get("deviceCategory")) for d in new_devices]
            dev_list_changed = old_sig != new_sig
            self.devices = new_devices
            cur = self.selected
            cur_cat = cur.get("deviceCategory", "") if cur else ""
            ext_candidate = resolve_device_index(new_devices, "", allow_onboard_fallback=False)
            same_dev = same_physical_device(new_devices, cur)
            if keep_selected:
                if same_dev is not None:
                    self.selected = same_dev  # the same interface under its new list entry
                return False, dev_list_changed
            if self.stats.get("disconnected"):
                same_dev = None
            if cur is None:
                if prefer_external and ext_candidate is not None:
                    return self.switch_device(ext_candidate.get("id")), dev_list_changed
                return False, dev_list_changed
            if prefer_external and cur_cat != "external_interface" and ext_candidate is not None:
                return self.switch_device(ext_candidate.get("id")), dev_list_changed
            if same_dev is not None:
                self.selected = same_dev
                return False, dev_list_changed
            if ext_candidate is not None:
                return self.switch_device(ext_candidate.get("id")), dev_list_changed
            return self.switch_device("none"), dev_list_changed

    def open_asio_panel(self):
        with self._lock:
            if self.selected and self.selected.get("backend") == "asio_com":
                self.panel_evt.set()
                return True
            return False

    def stop(self):
        with self._lock:
            self.running = False
            self.thr_stop.set()
            if self.sd_stream is not None:
                try:
                    self.sd_stream.stop()
                    self.sd_stream.close()
                except Exception:
                    pass
                self.sd_stream = None
            if self.thread is not None and self.thread.is_alive():
                self.thread.join(timeout=1.0)
                self.thread = None


async def run_bridge(
    host,
    port,
    device_query,
    sample_rate,
    blocksize,
    allow_onboard=False,
    include_loopback=False,
    recordings_dir=None,
    allowed_origins=(),
    origin_prompt=True,
    hold_device=False,
    release_after=20.0,
):
    """hold_device=False: the interface opens while a studio is connected or a recording runs, and is
    released `release_after` seconds after the last studio left (so a bridge that runs all day does not keep
    WASAPI-exclusive hold of the interface). hold_device=True opens it at start-up, as before."""
    global _STEM_SINK
    devices = list_audio_devices(include_loopback=include_loopback)
    selected = resolve_device_index(devices, device_query, allow_onboard_fallback=allow_onboard)

    asio_drivers = enumerate_windows_asio_registry()
    pcm_queue = queue.Queue(maxsize=96)
    raw_mc_queue = queue.Queue(maxsize=96)
    raw_mc_state = {"enabled": False}
    stats = {
        "xruns": 0,
        "droppedFrames": 0,
        "droppedBlocks": 0,
        "framesCaptured": 0,
        "disconnected": False,
        "warning": None,
    }
    rate_meter = CaptureRateMeter()

    # Recordings folder (visible, on this laptop), bit-exact stem recorder, and who may connect.
    cfg = load_config()
    try:
        store = RecordingsStore(resolve_root(recordings_dir, cfg))
    except StorageError as err:
        # A folder chosen earlier that may no longer hold raw stems (a USB drive, a cloud folder, ...):
        # start on the default folder instead of not at all, and say why.
        print(f"[BhajanPlanner Audio Bridge] {err} Using {default_root()} instead.")
        store = RecordingsStore(default_root())
    recorder = StemRecorder()
    store.recorder = recorder  # the take being recorded cannot be changed through the store
    # VST3 plugins for the DAW run in worker processes of their own (bp_bridge/vst3_host.py). Nothing in
    # the recordings folder (which pages can write) is ever loaded as a plugin.
    vst3 = Vst3Host(
        extra_dirs=[d for d in (cfg.get("vst3Dirs") or []) if isinstance(d, str)],
        allow_builtin=os.environ.get("BP_VST3_ALLOW_BUILTIN") == "1",
        forbidden_roots=lambda: [store.root],
    )
    _STEM_SINK = recorder.feed
    policy = OriginPolicy(allowed_origins, config=cfg, save=save_config, prompt=tk_allow_prompt if origin_prompt else None)
    storage_clients = set()
    rec_marks = {"xruns": 0}

    def storage_summary():
        return {"available": True, **store.info()}

    def capture_stats():
        """Capture health for the studio (input-levels / pong): drops, queue depth, measured clock."""
        cur = controller.selected
        nominal = int(cur.get("defaultSampleRate") or sample_rate) if cur else sample_rate
        rate = rate_meter.rate_hz()
        drift = rate_meter.drift_ppm(nominal)
        return {
            "xruns": stats.get("xruns", 0),
            "droppedFrames": stats.get("droppedFrames", 0),
            "droppedBlocks": stats.get("droppedBlocks", 0),
            "framesCaptured": stats.get("framesCaptured", 0),
            "queueDepth": pcm_queue.qsize(),
            "measuredRateHz": round(rate, 2) if rate is not None else None,
            "clockDriftPpmVsPc": round(drift, 1) if drift is not None else None,
            "disconnected": bool(stats.get("disconnected")),
            "warning": stats.get("warning"),
            "recording": recorder.status(),
        }
    routing_state = {
        "ch1": "0" if selected else "none",
        "ch2": "1" if (selected and int(selected.get("maxInputChannels", 1)) >= 2) else "none",
    }
    level_tracker = _RawPinLevelTracker(int(selected.get("maxInputChannels", 2)) if selected else 0)
    controller = _ActiveCaptureController(
        devices,
        selected,
        sample_rate,
        blocksize,
        pcm_queue,
        stats,
        routing_state,
        level_tracker=level_tracker,
        raw_mc_queue=raw_mc_queue,
        raw_mc_state=raw_mc_state,
    )
    controller.active = bool(hold_device)
    stop_event = asyncio.Event()
    refresh_lock = asyncio.Lock()
    release_state = {"task": None}

    async def acquire_device():
        """A studio connected or a recording starts: the interface must be open."""
        task = release_state["task"]
        if task is not None:
            task.cancel()
            release_state["task"] = None
        if controller.active and (controller.running or controller.selected is None):
            return
        async with refresh_lock:
            opened = await asyncio.to_thread(controller.acquire)
        if opened and controller.selected is not None:
            print(f"[BhajanPlanner Audio Bridge] Opened {controller.selected.get('name')} for the studio.")
            await broadcast_hello()

    def schedule_release():
        """The last studio left: release the interface after a grace period (a page reload comes back)."""
        if hold_device or clients or recorder.state != "idle" or not controller.active:
            return
        if release_state["task"] is None:
            release_state["task"] = asyncio.ensure_future(release_later())

    async def release_later():
        try:
            await asyncio.sleep(max(0.0, float(release_after)))
            if clients or recorder.state != "idle":
                return
            async with refresh_lock:
                closed = await asyncio.to_thread(controller.release)
            if closed:
                print("[BhajanPlanner Audio Bridge] Released the audio interface: no studio is connected.")
        except asyncio.CancelledError:
            pass
        finally:
            try:
                me = asyncio.current_task()
            except RuntimeError:  # the loop is gone (the bridge is shutting down)
                me = None
            if me is not None and release_state["task"] is me:
                release_state["task"] = None

    def capture_fields():
        return {"captureOpen": bool(controller.running), "holdDevice": bool(hold_device)}

    def build_hello():
        cur = controller.selected
        ext_connected = any(d.get("deviceCategory") == "external_interface" for d in controller.devices)
        if cur is None:
            return json.dumps(
                {
                    "type": "bridge-info",
                    "standby": True,
                    "externalInterfaceConnected": ext_connected,
                    "allowOnboard": bool(allow_onboard),
                    "activeDevice": None,
                    "deviceId": "",
                    "deviceCategory": "standby",
                    "deviceName": "No External Interface (Standby)",
                    "cleanName": "No External Interface (Standby)",
                    "hostApi": "Standby",
                    "isAsio": False,
                    "isExclusive": False,
                    "registeredAsioDrivers": asio_drivers,
                    "devices": controller.devices,
                    "sampleRate": sample_rate,
                    "channels": 0,
                    "inputChannels": [],
                    "routing": {"ch1": "none", "ch2": "none"},
                    "blocksize": blocksize,
                    "warning": stats.get("warning"),
                    "storage": storage_summary(),
                    "recording": recorder.status(),
                    **capture_fields(),
                    **version_fields(),
                }
            )
        ch_count = max(1, int(cur.get("maxInputChannels", 2)))
        return json.dumps(
            {
                "type": "bridge-info",
                "standby": False,
                "externalInterfaceConnected": ext_connected,
                "allowOnboard": bool(allow_onboard),
                "activeDevice": cur,
                "deviceId": cur.get("id"),
                "deviceCategory": cur.get("deviceCategory", "onboard"),
                "deviceName": cur["name"],
                "cleanName": cur.get("cleanName") or clean_hardware_name(cur["name"]),
                "hostApi": cur["hostApi"],
                "isAsio": bool(cur.get("isAsio")),
                "isExclusive": bool(cur.get("isExclusive")),
                "registeredAsioDrivers": asio_drivers,
                "devices": controller.devices,
                "sampleRate": int(cur.get("defaultSampleRate") or sample_rate),
                "channels": ch_count,
                "inputChannels": cur.get("channelsCatalog")
                or build_audition_channel_catalog(cur["name"], ch_count, cur.get("pinNames")),
                "routing": {"ch1": routing_state["ch1"], "ch2": routing_state["ch2"]},
                "blocksize": blocksize,
                "warning": stats.get("warning"),
                "storage": storage_summary(),
                "recording": recorder.status(),
                **capture_fields(),
                **version_fields(),
            }
        )

    loop = asyncio.get_running_loop()

    async def tell_everyone():
        await broadcast_hello()
        msg = storage_hello()
        for c in list(storage_clients):
            try:
                await send_text_to_client(c, msg)
            except Exception:
                pass

    async def refresh_after_recording():
        await refresh_device_list()
        await broadcast_hello()

    def recording_finished(summary):
        """On the event loop after every recording: stopped from the studio, or by itself (the disk nearly
        full, a writer error)."""
        reason = summary.get("stopReason")
        if reason and reason != "stopped":
            print(f"[BhajanPlanner Audio Bridge] The recording stopped by itself ({reason}) after {summary.get('seconds')} s.")
        schedule_release()
        if rec_marks.get("refreshPending"):
            # Devices changed during the recording; apply it now that nothing is recording.
            rec_marks["refreshPending"] = False
            asyncio.ensure_future(refresh_after_recording())
        asyncio.ensure_future(tell_everyone())

    def on_recording_finished(summary):  # on the writer thread
        try:
            loop.call_soon_threadsafe(recording_finished, summary)
        except RuntimeError:  # the loop is closed: the bridge is shutting down
            pass

    recorder.on_finish = on_recording_finished

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    clients = set()
    monitor_only_clients = set()
    multichannel_clients = set()
    local_programs = set()  # connections without an Origin header: programs on this laptop, not web pages

    # Per studio connection: its outbox (audio, levels, hello and replies, in order) and a lock so that
    # only one message is being sent to it at a time (storage replies can come from background requests).
    outboxes = {}
    send_locks = {}

    def _discard_client(c):
        clients.discard(c)
        monitor_only_clients.discard(c)
        multichannel_clients.discard(c)
        raw_mc_state["enabled"] = len(multichannel_clients) > 0

    def _lock_for(client):
        lock = send_locks.get(client)
        if lock is None:
            lock = send_locks[client] = asyncio.Lock()
        return lock

    async def send_text_to_client(client, text_msg):
        async with _lock_for(client):
            if hasattr(client, "send_text"):
                await client.send_text(text_msg)
            else:
                await client.send(text_msg)

    async def send_binary_to_client(client, payload):
        async with _lock_for(client):
            if hasattr(client, "send_binary"):
                await client.send_binary(payload)
            else:
                await client.send(payload)

    def open_outbox(client):
        async def send(payload, is_text):
            if is_text:
                await send_text_to_client(client, payload)
            else:
                await send_binary_to_client(client, payload)

        def on_drop(reason):
            print(f"[BhajanPlanner Audio Bridge] Dropped a studio connection that could not keep up ({reason}); it reconnects.")
            _discard_client(client)
            try:
                if hasattr(client, "writer"):
                    client.close()
                    client.writer.close()
                else:
                    asyncio.ensure_future(client.close(code=1013, reason="too slow"))
            except Exception:
                pass

        outboxes[client] = ClientOutbox(send, on_drop)

    def close_outbox(client):
        box = outboxes.pop(client, None)
        if box is not None:
            box.close()
        send_locks.pop(client, None)

    # Never waits for the client: the message goes to its outbox.
    def queue_send(client, payload, is_text):
        box = outboxes.get(client)
        if box is not None:
            box.put(payload, is_text)

    async def broadcast_hello():
        msg = build_hello()
        for c in list(clients):
            queue_send(c, msg, True)

    # ---- storage channel (?mode=storage): recordings-folder file operations + stem recording ------------
    def storage_hello():
        return json.dumps(
            {
                "type": "storage-info",
                "storage": storage_summary(),
                "recording": recorder.status(),
                "vst3": vst3.status(),
                **capture_fields(),
                **version_fields(),
            }
        )

    async def storage_reply(client, rid, ok=True, **fields):
        msg = {"type": "res", "id": rid, "ok": ok}
        msg.update(fields)
        await send_text_to_client(client, json.dumps(msg))

    def _fs_op(op, req):
        path = req.get("path") or []
        if op == "stat":
            return store.stat(path)
        if op == "list":
            return {"entries": store.list(path)}
        if op == "mkdir":
            return store.mkdir(path)
        if op == "truncate":
            return store.truncate(path, req.get("size", 0))
        if op == "hash":
            return store.hash(path)
        if op == "copy":
            return store.copy(path, req.get("to") or [])
        if op == "move":
            return store.move(path, req.get("to") or [])
        if op == "remove":
            return store.remove(path, bool(req.get("recursive")))
        if op == "trash":
            # "Delete" in the studio: the session moves to Deleted/ (never the one being recorded).
            busy = (recorder.session or {}).get("dir") if recorder.state != "idle" else None
            return store.trash(path, busy_dir=busy)
        if op == "adopt-swaps":
            return store.adopt_swaps(path)
        raise StorageError(f"Unknown storage operation: {op[:40]}")

    async def start_stem_recording(req):
        cur = controller.selected
        if cur is None:
            raise StorageError("No audio interface is active in the bridge.", "no_device")
        info = store.info()
        if info.get("freeBytes") is not None and info["freeBytes"] < MIN_FREE_BYTES_TO_RECORD:
            raise StorageError(
                f"Less than {MIN_FREE_BYTES_TO_RECORD // 1024 ** 3} GB is free on the recordings drive (two hours of "
                "stems take about 2 GB). Free some space first.",
                "disk_full",
            )
        sdate = str(req.get("sessionDate") or "")
        suid = str(req.get("sessionUid") or "")
        # The recorder creates the folder, and refuses one that already holds a recording.
        sdir = store.session_dir(sdate, suid)
        await acquire_device()  # a recording keeps the interface open even if every studio tab closes
        rate = int(cur.get("defaultSampleRate") or sample_rate)
        routing = {"ch1": routing_state["ch1"], "ch2": routing_state["ch2"]}
        # Bit-exact only from an exclusive backend and with each channel taken from one input pin: a
        # "stereo" routing averages two pins.
        single_pins = all(v == "none" or str(v).isdecimal() for v in routing.values())
        bit_exact = cur.get("backend") in ("wasapi_exclusive", "asio_com", "test_source") and single_pins
        meta = {
            "deviceId": cur.get("id"),
            "deviceName": cur.get("name"),
            "endpointId": cur.get("endpointId"),
            "hostApi": cur.get("hostApi"),
            "routing": routing,
            "bitExact": bit_exact,
        }
        rec_marks["xruns"] = stats.get("xruns", 0)
        frames_before = stats.get("framesCaptured", 0)
        try:
            status = await asyncio.to_thread(recorder.start, sdir, sdate, suid, rate, meta)
        except Exception:
            schedule_release()  # refused (a folder that holds a take, ...): do not keep the interface open
            raise
        # The interface must really deliver audio: "recording" while nothing arrives is the worst failure.
        deadline = time.monotonic() + 1.5
        while stats.get("framesCaptured", 0) <= frames_before:
            if time.monotonic() > deadline:
                await asyncio.to_thread(recorder.stop)
                await asyncio.to_thread(recorder.discard_if_empty)
                schedule_release()
                raise StorageError(
                    "The audio interface is not delivering any audio (another program may be using it). "
                    "Nothing was recorded.",
                    "busy",
                )
            await asyncio.sleep(0.05)
        status.update(
            {
                "path": [RECORDINGS_DIR, sdate, suid],
                "freeBytes": info.get("freeBytes"),
                "lowSpace": info.get("lowSpace"),
                "bitExact": bit_exact,
            }
        )
        print(f"[BhajanPlanner Audio Bridge] Recording stems to {sdir}")
        return status

    async def stop_stem_recording():
        was_running = recorder.state != "idle"
        summary = await asyncio.to_thread(recorder.stop)
        summary["captureXrunsDuring"] = max(0, stats.get("xruns", 0) - rec_marks["xruns"])
        if was_running and summary.get("sessionUid"):
            print(f"[BhajanPlanner Audio Bridge] Recording stopped after {summary.get('seconds')} s")
        # Releasing the interface and a device refresh that waited: recording_finished().
        return summary

    def request_shutdown(client):
        """The launcher's Stop / Restart. Only a program on this laptop may ask (web pages always send an
        Origin), and never while stems are being recorded or a plugin render is running."""
        if client not in local_programs:
            raise StorageError("Only a program on this laptop can stop the bridge.", "forbidden")
        if recorder.state != "idle":
            raise StorageError("The bridge is recording stems. Stop the recording in the studio first.", "busy")
        if vst3.status().get("sessions"):
            raise StorageError("A VST3 plugin is rendering for the DAW. Try again when the export is done.", "busy")
        print("[BhajanPlanner Audio Bridge] Stopping (asked by the launcher).")
        loop.call_later(0.3, stop_event.set)
        return {"stopping": True}

    async def choose_recordings_folder():
        if recorder.state != "idle":
            raise StorageError("Stop the recording before changing the recordings folder.", "busy")
        chosen = await asyncio.to_thread(tk_choose_folder, str(store.root.parent))
        if not chosen:
            return {"changed": False, "storage": storage_summary()}
        if vst3.overlaps_plugin_folder(chosen):
            raise StorageError("That folder overlaps a VST3 plugin folder. Choose a folder of its own for recordings.", "forbidden")
        await asyncio.to_thread(store.set_root, chosen)
        cfg["recordingsDir"] = str(store.root)
        save_config(cfg)
        print(f"[BhajanPlanner Audio Bridge] Recordings folder: {store.root}")
        return {"changed": True, "storage": storage_summary()}

    async def choose_vst3_folder():
        chosen = await asyncio.to_thread(tk_choose_vst3_folder, str(vst3.dirs()[0]) if vst3.dirs() else "")
        if not chosen:
            return {"changed": False, "vst3": vst3.status()}
        cfg["vst3Dirs"] = await asyncio.to_thread(vst3.add_dir, chosen)
        save_config(cfg)
        return {"changed": True, "vst3": vst3.status()}

    async def vst3_op(op, req):
        plugin_args = (req.get("path"), req.get("state"), req.get("params"))
        if op == "vst3-status":
            return {"vst3": vst3.status()}
        if op == "vst3-scan":
            return {"plugins": await asyncio.to_thread(vst3.scan), "vst3": vst3.status()}
        if op == "vst3-add-folder":
            return await choose_vst3_folder()
        if op == "vst3-describe":
            return {"plugin": await asyncio.to_thread(vst3.describe, *plugin_args, req.get("pluginName"))}
        if op == "vst3-editor":
            return {"plugin": await asyncio.to_thread(vst3.editor, *plugin_args, req.get("pluginName"))}
        if op == "vst3-open":
            return await asyncio.to_thread(
                vst3.open, *plugin_args, req.get("sampleRate", 48000), req.get("channels", 2), req.get("pluginName")
            )
        if op == "vst3-close":
            return await asyncio.to_thread(vst3.close, req.get("session"))
        raise Vst3Error(f"Unknown VST3 operation: {op[:40]}", "invalid")

    async def handle_storage_text(client, raw_text):
        try:
            req = json.loads(raw_text)
        except Exception:
            return
        if not isinstance(req, dict) or req.get("type") != "req":
            return
        rid = req.get("id")
        op = str(req.get("op") or "")
        try:
            if op == "read":
                data = await asyncio.to_thread(store.read, req.get("path") or [], req.get("offset", 0), req.get("length"))
                await send_binary_to_client(client, pack_file_read_reply(rid or 0, data))
                return
            if op == "info":
                result = {"storage": storage_summary(), "recording": recorder.status()}
            elif op == "record-start":
                result = {"recording": await start_stem_recording(req)}
            elif op == "record-stop":
                result = {"recording": await stop_stem_recording()}
            elif op == "record-status":
                result = {"recording": recorder.status()}
            elif op == "choose-folder":
                result = await choose_recordings_folder()
            elif op == "shutdown":
                result = request_shutdown(client)
            elif op.startswith("vst3-"):
                result = await vst3_op(op, req)
            else:
                result = await asyncio.to_thread(_fs_op, op, req)
            await storage_reply(client, rid, True, **result)
        except (StorageError, Vst3Error) as err:
            await storage_reply(client, rid, False, error=str(err), code=err.code)
        except Exception as err:
            await storage_reply(client, rid, False, error=str(err), code="io")

    # Requests that can take long (a dialog, a plugin's editor window, scanning plugins, hashing or copying a
    # big file) run beside the others: they held up every later request on the same connection, record start
    # and stop included (audit P3.5). Replies carry the request id, so their order does not matter.
    LONG_STORAGE_OPS = {"choose-folder", "vst3-editor", "vst3-scan", "vst3-add-folder", "vst3-describe", "hash", "copy"}

    async def dispatch_storage_text(client, raw_text, background):
        try:
            op = str((json.loads(raw_text) or {}).get("op") or "")
        except Exception:
            op = ""
        if op in LONG_STORAGE_OPS:
            task = asyncio.ensure_future(handle_storage_text(client, raw_text))
            background.add(task)
            task.add_done_callback(background.discard)
            return
        await handle_storage_text(client, raw_text)

    def cancel_background(background):
        for task in list(background):
            task.cancel()

    async def handle_storage_binary(client, payload):
        parsed = parse_file_write(payload)
        if parsed is None:
            return
        header, data = parsed
        rid = header.get("id")
        if header.get("op") == "vst3-process":
            # Audio for a hosted plugin: interleaved float32 in, the processed audio back the same way.
            try:
                out = await asyncio.to_thread(vst3.process, header.get("session"), data, bool(header.get("last")))
                await send_binary_to_client(client, pack_file_read_reply(rid or 0, out))
            except Vst3Error as err:
                await storage_reply(client, rid, False, error=str(err), code=err.code)
            except Exception as err:
                await storage_reply(client, rid, False, error=str(err), code="vst3")
            return
        try:
            result = await asyncio.to_thread(store.write, header.get("path") or [], header.get("offset", 0), data)
            await storage_reply(client, rid, True, **result)
        except StorageError as err:
            await storage_reply(client, rid, False, error=str(err), code=err.code)
        except Exception as err:
            await storage_reply(client, rid, False, error=str(err), code="io")

    async def handle_client_command(client, raw_text):
        try:
            cmd = json.loads(raw_text)
        except Exception:
            return
        if not isinstance(cmd, dict):
            return
        ctype = cmd.get("type")
        if ctype == "ping":
            queue_send(client, json.dumps({"type": "pong", **capture_stats()}), True)
        elif ctype == "set-client-mode":
            if str(cmd.get("mode", "")).lower() == "monitor":
                monitor_only_clients.add(client)
            else:
                monitor_only_clients.discard(client)
        elif ctype == "set-multichannel-tap":
            if cmd.get("enabled"):
                multichannel_clients.add(client)
            else:
                multichannel_clients.discard(client)
            raw_mc_state["enabled"] = len(multichannel_clients) > 0
        elif ctype == "set-routing":
            if recorder.state != "idle":
                # The stems keep the routing they started with; the studio shows the unchanged routing.
                print("[BhajanPlanner Audio Bridge] Routing change ignored: stems are being recorded.")
                await broadcast_hello()
                return
            # A routing is a short id ("0", "stereo:2:3", "none"); it is read for every audio block, so a
            # longer string is cut rather than parsed in the capture thread (audit P2.9).
            if "ch1" in cmd and cmd["ch1"] is not None:
                routing_state["ch1"] = str(cmd["ch1"])[:32]
            if "ch2" in cmd and cmd["ch2"] is not None:
                routing_state["ch2"] = str(cmd["ch2"])[:32]
            await broadcast_hello()
        elif ctype == "select-device":
            if recorder.state != "idle":
                print("[BhajanPlanner Audio Bridge] Device change ignored: stems are being recorded.")
                return
            if "deviceId" in cmd or "device" in cmd:
                dev_id = cmd.get("deviceId") if cmd.get("deviceId") is not None else cmd.get("device")
                async with refresh_lock:
                    switched = await asyncio.to_thread(controller.switch_device, dev_id)
                if switched:
                    await broadcast_hello()
        elif ctype == "refresh-devices":
            await refresh_device_list()
            await broadcast_hello()
        elif ctype == "open-asio-panel":
            opened = controller.open_asio_panel()
            queue_send(
                client,
                json.dumps(
                    {
                        "type": "asio-panel-status",
                        "opened": opened,
                        "message": "Opened ASIO driver control panel."
                        if opened
                        else "Driver panel only applies when an ASIO driver is active.",
                    }
                ),
                True,
            )

    async def broadcast_loop():
        while not stop_event.is_set():
            did_work = False
            try:
                pkt = pcm_queue.get_nowait()
                did_work = True
                for c in [c for c in list(clients) if c not in monitor_only_clients]:
                    queue_send(c, pkt, False)
            except queue.Empty:
                pass
            try:
                mc_pkt = raw_mc_queue.get_nowait()
                did_work = True
                for c in [c for c in list(multichannel_clients) if c in clients]:
                    queue_send(c, mc_pkt, False)
            except queue.Empty:
                pass
            if not did_work:
                # 4 ms while capturing; idle (interface released) it only needs to notice a new capture
                await asyncio.sleep(0.004 if controller.running else 0.1)

    async def telemetry_loop():
        while not stop_event.is_set():
            await asyncio.sleep(0.10)
            rate_meter.update(stats.get("framesCaptured", 0), time.monotonic())
            if not clients:
                continue
            cur = controller.selected
            if cur is None:
                payload = json.dumps(
                    {
                        "type": "input-levels",
                        "standby": True,
                        "deviceId": "",
                        "cleanName": "No External Interface (Standby)",
                        "hostApi": "Standby",
                        "channels": 0,
                        "peaksDb": [],
                        "rmsDb": [],
                        "noiseFloorsDb": [],
                        "snrDb": [],
                        "activePins": [],
                        "corr01": 0.0,
                        "duplicatedMono": False,
                        "routing": {"ch1": "none", "ch2": "none"},
                        "stats": capture_stats(),
                    }
                )
            else:
                levels = level_tracker.flush()
                payload = json.dumps(
                    {
                        "type": "input-levels",
                        "standby": False,
                        "deviceId": cur.get("id"),
                        "cleanName": cur.get("cleanName") or clean_hardware_name(cur["name"]),
                        "hostApi": cur.get("hostApi"),
                        "channels": levels["channels"],
                        "peaksDb": levels["peaksDb"],
                        "rmsDb": levels["rmsDb"],
                        "noiseFloorsDb": levels["noiseFloorsDb"],
                        "snrDb": levels["snrDb"],
                        "activePins": levels["activePins"],
                        "corr01": levels["corr01"],
                        "duplicatedMono": levels["duplicatedMono"],
                        "routing": {"ch1": routing_state["ch1"], "ch2": routing_state["ch2"]},
                        "stats": capture_stats(),
                    }
                )
            for c in list(clients):
                queue_send(c, payload, True)

    async def refresh_device_list():
        """Re-reads the devices (a hot-plug, or the studio's refresh). While stems are being recorded the
        interface, its rate and its routing stay exactly as they are (plugging in Bluetooth earphones
        once switched the recording to another device); the switch waits until the recording stops."""
        nonlocal devices, asio_drivers
        recording = recorder.state != "idle"
        async with refresh_lock:
            sel_changed, list_changed = await asyncio.to_thread(
                controller.refresh_devices, True, include_loopback, recording
            )
            devices = controller.devices
            asio_drivers = enumerate_windows_asio_registry()
        if recording and list_changed:
            rec_marks["refreshPending"] = True
        return sel_changed, list_changed

    async def hotplug_loop():
        prev_ids = _get_active_capture_endpoint_ids()
        backoff = {"next": 0.0, "wait": 1.5}
        while not stop_event.is_set():
            await asyncio.sleep(1.5)
            try:
                cur_ids = await asyncio.to_thread(_get_active_capture_endpoint_ids)
            except Exception:
                cur_ids = prev_ids
            if hotplug_should_refresh(cur_ids != prev_ids, bool(stats.get("disconnected")), time.monotonic(), backoff):
                prev_ids = cur_ids
                sel_changed, list_changed = await refresh_device_list()
                if sel_changed or list_changed:
                    await broadcast_hello()

    async def serve_websockets():
        try:
            import websockets

            async def ws_handler(ws, path=""):
                req = getattr(ws, "request", None)
                req_target = str(getattr(req, "path", path) or path or "")
                headers = getattr(req, "headers", None) or getattr(ws, "request_headers", None) or {}
                origin = headers.get("Origin") if hasattr(headers, "get") else None
                if not await policy.check_async(origin):
                    print(f"[BhajanPlanner Audio Bridge] Refused a connection from {origin} (not allowed).")
                    await ws.close(code=1008, reason="origin not allowed")
                    return
                mode = (parse_qs(urlsplit(req_target).query).get("mode") or [""])[0].lower()
                if not origin:
                    local_programs.add(ws)
                if mode == "storage":
                    storage_clients.add(ws)
                    await ws.send(storage_hello())
                    background = set()
                    try:
                        async for raw in ws:
                            if isinstance(raw, (bytes, bytearray)):
                                await handle_storage_binary(ws, raw)
                            else:
                                await dispatch_storage_text(ws, raw, background)
                    finally:
                        cancel_background(background)
                        storage_clients.discard(ws)
                        local_programs.discard(ws)
                        send_locks.pop(ws, None)
                    return
                await ws.send(build_hello())
                clients.add(ws)
                if mode == "monitor":
                    monitor_only_clients.add(ws)
                open_outbox(ws)
                await acquire_device()
                try:
                    async for raw in ws:
                        if isinstance(raw, str):
                            await handle_client_command(ws, raw)
                finally:
                    _discard_client(ws)
                    close_outbox(ws)
                    local_programs.discard(ws)
                    schedule_release()

            async with websockets.serve(ws_handler, host, port, max_size=2 * 1024 * 1024):
                await stop_event.wait()
        except ImportError:
            async def stdlib_handler(reader, writer):
                client = None
                try:
                    req = b""
                    while b"\r\n\r\n" not in req and len(req) < 8192:
                        chunk = await reader.read(1024)
                        if not chunk:
                            writer.close()
                            return
                        req += chunk
                    req_text = req.decode("utf-8", errors="ignore")
                    req_lines = req_text.split("\r\n")
                    first_line = req_lines[0] if req_lines else ""
                    key_line = [
                        line.split(":", 1)[1].strip()
                        for line in req_lines
                        if line.lower().startswith("sec-websocket-key:")
                    ]
                    if not key_line:
                        writer.write(b"HTTP/1.1 400 Bad Request\r\n\r\n")
                        await writer.drain()
                        writer.close()
                        return
                    origin = next(
                        (line.split(":", 1)[1].strip() for line in req_lines if line.lower().startswith("origin:")),
                        None,
                    )
                    if not await policy.check_async(origin):
                        print(
                            f"[BhajanPlanner Audio Bridge] Refused a connection from {origin} (not allowed). "
                            f"Approve it on the laptop prompt, or start the bridge with --allow-origin {origin}"
                        )
                        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        await writer.drain()
                        writer.close()
                        return
                    target = first_line.split(" ")[1] if len(first_line.split(" ")) > 1 else "/"
                    mode = (parse_qs(urlsplit(target).query).get("mode") or [""])[0].lower()
                    accept = base64.b64encode(
                        hashlib.sha1((key_line[0] + WS_GUID).encode("utf-8")).digest()
                    ).decode("ascii")
                    writer.write(
                        (
                            "HTTP/1.1 101 Switching Protocols\r\n"
                            "Upgrade: websocket\r\n"
                            "Connection: Upgrade\r\n"
                            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                        ).encode("ascii")
                    )
                    await writer.drain()
                    client = StdlibWsClient(reader, writer)
                    if not origin:
                        local_programs.add(client)
                    if mode == "storage":
                        storage_clients.add(client)
                        await client.send_text(storage_hello())
                        background = set()
                        try:
                            while not client.closed and not stop_event.is_set():
                                msg = await client.read_message()
                                if msg is None:
                                    break
                                if isinstance(msg, (bytes, bytearray)):
                                    await handle_storage_binary(client, msg)
                                elif msg:
                                    await dispatch_storage_text(client, msg, background)
                        finally:
                            cancel_background(background)
                        return
                    await client.send_text(build_hello())
                    clients.add(client)
                    if mode == "monitor":
                        monitor_only_clients.add(client)
                    open_outbox(client)
                    await acquire_device()
                    while not client.closed and not stop_event.is_set():
                        msg = await client.read_message()
                        if msg is None:
                            break
                        if isinstance(msg, str) and msg:
                            await handle_client_command(client, msg)
                except Exception:
                    pass
                finally:
                    if client is not None:
                        client.close()
                        _discard_client(client)
                        close_outbox(client)
                        storage_clients.discard(client)
                        local_programs.discard(client)
                    for c in list(clients):
                        if getattr(c, "writer", None) is writer:
                            c.close()
                            _discard_client(c)
                    schedule_release()

            srv = await asyncio.start_server(stdlib_handler, host, port)
            async with srv:
                await stop_event.wait()

    controller.start()
    if selected is not None:
        print(
            f"[BhajanPlanner Audio Bridge] {'Opening' if hold_device else 'Ready with'} [{selected.get('id')}] {selected['name']} "
            f"({selected['hostApi']}) @ {selected.get('defaultSampleRate', sample_rate)} Hz, {selected['maxInputChannels']} ch"
        )
        if not hold_device:
            print(
                "[BhajanPlanner Audio Bridge] The interface opens while the studio is connected or a recording runs "
                f"(released {release_after:g} s after the studio leaves)."
            )
    else:
        print(
            "[BhajanPlanner Audio Bridge] Standby: no external audio interface detected. "
            "Plug in a USB/ASIO interface or select an input manually in Studio UI."
        )
    print(f"[BhajanPlanner Audio Bridge] WebSocket listening on ws://{host}:{port}")
    print(f"[BhajanPlanner Audio Bridge] Recordings folder: {store.root}")
    for fixed in store.repair_recent_stems():
        print(f"[BhajanPlanner Audio Bridge] Repaired the header of {fixed} (a session interrupted by a crash)")

    bcast_task = asyncio.create_task(broadcast_loop())
    telemetry_task = asyncio.create_task(telemetry_loop())
    hotplug_task = asyncio.create_task(hotplug_loop())
    try:
        await serve_websockets()
    finally:
        if recorder.state != "idle":
            recorder.stop()  # waits while the writer closes both stems
        _STEM_SINK = None
        vst3.close_all()
        stop_event.set()
        if release_state["task"] is not None:
            release_state["task"].cancel()
        bcast_task.cancel()
        telemetry_task.cancel()
        hotplug_task.cancel()
        controller.stop()


def main():
    parser = argparse.ArgumentParser(
        description="Bhajan Planner Local Native Audio Bridge (WASAPI Exclusive / ASIO / WinMM)"
    )
    parser.add_argument("--list", "--list-devices", dest="list_devices", action="store_true", help="List available input devices and exit")
    parser.add_argument("--device", default="", help="Substring or deviceId of ASIO/WASAPI/USB device")
    parser.add_argument("--allow-onboard", action="store_true", help="Allow fallback to built-in audio if no external interface is connected")
    parser.add_argument("--include-loopback", action="store_true", help="Include loopback / Stereo Mix devices in listing")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--rate", type=int, default=DEFAULT_RATE)
    parser.add_argument("--blocksize", type=int, default=DEFAULT_BLOCKSIZE)
    parser.add_argument(
        "--recordings-dir",
        default="",
        help="Folder for session recordings (default: E:\\BhajanPlanner when E: is a local disk, else "
        "Music/BhajanPlanner). Must be on this laptop, not OneDrive.",
    )
    parser.add_argument(
        "--allow-origin",
        action="append",
        default=[],
        help="Studio site allowed to connect without the laptop prompt (repeatable), e.g. https://your-site.example",
    )
    parser.add_argument("--no-origin-prompt", action="store_true", help="Refuse unknown sites instead of asking on the laptop")
    parser.add_argument(
        "--hold-device",
        action="store_true",
        help="Open the audio interface at start-up and keep it (default: only while the studio is connected "
        "or a recording runs, so other programs can use it in between)",
    )
    parser.add_argument(
        "--release-after",
        type=float,
        default=20.0,
        help="Seconds to keep the interface open after the last studio tab left (default 20)",
    )
    parser.add_argument(
        "--test-source",
        action="store_true",
        help="Add a synthetic 2-channel test device (exact 16-bit triangle + noise) to test without hardware",
    )
    parser.add_argument("--test-source-ppm", type=float, default=0.0, help=argparse.SUPPRESS)
    parser.add_argument("--asio-probe-single", nargs=2, metavar=("NAME", "CLSID"), help=argparse.SUPPRESS)
    parser.add_argument(
        "--asio-capture-worker",
        nargs=4,
        metavar=("NAME", "CLSID", "RATE", "CHANNELS"),
        help=argparse.SUPPRESS,
    )
    args = parser.parse_args()

    if args.asio_probe_single:
        _run_asio_probe_worker(args.asio_probe_single[0], args.asio_probe_single[1])
        return

    if args.asio_capture_worker:
        _run_asio_capture_worker(
            args.asio_capture_worker[0],
            args.asio_capture_worker[1],
            int(args.asio_capture_worker[2]),
            int(args.asio_capture_worker[3]),
        )
        return

    if args.list_devices:
        print(
            json.dumps(
                {
                    "python": sys.version.split()[0],
                    "registeredAsioDrivers": enumerate_windows_asio_registry(),
                    "inputDevices": list_audio_devices(include_loopback=args.include_loopback),
                },
                indent=2,
            )
        )
        return

    if str(args.host or "").strip().lower() not in LOOPBACK_HOSTS:
        print(
            f"[BhajanPlanner Audio Bridge] Refusing to listen on {args.host}: the bridge listens on this laptop "
            "only (127.0.0.1)."
        )
        sys.exit(2)

    global _TEST_SOURCE
    if args.test_source:
        _TEST_SOURCE = make_test_source_device(args.rate, args.test_source_ppm)
    env_origins = [o.strip() for o in os.environ.get("BP_BRIDGE_ALLOWED_ORIGINS", "").split(",") if o.strip()]

    try:
        asyncio.run(
            run_bridge(
                args.host,
                args.port,
                args.device,
                args.rate,
                args.blocksize,
                allow_onboard=args.allow_onboard,
                include_loopback=args.include_loopback,
                recordings_dir=args.recordings_dir or None,
                allowed_origins=list(args.allow_origin) + env_origins,
                origin_prompt=not args.no_origin_prompt,
                hold_device=args.hold_device,
                release_after=args.release_after,
            )
        )
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
