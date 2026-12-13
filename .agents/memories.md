# Decisions and lessons

- 2026-12-14 | Architecture: the user approved an architecture assessment after the frame-review fixes, and is open to moving the frame-sending core to Rust or C, or to a dedicated driver. | Reason: the dual frame channel (pySOEM + custom Npcap transport on one NIC) caused most high-risk findings; real-time parity with TwinCAT is impossible in Windows user mode + Python.
