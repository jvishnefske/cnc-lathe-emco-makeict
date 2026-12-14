# 32 — RS-485 control: what each message does

**Status: second-pass analysis, 2026-12-14. Nothing here was seen on this
machine's bus.** [Doc 31](31-rs485-message-layer.md) decoded the *shape* of
WinNC's RS-485 log (addresses, lengths, the code table). This page reads the
*payloads* of the motion, spindle and synchronisation messages in that same
log and puts the whole stack in one place. [Doc 30](30-serial-protocol.md)
still owns the discovery ladder and the findings log; §8 below is a findings
entry drafted for it.

Confidence tags used throughout:

- **Doc**: from this machine's own manuals or schematics (strong, not
  re-measured on this unit).
- **Log**: read directly from the bytes of `485tr-1.txt` (PC Mill 50, WinNC,
  AC88 generation, same `Y4A013000` card).
- **Inferred**: a reading of the log that fits every instance seen but could
  be wrong.
- **Unknown**: nobody has the evidence yet.

## 1. There is no EMCO firmware image to disassemble (yet)

Nobody has published a dump of the cabinet's firmware, and none is in this
repository. Where the code that speaks the bus actually lives:

| Place | What runs there | Status |
|---|---|---|
| Axis controller `Y4A012000` + `Y4A015000` | The bus slave at address 0: motion, homing, step supervision. Intel **80C196** (first-hand forum report; also an 8088 on the machine side per the 2019 LinuxCNC thread). Code is in EPROMs on the board. | **Not dumped.** Reading the EPROMs (pull, read in a programmer, put back) is the only route; it is invasive and the box stays shut for now (ADR 0001). |
| SPS 2000 PLC `Y4A011000` | The bus slave at address 16: M-codes, tool turret, door, coolant, operator signals. | **Not dumped.** |
| ISA card `Y4A013000` | Turns 2 KB of dual-port RAM into bus traffic. The 2019 thread says an **8088**; doc 31 §5 cites a later report of an **80C196**. The two reports disagree. | **Card is gone** with the old PC. |
| PC software (`FANOT` under DOS for this lathe; WinNC for the PC Mill 50 log) | The whole Fanuc 0-T interpreter and planner, and the message layer it writes into the card's RAM. The 2019 author opened the WinNC package in IDA and Ghidra but posted no findings. | **Not in hand.** |

`firmware/` in this repository is something else: the **STM32F4 capture
bridge** we wrote to listen on `X300`. §6 says what it does with the bus and
how it already fits the leading framing hypothesis.

So "the firmware's RS-485 control" can only be reconstructed from the
outside today. The best outside evidence is WinNC's own message log, which
records exactly what the PC handed to the card and got back.

## 2. The stack, top to bottom

| Layer | What we know | Confidence |
|---|---|---|
| Wiring | `X300` DB9: pin 2 signal ground, pin 3 DATA−, pin 8 DATA+, pin 9 +5 V and pin 5 GND for the bias network. 3-wire half-duplex multidrop, terminated and biased at both ends (330 Ω / 120 Ω / 330 Ω). PC card is master. | Doc |
| Bit level | Probably asynchronous UART framing, possibly **9-bit address-mark** (80C196 serial modes 2/3). | Inferred (doc 31 §5) |
| Bit rate | Not a known number. 80C196 crystal dividers make 187 500 or 375 000 candidates; 9600 is only the PC's COM-port rate. | Unknown |
| Frame header | Destination, source, code, and something else: logged length is payload + 4 outbound and payload + 5 inbound, with no exceptions in 778 messages. Checksum, if any, is not in the log. | Log (lengths), Inferred (fields) |
| Addresses | PC 250, axis controller 0, PLC 16. Nodes never address each other. | Log |
| Codes | Outbound: one ASCII character (`F`, `G`, `S`, `p` …). Inbound: a number 500–567 that WinNC names (`505 AC-S-Command` …). | Log |
| Numbers | Little-endian. Positions and feeds are 32-bit; speeds and parameters 16-bit. | Log |
| Flow control | `504 AC-BuferInc` returns one buffer credit per block the AC consumes; the PC keeps several blocks queued. | Inferred (doc 31 §3) |

## 3. Payload decoding — the new part

Every example below is from the log, in log order. A position or feed is the
32-bit little-endian integer after the bytes shown.

### 3.1 Motion

