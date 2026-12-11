# EMCO PC Turn 50 — MakeICT

Documentation, control software and a training simulator for MakeICT's **EMCO PC TURN 50**
benchtop CNC lathe.

![The machine](docs/img/machine-front-view.jpg)

## What this machine is

An EMCO PC TURN 50: a small Austrian CNC lathe from the 1990s (EMCO Maier Ges.m.b.H., A-5400
Hallein), in two parts — the lathe itself, and a separate red control cabinet with a **DB9 serial
port** and a mains inlet.

It was sold to be driven by a DOS PC running EMCO's Fanuc-0T control emulation, connected to the
control box by **RS-485 through a proprietary memory-mapped ISA card**. **That DOS host, and the
card, are gone.** The paper binders on the shelf describe a system nobody can run, which is why
they are no longer enough on their own. This repository is the replacement.

## Read this first: the serial port is not a LinuxCNC port

The single most important thing to understand, and the reason this project is shaped the way it is:

> **LinuxCNC cannot drive this lathe over the serial port.**

Two independent reasons, either of which alone is fatal:

1. **That DB9 is not a serial port.** It is control-box connector `X300`, carrying a **differential
   RS-485 bus** (pin 2 GND, pin 3 DATA−, pin 8 DATA+). Plugging an RS-232 adapter into it is
   electrically wrong and risks damage. The DOS PC reached it through a proprietary EMCO ISA card
   that was **memory-mapped**, not a UART — so there was never a byte-stream protocol to speak in
   the first place.
2. **The red box is not a motor amplifier.** It contains a complete CNC control — axis-controller
   board `Y4A012000` — with its own interpreter and motion planner. LinuxCNC is itself a motion
   controller: it closes a loop roughly a thousand times a second and emits step pulses. It has no
   way to hand coordinated motion to somebody else's black box, and was never designed to.

The machine's step/direction signals do exist, on a 16-pin ribbon header called `X104` inside the
box. That, not the DB9, is where a LinuxCNC retrofit would tap in — see
[`docs/60-retrofit-design.md`](docs/60-retrofit-design.md).

So the split here is:

| Job | What does it |
| --- | --- |
| Driving the actual lathe | The browser G-code sender in [`sender/`](sender/), over RS-232 |
| Learning, and preparing programs | The LinuxCNC simulator in [`linuxcnc/sim/`](linuxcnc/sim/) |
| Future option, or if the control dies | The retrofit design in [`docs/60-retrofit-design.md`](docs/60-retrofit-design.md) |

The full reasoning is recorded in [`docs/adr/0001-serial-vs-retrofit.md`](docs/adr/0001-serial-vs-retrofit.md).

## Where to start

**I want to use the lathe.** → [`docs/40-operator-guide.md`](docs/40-operator-guide.md)

**I have never run a CNC lathe.** → [`docs/70-simulator.md`](docs/70-simulator.md), then come back.
Learn on the simulator first. It is free to crash.

**I want to understand how it works.** → [`docs/00-overview.md`](docs/00-overview.md) →
[`docs/20-control-architecture.md`](docs/20-control-architecture.md)

**I am working on the serial protocol.** → [`docs/30-serial-protocol.md`](docs/30-serial-protocol.md)
and [`tools/README.md`](tools/README.md). Read the safety rules before you plug anything in. The
capture instrument doc 30 asks for is [`firmware/README.md`](firmware/README.md).

**Something is broken.** → [`docs/80-maintenance.md`](docs/80-maintenance.md)

## Layout

```
docs/          the documentation set; start at 00-overview.md
sender/        browser G-code sender — Rust/WASM core + TypeScript UI + a Python CLI fallback
firmware/      the USB↔RS-485 capture bridge: an STM32F4 built to answer docs/30
linuxcnc/      simulator config, and a config for the future retrofit option
sim/           containerised LinuxCNC — `docker compose -f sim/compose.yml up`
tools/         serial discovery and testing tools, and the middleware deploy scripts
cnc/           the lathe as S88 models on middleware: the payloads, the simulator, the lathe's node
kd240/         the Kria KD240 controller: its service, fleet tools and NixOS image
justfile       build, check, and deploy the payloads to a node with mwctl (below)
gcode/         example programs, including the tutorial part used by the operator guide
reference/     the original 301 reference photographs (not in git — see docs/90-photo-index.md)
```

