"""Pure, unit-tested parts of the local audio bridge (scripts/local_asio_bridge.py).

protocol  - wire format (BPAS / BPMC packets) and protocol version fields sent in the hello
routing   - physical pin -> CH1 (Vocals) / CH2 (Instruments) routing, pin level telemetry, channel catalog
telemetry - capture-rate measurement (interface clock vs. the PC clock)
"""
