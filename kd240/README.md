# kd240 — the sender as a Linux service on the AMD Kria KD240

A Rust service for the KD240 drives starter kit (K24 SOM, Zynq UltraScale+,
Cortex-A53 under Kria Ubuntu). It serves the operator UI over Ethernet and
gives the shop a permanently attached, listen-only RS-485 capture of the
lathe's `X300` bus.

> **Nothing here moves the real lathe.** The RS-485 protocol is unknown and is
> not G-code ([`docs/30-serial-protocol.md`](../docs/30-serial-protocol.md),
> [`docs/35-rs485-lessons-learned.md`](../docs/35-rs485-lessons-learned.md)).
> The machine this service drives is `sender/core`'s `VirtualMachine`. **No
> code path transmits on the machine bus:** the RS-485 tty is opened read-only.
> Abort is advisory. The stop is the cabinet's EMERGENCY-OFF and mains switch,
> with a person at the machine. Never run it unattended or remotely.

```
  browser (shop LAN) ──HTTP + SSE──►  emco-kd240 on the KD240's A53
                                       │
                                       ├─ machine pump: sender/core Session ⇄ VirtualMachine (10 ms tick)
                                       │     the Dialect seam is where a recovered emco-485 dialect lands
                                       │
                                       └─ capture: RS-485 tty, O_RDONLY ──► bridge-core records ──► captures/*.bin
                                                                                  (tools/emco-capture.py --replay)
```

## What it does