## Quick start

```sh
# Development shell with Rust, wasm-pack, Node, Python+pyserial, socat, ImageMagick
nix develop

# The simulator, in a browser at http://localhost:8080
docker compose -f sim/compose.yml up

# The sender, in a browser — pick "Simulated machine" to try it with no hardware
cd sender/web && npm ci && npm run dev
```

![The browser sender, running a program against the simulated machine](docs/img/sender-ui-running.jpg)

The sender needs **Chrome or Edge** — it uses the Web Serial API, which Firefox and Safari do not
implement. Reaching the real machine would additionally need a **USB-RS485** adapter; a USB-RS232
cable is the wrong electrical standard for this port.

## Deploying to a node

The lathe's control logic is two WASM payloads on
[middleware](https://github.com/jvishnefske/middleware) nodes ([`cnc/README.md`](cnc/README.md)):
the **physical** model on the unit's node and the **process** model on a node of its own. The
root `justfile` builds them and puts them on a node with middleware's `mwctl`, over a serial port
or over the LAN. Run it inside `nix develop`, which has `just` and an `mwctl` built from the
middleware commit this repository pins:

```sh
nix develop
just build                                  # cnc_physical.wasm, cnc_process.wasm, emco-lathe-node
just check                                  # fmt, clippy -D warnings, tests; `just check deploy` is the deploy self-test

just deploy usb                             # list the serial ports (sends nothing)
just deploy usb /dev/ttyUSB1                # ask that node who it is: info, trust, manifest
just deploy usb /dev/ttyUSB1 physical       # install the payload and its binding; NOTHING STARTS
just deploy usb /dev/ttyUSB1 physical start # ... and start it (asks for the node id back)

just deploy lan                             # list the nodes on the LAN (mwctl scout)
just deploy lan 00000000e3c0a001            # ask that node who it is
just deploy lan 00000000e3c0a002 process    # install, signed; nothing starts
just deploy lan 00000000e3c0a002 process start
```

| | `usb` | `lan` |
|---|---|---|
| reaches the node by | `mwctl --port <port>`: a USB-UART cable to the node's local serial port, or the PTY `kd240/scripts/claim.sh` opens onto a KD240 node's claim link | `mwctl --zenoh <endpoint> --node <id>`: the node's own listener (`tcp/kd240.local:7448` the unit, `:7449` the process node) or a router; `EMCO_ZENOH` names it, else the address `mwctl scout` lists for the node |
| signing | an unclaimed node takes an unsigned install (trust on first use); a claimed one needs the signer | every install, binding and start is signed; mwctl refuses to send one unsigned |
| a claim | here: `mwctl --port <port> trust claim` pins your signer's key | never: a claim does not pass the mesh |

**A board plugged into another machine.** `just deploy usb` sees only this computer's serial
ports. A microcontroller board on the KD240's USB is reached either through the KD240, over the
LAN (`EMCO_ZENOH=tcp/<kd240>:7447 just deploy lan <the board's node id>`, when the node or gateway
there bridges it), or by carrying its serial port here over SSH with socat and naming that PTY as
the port; `tools/mw-deploy.sh` has both commands. Neither has been run against hardware. Asking is
always safe: `just deploy lan <node>` with no payload only reads `info` and the manifest.

**Starting is a separate, confirmed act.** Without `start` the recipe stores the image and the
binding and the payload stays stopped. With `start` it first shows what the node says it is, then
asks for the node's 16-digit id to be typed back (`EMCO_DEPLOY_CONFIRM=<node id>` where there is no
terminal), and sends nothing if the answer is anything else. A started physical model on a driver
with outputs, or a process model assigned such a unit, can command motion, the spindle and the
turret; the rules under [Safety](#safety) apply to it as to any other way of running the machine.
Today no driver here has outputs to a real machine: `sim` is software and `kd240` reads inputs only.

**The signer and its key.** mwctl signs with the key `MW_SIGNER` names (`pkcs11:<LABEL>`, a key in
a smart card, TPM or HSM; or the path of a 32-byte key file made by `mwctl key new <file>`), else
`signer` in `~/.config/mwctl/config.toml`; `mwctl signer` prints the one in effect. The key is the
owner's and lives outside this repository: nothing here reads, generates or stores one, and none
is ever committed. A node trusts the key it was claimed with and refuses everything else.

**The tool is named once.** The justfile's `mwctl` variable is the program every deploy runs
(`MWCTL=<path>` overrides it for one run). middleware is folding `mwctl` and its other tools into
one binary, `mw`, which keeps answering to the name `mwctl`; when that lands, that variable and
`nix/mwctl.nix` are the two places that change.

**Trying it with no board and no machine.** `emco-lathe-node` is middleware's Linux node with the
simulated PC Turn 50 registered as the driver `sim`. `just check deploy` starts two of them on this
computer with a Zenoh router on loopback and a PTY pair standing in for the USB cable, runs the
recipes above against them, and checks that each payload ends up running and publishing
(`tools/deploy-selftest.sh` lists what that does and does not cover). Nothing real moves.

The KD240's card image and its system updates are separate: [`kd240/justfile`](kd240/justfile)
and [`kd240/BRINGUP.md`](kd240/BRINGUP.md).

### Moving the middleware pin

Everything here builds against **one commit** of middleware's `main`, currently
`5151cbc7b2f82bb98667b7582066f86cfc04b98f` (2026-12-11; payload ABI v10). It is named in
`flake.nix` and `flake.lock`, in the `rev = "…"` of every middleware dependency in
`cnc/Cargo.toml`, `kd240/Cargo.toml` and `kd240/fleet/Cargo.toml`, in five `Cargo.lock` files, and
by hash in `nix/middleware-pin.nix`. To move it:

1. Replace the commit in `flake.nix` and the three `Cargo.toml` files.
2. `nix flake update middleware`.
3. `cargo update -p middleware` in `cnc/`, `kd240/`, `kd240/fleet/`, `kd240/web/` and `sender/core/`.
4. Put `flake.lock`'s new `narHash` for middleware in `nix/middleware-pin.nix`, keyed by
   `middleware-<the version in middleware's Cargo.toml>`.
5. `just check` — `just check pin` alone says which place still names another commit.

## Status, honestly

This documentation was reconstructed from photographs of the machine and its binders, plus the
EMCO and LinuxCNC community record. It has **not** all been confirmed against the machine.

- Most specifications are now **documented** — they were recovered from EMCO's own manuals and
  schematics, photographed page by page. Those carry a source tag ([PLATE], [SCHEM], [MANUAL]) in
  [`docs/10-machine-reference.md`](docs/10-machine-reference.md). They have not been re-measured at
  the machine.
- Anything still tagged **UNVERIFIED** needs somebody with a rule and a meter. The machine's serial
  number, the spindle encoder's resolution, and the pin-by-pin detail of `X104` are the main ones.
- **The RS-485 protocol is not known**, and no public reverse-engineering of it exists. It is
  harder than it first looked, because the framing was generated by ISA card hardware rather than
  by software writing text to a port. Until the work in
  [`docs/30-serial-protocol.md`](docs/30-serial-protocol.md) succeeds, the sender talks to a
  simulated machine, not a real one. That is the project's critical path — and it may not be
  winnable, in which case the retrofit is the answer.
- **The capture bridge in [`firmware/`](firmware/README.md) is written and has never been run on
  a board.** Its host side — the record format, the decoder, the simulator — is tested end to end
  with no hardware, and `./firmware/check.sh` proves that much. USB enumeration, timestamp
  accuracy and the DE turnaround are all untested, every pin in its board file is provisional
  until somebody says what the hardware is, and no timing figure from it should be quoted until
  the bench calibration in `firmware/README.md` has been done.
- The simulator and the sender's simulated mode both work today and are useful today, because
  neither depends on the protocol.

If you confirm a value at the machine, please correct it here and drop the **UNVERIFIED** tag. That
is the single most useful contribution anyone can make to this repository.

## Safety

This is a machine tool with a powered chuck. It can take a finger off.

- A software stop sent over a serial cable is **advisory, not a safety function**. The real stop is
  the switch on the control box, with a person standing at the machine.
- Never run it unattended, and never run it remotely.
- Get checked out by a member who knows the machine before running it alone, per MakeICT's rules
  for the shop.