| Code | Payload layout | Examples | Reading |
|---|---|---|---|
| `G` (71) PC→AC | `blk` `[0x51]` `axis` `pos:i32` | `07 02 9C E1 1D 00` → block 7, axis 2, 1 958 300. `08 51 02 9C E1 1D 00` → block 8, flag `0x51`, axis 2, 1 958 300. `09 51 02 CC C1 21 00` → block 9, flag `0x51`, axis 2, 2 212 300. | A **feed move block**: block number, an optional flag byte, then one axis target as an absolute position. **Inferred.** `0x51` is present on blocks 8 and 9 and absent on block 7; its meaning is unknown. |
| `4` (52) PC→AC | `axis` `pos:i32` | `00 A3 A9 2B 00` → axis 0, 2 861 475 | A **block with no block-number byte**, sent as the first block of every run (85.3 s, 118.5 s, 272.1 s), each time immediately followed by `514 AC-BlockMarker 01`. Plausibly the rapid (G00) start position. **Inferred.** |
| `r` (114) PC→AC | `0xB8` then (`axis` `pos:i32`)… | `B8 02 CC C1 21 00` → axis 2, 2 212 300. `B8 00 A9 A9 2B 00 01 9C 44 10 00` → axis 0, 2 861 481; axis 1, 1 066 140. | **Set or report a position for one or more axes**, sent during the jog/reference phase (12.6 s, 14.2 s). The axis-2 value equals block 9's target, and the axis-0 value is 6 units from the `4` block's target. **Inferred.** |
| `F` (70) PC→AC | `0x5E` `feed:i32` | 50 000, 75 000, 60 000, 0, 38 100 | A **feed rate**. 0 is sent after every program end (with `S` `61` 2000, below), and 38 100 before every run. **Inferred.** |
| `521 AC-Achsrichtung` AC→PC | (`axis` `dir:i8`)… | `02 FF`, `02 00`, `02 01`; `00 FF 01 FF` | **Axis direction report**: −1 (`FF`) moving negative, +1 moving positive, 0 stopped. One or several axis pairs per message. Matches the moves exactly (§3.4). **Log** for the values, **Inferred** for the meaning, which WinNC's name ("axis direction") supports. |

**Units: inferred, and worth checking first.** The two targets of axis 2
differ by exactly **254 000**: the demo program moves one axis by a round
1 inch (or 25.4 mm). That fits a position unit of **0.1 µm** (25.4 mm =
254 000 units). The feed 38 100 then reads naturally as **0.01 mm/min**,
i.e. 381 mm/min = 15 in/min, a round inch-mode feed. The timing agrees
(§3.4): blocks 8→9 cover the 254 000 units in about 4.3 s including
acceleration, against 4.0 s at a steady 381 mm/min.

### 3.2 Spindle and M-functions

| Code | Payload | Examples | Reading |
|---|---|---|---|
| `M` (77) PC→AC | two ASCII characters | `S` `R` (`53 52`), `H` `0` (`48 30`) | **Spindle state to the axis controller.** `SR` is sent with every M3 and `H0` with every M5 and at start-up. German *Spindel rechts* (spindle clockwise) and *Halt*. **Inferred**, but `SR` and M3 always appear in the same 1 ms log tick. |
| `S` (83) PC→PLC | `0x4D` `m:u16` | `4D 03 00`, `4D 05 00`, `4D 1E 00` | **M-function to the PLC**: `M` + 3, 5, 30. Acknowledged by `509 SPS-M-Code` `01 03 00` etc. **Log** (doc 31). |
| `S` (83) PC→AC | `0x61` `0x00` `value:u16` `00 00` | 2000 (idle default), 20 000 (before each run) | A **numbered AC parameter**, probably the spindle speed setpoint. If it is in 0.01 rpm, 20 000 is S200. **Inferred.** |
| `505 AC-S-Command` AC→PC | `00 00 00 00` `v:u16` | 156, 175, 195, 214, 234, 253, 273 | **Measured spindle speed**, every ~0.247 s while the spindle runs. The values are whole multiples of ~19.5 (8 × to 14 ×), which is what counting encoder pulses over a fixed gate produces. The mean, ~210, sits near the S200 reading above. **Inferred.** |

### 3.3 Synchronising M-codes with motion