| Part | What | Source |
|---|---|---|
| Machine pump | `Session` against `VirtualMachine`, pumped on a thread as the browser sender's rAF loop does. Commands are the `sender/INTERFACE.md` `Command`s. | `src/machine.rs` |
| Programs | G-code stored as `<data>/programs/<name>.nc`. Loading parses with `sender/core`'s parser and returns diagnostics and the backplot. A program with errors is refused (422). | `src/store.rs`, `src/api.rs` |
| Capture | The KD240's RS-485 port, read-only, at a bit rate and framing from doc 30 §7's sweep. The output is `emco-bridge-core`'s record stream, byte for byte, so `tools/emco-capture.py --replay` decodes it unchanged. UART framing and parity errors arrive in-band (`PARMRK`) and become the records' flags. | `src/capture.rs`, `src/parmrk.rs` |
| UI | Program pane, toolpath (sender/web's renderer ported), DRO with the simulator's true position, controls, training faults, capture panel, log. RxJS streams, plain ES modules, no build step, embedded in the binary. | `ui/` |
| emco_lathe screen | The LinuxCNC simulator's emco_lathe screen ported to egui on wasm32, at `/egui/`: reference gate, belt and spindle limits, the proving ladder, the touch-off wizard. Embedded when built (below). | `web/` |

### What the capture is and is not

* **Is:** proof of "the bus is silent without a master" (a real finding, doc
  30 §4 rung 2), byte values, and *where* the UART flagged framing or parity
  errors. It is safe to leave attached, because it cannot transmit.
* **Is not:** a timing instrument. Timestamps are host `read()` times: bytes
  from one read share one timestamp, so `emco-capture.py` shows `gaps(us)
  0,0,…` and its baud estimate from gaps is meaningless here. Every `STATUS`
  record says `HOST read() timestamps, not wire`, so a transcript cannot be
  mistaken for a bridge one. Don't quote timing from it in doc 30 §8. Use
  the bridge (`firmware/`) or a logic analyser for timing.
* "Listen-only" here is a software property: the tty has no write handle.
  On Linux a UART asserts its RS-485 transceiver's driver-enable only while
  transmitting, but **check on the board** that the KD240's transceiver DE
  stays low with this service capturing (meter DE, or watch the bus with an
  analyser while it runs) before attaching it to `X300`.

## Wiring to X300 (from doc 30 §1.2 and §7; meter first)

* KD240 RS-485 A/D+ → `X300` pin 8, B/D− → pin 3, signal ground → pin 2.
  **Nothing on pin 9** (+5 V for the machine's own bias network).
* **No terminator.** The bus is already terminated and biased at both ends.
  If the KD240's RS-485 port has a termination jumper or resistor, it must
  be off.
* Label the cable "RS-485 ONLY — NOT RS-232".

Which tty the KD240's RS-485 port is (`/dev/ttyPS1`, a PL UART such as
`/dev/ttyUL*`, …) depends on the board's device tree and the loaded PL
design. Find it on the board and pass it with `--rs485`. It hasn't been
checked yet.

## Build

```sh
cd kd240
cargo test                       # 19 tests: unit, the API through the router, and a capture over a pty
                                 #   decoded by tools/emco-capture.py (needs python3; skipped without)
(cd ui && node --test test/)     # 9 tests: the RxJS stream logic and plot math (Node ≥ 18, no npm)
(cd web && cargo test)           # 69 tests: the emco_lathe rules (25 ported from Python) and the egui screen
web/build.sh && cargo build      # optional: build the egui screen, then embed it at /egui/

# For the KD240 (aarch64; needs aarch64-linux-gnu-gcc, glibc ≤ 2.34 required)
rustup target add aarch64-unknown-linux-gnu
CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
  cargo build --release --target aarch64-unknown-linux-gnu
```

## Run

```sh
# On a laptop, against the virtual machine only:
head -c 24 /dev/urandom | base64 > token
cargo run -- --listen 127.0.0.1:8240 --data ./data --token-file token
# open http://127.0.0.1:8240/, paste the token in the header

# On the KD240, with the capture:
emco-kd240 --listen 0.0.0.0:8080 --data /var/lib/emco-kd240 \
           --token-file /etc/emco-kd240/token --rs485 /dev/ttyPS1
```

On the NixOS card the service is `services.emco-kd240` (`nix/service.nix`),
already enabled. On another Linux (Kria Ubuntu), `emco-kd240.service` is a
systemd unit for the board: copy the binary to
`/usr/local/bin` and the unit to `/etc/systemd/system`, create a system user
`emco` and the token file `/etc/emco-kd240/token` (readable by it), then
`systemctl enable --now emco-kd240`. The unit gives the service read access
to `ttyS`, `ttyPS` (Zynq PS UART) and `ttyUL` (AXI UART Lite) devices only.
Those device-class names have not been checked on the board yet.

Reads are open. Every change (`POST`, `PUT`, `DELETE`) needs `Authorization:
Bearer <token>`. `--no-auth` exists for a closed bench network. The token
keeps a passer-by on the shop LAN from changing things. It does not make
remote operation acceptable.

### On the payloads (`--mesh`)

With `--mesh ROUTER` the pump's transport is `MeshTransport`
(`src/mesh.rs`) instead of the virtual machine: the UI drives the lathe's
**process model** payload (`cnc/process`) and shows the **physical model**'s
control modules (`cnc/physical`), both on `mw-posix-node`, over Zenoh
through ROUTER. The UI, SSE and the egui screen are unchanged.

```sh
emco-kd240 --listen 0.0.0.0:8080 --data /var/lib/emco-kd240 --token-file token \
           --mesh tcp/127.0.0.1:7447 --mesh-process <16 hex> --mesh-unit <16 hex> --mesh-belt 2
```

Home is the process model's reference, Run runs the loaded program with
the belt given here (the UI has no belt control), Hold, Resume and Abort
are the process model's. Jog, MDI, touch-off, single block, dry run and the
training faults are refused with an alarm: the process model has none of
them yet. Until the process model's state (a heartbeat every second) is
heard, the run state is `disconnected`, and nothing that starts motion is
sent; a unit silent for 3 s is an alarm. The process model is assigned the
configured unit whenever it names another and is not busy. On the NixOS
card this is `services.emco-kd240.mesh` (`nix/mesh.nix`), off by default.

## The SD card (NixOS), and updates over the network

`nix/configuration.nix` is the board's whole system: NixOS 25.11 on the SD
card, this service, SSH and mDNS. After the first card, every update goes
over Ethernet with `nixos-rebuild`. There's no reflashing, and each update
is a new boot generation you can roll back to.

```sh
cd kd240
just image                 # result-sd/sd-image/emco-kd240-*.img.zst
just flash /dev/sdX        # whole card; asks before writing
# card into the KD240, Ethernet plugged in, power on; then from the laptop:
ssh admin@kd240.local      # your key from nix/authorized_keys
just token                 # the web UI's bearer token, made on the board
just deploy                # after changing anything: build here, switch the board
```

**What's on the card.** Partition 1 is FAT, labelled `KD240BOOT` and
marked bootable, and holds only `boot.scr`. Partition 2 is the ext4 root,
with `/boot/extlinux/extlinux.conf` and a kernel, initrd and device tree per
generation (the last five). It grows to fill the card on first boot. The
kernel is mainline 6.18 LTS from the NixOS binary cache, with
`xilinx/zynqmp-smk-k24-revA-sck-kd-g-revA.dtb` (U-Boot reports
`board_name=SMK-K24-XCL2G`). 6.12, the release's default, has no KD240
device tree. The console is `ttyPS1` at 115200 on the board's USB-UART,
channel 1 of the "Xilinx KD Carrier Card" FT4232H
(`/dev/serial/by-id/usb-Xilinx_KD_Carrier_Card_*-if01-port0`).

**Boot chain (checked on the board).** The K24 SOM always boots from its
QSPI first. AMD's factory boot firmware (here U-Boot 2025.01, Nov 2025)
lives there, and the card doesn't touch it or its saved environment. That
U-Boot finds the card through the KD240's USB card reader (`usb 0`) and
runs the first boot method on its bootable partition. Its extlinux can't
boot NixOS directly, because it loads the initrd at `0x02100000`, inside the
~62 MB arm64 kernel loaded at `0x200000` ("RD image overlaps OS image"). So
`boot.scr` moves `ramdisk_addr_r` to `0x18000000` and then runs
`sysboot` on the root partition's extlinux menu, the one `nixos-rebuild`
maintains. In the initrd, the USB root needs `gpio-zynq` (the I²C bus's
recovery pins), `i2c-cadence`, and `gpio-pca9570` (the SLG7XL45106 reset
chip that releases the USB PHY, hub, SD and Ethernet resets). Without them
the USB controller defers for ever.

**RS-485.** PS UART0, `/dev/ttyPS0`. The device tree runs it in RS-485
mode with the transceiver's DE on `rts-gpios`, so Linux drives DE only
while transmitting. The service opens it read-only and captures only when
started from the UI.

**Updates.** `just deploy` runs `nixos-rebuild switch --flake
..#nixosConfigurations.kd240 --target-host admin@kd240.local --sudo`. The
system is built on the laptop (aarch64 under qemu, mostly fetched from the
binary cache), copied to the board over SSH, activated, and its boot entry
is written to `/boot`. To undo a bad update, run `nixos-rebuild switch
--rollback` over SSH, or pick an older entry at the U-Boot prompt on the
serial console. `just build-only` installs the new system to take effect
at the next boot. The board runs a weekly `nix-collect-garbage`, and the
boot menu keeps the last five generations.

**Access.** SSH accepts keys only. `admin` gets passwordless sudo, because
the deploy activates with no terminal to type into, so the SSH key is the
credential. `nix/authorized_keys` must list at least one key or the build
stops. With none, the only way back in would be to reflash. Add a second
person's key there and deploy. The web UI's token is made on the board at
first start, so it's in neither the image nor the repository.

**Building on x86-64** needs qemu-user binfmt (Ubuntu: `qemu-user-static`)
and `extra-platforms = aarch64-linux` in the Nix daemon's config
(`/etc/nix/nix.custom.conf` with Determinate Nix), then a daemon restart.

**On the board (2026-11-14):** the KD240 boots NixOS unaided from the
card. It goes through the factory QSPI U-Boot to `boot.scr`, then the root
partition's extlinux menu, then this kernel and initrd, and the root mounts
behind the USB5744 hub. It gets `192.168.1.134` by DHCP on `end0`,
answers SSH as `admin`, and serves the web UI on port 8080, with the
capture on `/dev/ttyPS0`. `nixos-rebuild switch --target-host
admin@192.168.1.134 --sudo` has deployed a configuration change to it
(generation 3). Things that were each found on the board, with what fixed
them: the initrd/kernel address clash (`boot.scr`), the missing
`gpio-zynq`/`gpio-pca9570` in the initrd, the kernel's missing
`CONFIG_USB_ONBOARD_DEV_USB5744`, and avahi's stale PID file on restart.

The card in the board was converted in place over serial and SSH, not
rewritten. An image written fresh from this configuration (`just image`)
is built but hasn't been booted yet.

The kernel is the only part not in the binary cache. It's cross-compiled on
an x86-64 Linux host in about 20 minutes, the first time only, so deploy
from such a host. `kd240.local` needs an mDNS resolver on the deploying
machine. Without one, give the address: `just deploy admin@192.168.1.134`.

## API

| Route | |
|---|---|
| `GET /` | the UI |
| `GET /egui/` | the emco_lathe screen (egui), when built in; otherwise a page saying how |
| `GET /api/profile` | the `MachineProfile` |
| `GET /api/state` | `{ session: SessionState, sim: Dro, transport: "virtual" }`; with `--mesh`, `{ session, transport: "mesh", mesh: { process, unit, belt, processState } }` |
| `GET /api/events` | SSE: `state` (snapshots), `core` (the session's `Event`s), `lagged` (n missed) |
| `GET /api/programs`, `GET/PUT/DELETE /api/programs/{name}` | stored programs (names `[A-Za-z0-9._-]`, ≤ 64, ≤ 1 MiB) |
| `POST /api/programs/{name}/load` | parse and load: `{ name, lines, diagnostics, errors, backplot }`. 422 with errors, 409 while running |
| `GET /api/program` | the loaded program |
| `POST /api/command` | a `Command` (`{"kind":"run"}`, `{"kind":"jog","axis":"x","deltaMm":1,"feedMmMin":200}`, …) |
| `POST /api/sim/fault` | `{"kind": "estop" \| "limit_x" \| "limit_z" \| "turret_jam"}` |
| `GET /api/capture`, `POST /api/capture/start` `{baud, framing}`, `POST /api/capture/stop` | the capture. The port comes from `--rs485` only |
| `GET /api/captures`, `GET /api/captures/{name}` | capture files (download) |

## The emco_lathe screen at `/egui/`

`web/` is the LinuxCNC simulator's emco_lathe screen
(`linuxcnc/sim/emco-pcturn50/qtvcp/screens/emco_lathe/`) as a Rust egui app
compiled to WebAssembly. It enforces the same routines, and makes the same
decisions in the same words, because those decisions are a port:

* `web/rules` (`emco-rules`): `emco_rules.py`, line for line. Reference
  gate, belt ranges and spindle clamp, threading above 400 rpm, the
  preflight (the proving ladder's first rung), touch-off, proven programs.
  Pure Rust with no I/O and no clock. Its tests are the Python's 25,
  ported one for one, and `web/rules/diff_against_python.py` checks the two
  against each other on random programs (20,000 queries per run, no
  differences). `src/screen.rs` holds the handler's own decisions: the
  wizard's steps, cycle start, when a run proves a program, and the
  spindle watch.
* `web/app` (`emco-egui`): the screen. It talks to the machine through
  `MachineLink` (`src/link.rs`), shaped like LinuxCNC's status, command and
  error channels, so the LinuxCNC step in doc 65 (S4) swaps the link, not
  the screen. `src/kd240.rs` is the one link, this service's API.

```sh
web/build.sh       # wasm32 build + wasm-bindgen 0.2.129 (from nix if needed) + wasm-opt; checks it instantiates
cargo build        # build.rs embeds web/dist/ when it is there; open http://…/egui/
```

**Why it is embedded only when built.** The service must keep building with
plain `cargo build` and no wasm toolchain (the board image does exactly
that). So `build.rs` embeds `web/dist/` (or `$EMCO_EGUI_DIST`) when its
three files are present. Otherwise it prints a cargo warning, and `/egui/`
answers 503 with how to build it. `web/dist/` is build output and is not
committed. In Nix, `nix build .#kd240-egui` builds the screen and
`.#emco-kd240` builds the service with it embedded
(`nix/egui.nix`, `nix/wasm-bindgen-cli.nix`). The board's
`nixosConfiguration` is built from nixos-25.11, whose newest
wasm-bindgen-cli (0.2.108) is older than the 0.2.129 the crate pins, so the
flake builds the screen on unstable for the deploy host and hands it to the
board's configuration (`specialArgs.kd240Egui`); wasm32 output is the same
on every platform.

**What the virtual machine cannot do, and the screen says so:** it has no
feed override, so an unproven program's first run is single block at the
programmed feed, not 25%. It has no tool table, so §9.2's tool X/Z steps are
greyed out (a G10 L10 would be silently ignored). Work Z0 (§9.1) works,
through `setWorkOffset`. It has no continuous jog, only increments, and no
E-stop flag: an `ESTOP` alarm counts as E-stop until Abort resets the
machine. Proven programs are remembered per browser (`localStorage`), not in
`~/.config`.

## Bring-up

[`BRINGUP.md`](BRINGUP.md) lists the steps from a fresh card to a board
running the payloads: flash, claim and trust, the payloads, the `ui` and
`fleetInterlock` options, the sim bench test, cyclictest, the RS-485 DE
and GPIO inputs, and the uplink certificate. `scripts/bringup.sh` runs
them. Each step only checks unless you pass `--apply`. Things for the
KD240 itself that the repository doesn't provide yet:

* The nodes haven't been claimed on the board yet. The claim link (a
  drained PTY per node, `scripts/claim.sh`) is on: middleware's main,
  which the lathe tracks, opens a PTY as a serial port in posix-node and
  mwctl.
* `driver = "sim"` needs a node binary with the simulator registered
  (`cnc/sim`): middleware's main has no `sim` driver of its own.
* The uplink to the cloud mesh (`services.emco-mesh.uplink`, a second
  zenohd over mTLS, with `emco-mesh-enroll` for its certificate) is off
  until the mesh router is deployed and the board is enrolled (BRINGUP.md
  step 8).
* Over the LAN (`services.emco-mesh.lan`, on by default) each node
  listens on TCP 7448 (unit) or 7449 (process), answers Zenoh scouting
  and announces `_mw-node._tcp`, so middleware's `just lan` lists them.
  Over Zenoh they serve the read-only `sys/info`, `sys/log` and
  `sys/manifest`, plus `sys/trust/propose`, which queues a claim key that
  is pinned only once root on the board accepts it. Any LAN host can publish to the payloads' downlinks
  (`app/unit/**`, `app/proc/**`), which aren't authenticated; turn
  `lan.enable` off on a network you don't control.
* The physical payload's binding names the simulator's points, so it
  binds only with `driver = "sim"`.
* `mw-posix-node` has no access to `/dev/gpiochip*`, and no input pin map
  exists.
* `fleetInterlock` does nothing on the default `kd240` configuration,
  which has no fleet agent.

## Not done yet

* **On hardware:** the service runs on the KD240 under NixOS (both UIs,
  the PREEMPT_RT kernel; doc 65 §3). Still to check there: the RS-485 tty
  and its DE behaviour, and a capture at `X300` (doc 30 §7 metering first).
* **The UIs in a browser:** `/egui/` has rendered from the board in
  headless Chromium 156 (WebGL2 via SwiftShader, 2026-11-15): connected over
  SSE, live DRO, the belt question at machine-on and the "Home All first"
  gate, read only. Not yet exercised: commands with a token, a desktop GPU,
  and a phone or tablet browser. The RxJS UI at `/` is tested under Node
  only.
* **The R5F, evaluated later:** the useful job for the KD240's Cortex-R5F is
  the timing this capture lacks. It would timestamp each byte in hardware
  from the UART interrupt, with direction and error flags, and hand the
  bridge-core records to Linux (RPMsg). That's the STM32 bridge's job done
  on the board, and `emco-bridge-core` is `no_std` with no dependencies, so
  the record code ports as is.
* **A real transport:** only once a recovered `emco-485` dialect exists
  behind `sender/core`'s `Dialect` seam, decided in the ADR, not before.