`p` (112) PC→AC carries one block number. The AC answers with
`515 AC-BlockM. Per` and the **same** number when execution reaches that
block. Only at that moment does the PC send the M-function. Every instance in
the log:

| PC sends `p` | AC answers `515` | Then, in the same tick |
|---|---|---|
| `05` | `05` | `M` `SR` to the AC, `S 4D 03 00` (M3) to the PLC |
| `0B` | `0B` | `M` `H0` to the AC, `S 4D 05 00` (M5) to the PLC |
| `0C` | `0C` | `S 4D 1E 00` (M30) to the PLC, then `S 61` 2000 and `F` 0 to the AC |

So **the PC arms a breakpoint on a block, the AC reports reaching it, and the
PC then performs the M-function.** Block execution itself is reported with
`514 AC-BlockMarker` (1, 2, 3, 4, 6, 7, 8, 9, 10, with `00` between some
blocks). Block 5 never gets a `514`; it is the one the `p 05` breakpoint
covers. **Log** for the sequence, **Inferred** for the design.

### 3.4 One program run, end to end (first run, 85–116 s)

| t (s) | Message | Reading |
|---|---|---|
| 85.345 | PC→AC `4` axis 0 → 2 861 475 | First block |
| 85.367 | AC→PC `514` 01 | Block 1 running |
| 86.026 | PC→AC `S 61` 20 000 | Spindle setpoint |
| 86.589 | PC→AC `F` 38 100 | Feed |
| 87.583 | PC→AC `p` 05 | Breakpoint at block 5 |
| 87.592 | AC→PC `515` 05; PC→AC `M SR`; PC→PLC M3 | Spindle on |
| 87.773 … | AC→PC `505` every 0.247 s, 156–273 | Spindle speed reports |
| 94.671 | PC→AC `G` blk 7, axis 2 → 1 958 300 | Feed move |
| 94.898 | AC→PC `521` axis 2 −1 | Axis 2 moving negative |
| 103.124 | AC→PC `521` axis 2 0 | Stopped |
| 104.831 / 105.478 | PC→AC `G` blk 8, then blk 9 → 2 212 300 | Back by 254 000 |
| 106.132 | AC→PC `521` axis 2 +1 | Moving positive |
| 110.444 | AC→PC `521` axis 2 0 | Stopped |
| 111.035 | PC→AC `p` 0B, `M H0`; 112.257 `515` 0B, PLC M5 | Spindle off |
| 115.502 | PC→AC `p` 0C; 115.512 `515` 0C, PLC M30 | Program end |
| 115.525 | PC→AC `S 61` 2000, `F` 0 | Back to idle defaults |

The second and third runs (118.5 s, 272.1 s) repeat the same messages, but
the PC sends blocks 7, 8 and 9 together within 15 ms instead of one at a time,
so they wait in the AC's buffer and the `521` reports trail them by seconds.

### 3.5 Start-up configuration (`1`, 54 bytes)

`47 E1 7A 14` ×3, `00 80 0C 00` ×3, `00 00 00 00`, `0B B6 60 0B`,
`7C 86 5D 01`, `FA 10`, `0A 00`, `C2 02 01 03`, `58 59 5A 49` ("XYZI"),
`88 13`.

What can be said: three per-axis 32-bit values of exactly **0.08 × 2³²**,
three of **12.5 × 2¹⁶**, one of **2³² / 22.5**, then 4346, 10, four small
bytes, the axis letters, and 5000. The 4346 and 5000 are also sent alone as
codes `3` and `6`. These look like scaling factors (steps to units, a
fixed-point ratio), but which is which is **unknown**. Under DOS FANOT on the
lathe this message will carry two axes ("XZ") and lathe constants.

## 4. What this means for driving the lathe

Taken together, the axis controller is **a block executor, not a step
streamer**. The PC sends absolute targets per axis in 0.1 µm (inferred) with a
feed, queued under credit flow control, and handles M-functions itself by
arming block breakpoints. That is good news for any future `emco-485` dialect
(`sender/INTERFACE.md`): it would generate blocks, not step pulses.

Three cautions:

- The log is a **mill under WinNC**. The lathe ran DOS FANOT v2.0 (1993). The
  addresses and length rule are the likeliest to carry over; the code letters
  and the config message may not.
- Nobody knows the bit rate, the frame header or a checksum, so nothing here
  can be put on the wire yet.
- `0x51` in `G`, the `0xB8` and `0x5E` lead bytes, and the `1` constants are
  unexplained.

## 5. What would settle the open questions

In order of value per risk:

1. **Passive capture of the idle heartbeat** on `X300` with the cabinet
   powered and no PC (doc 30 rung 2). The reported "00s every 58–59 s" would
   give the bit width and the framing without a master.
2. **Get the raw log through `tools/winnc-485-log.py`** to confirm the bytes
   in §3 (see the provenance note in §7).
3. **Ask the 2019 log's author** for wire captures, or for whatever their IDA
   and Ghidra work on WinNC found.
4. **Dump the EPROMs** on the axis controller and PLC. That needs the box
   opened and is outside the current non-invasive decision; it would answer
   everything.

## 6. How our capture bridge handles the bus

From `firmware/rs485-bridge/src/main.rs` and `src/board/f407_discovery.rs`:

| Aspect | What the code does |
|---|---|
| Pins | USART2: RX `PA3`, TX `PA2`; driver enable `PA1`. All marked provisional. |
| Default build | `listen-only`: the transmit task is compiled out, the USART is receive-only, and DE is an input with a pull-down. |
| Line settings | 9600, 8 data bits, no parity, 1 stop bit, fixed at compile time (`DEFAULT_BAUD`). |
| Receive | One wake per byte, timestamped in microseconds, with the UART's framing, parity, noise and overrun flags kept per byte. |
| Transmit (non-default build) | Raises DE, waits one character time, sends, flushes, waits one more character time, drops DE, and records each byte as ours. |

**The bridge's 8N1 setting already detects 9-bit framing.** In a 9-bit
address-mark frame the ninth bit sits where an 8N1 receiver expects the stop
bit. An address byte (ninth bit 1) reads clean; every data byte (ninth bit 0)
reads with a framing error. So at the right bit rate, a burst whose **first
byte is clean and whose remaining bytes all carry `FRAMING`** is the signature
of 9-bit addressing, and the bridge records exactly that per byte. The
limitation is the rate: it is a compile-time constant, so a sweep across
187 500, 375 000 and the standard rates means one rebuild per rate. Both
candidates divide the 42 MHz APB1 clock exactly (by 224 and 112), so the
STM32 can produce them.

## 7. Provenance of the bytes in §3

This environment cannot download the forum attachment directly, so the
payloads in §3 were read through a web-page reader rather than from the raw
file. They are consistent with everything doc 31 recorded from the raw file:
every length is payload + 4 or + 5, and each example doc 31 §3 quotes
(`5E 50 C3 00 00`, `07 02 9C E1 1D 00`, `B8 02 CC C1 21 00`,
`00 A3 A9 2B 00`, `01 05 00`, `02 FF` …) appears unchanged. Even so, before
anyone relies on a specific byte, rerun:

```sh
python3 tools/winnc-485-log.py 485tr-1.txt
WINNC_485_LOG=$PWD/485tr-1.txt python3 tools/test_winnc_485_log.py
```

## 8. Findings-log entry, drafted for doc 30 §8

> ### 2026-12-14 — Payload semantics of WinNC's RS-485 log
> - **Who:** Claude
> - **Rung:** 1 (archaeology: a public artefact, not this machine)
> - **Setup:** `485tr-1.txt` (PC Mill 50, WinNC, AC88); bytes read through a
>   web reader, cross-checked against doc 31's table
> - **Did:** decoded the motion, spindle and synchronisation payloads and
>   followed one program run end to end (doc 32 §3)
> - **Observed:** `G` = block number, optional `0x51`, axis, int32 target;
>   two axis-2 targets differ by exactly 254 000; `521` reports per-axis
>   direction −1/0/+1 matching the moves; `p` N is answered by `515` N, and
>   the M-function follows in the same tick; `M` carries `SR` with M3 and
>   `H0` with M5; `505` values are whole multiples of ~19.5
> - **Interpretation:** the AC is a queued block executor; positions likely
>   0.1 µm, feeds 0.01 mm/min; M-functions are synchronised by block
>   breakpoints; `505` is measured spindle speed. No EMCO firmware dump
>   exists publicly
> - **Promotions:** none to §2.1 (nothing seen on this machine)
> - **Next:** passive idle-heartbeat capture on `X300`; confirm §3's bytes
>   with `tools/winnc-485-log.py` on the raw file
