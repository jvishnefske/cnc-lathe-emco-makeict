/**
 * WebSerialTransport against a stand-in Web Serial port built on real web
 * streams: which port it opens and with what UART settings, that received
 * chunks come out of drain() in order, that send() reaches the writer, and
 * that every way the link can drop (unplug, a dead read stream, a failed
 * write) clears `connected` and calls onDisconnect exactly when it should.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSerialTransport, webSerialSupported } from "../src/transport/webSerial";
import { DEFAULT_SERIAL_SETTINGS } from "../src/transport/transport";

class FakePort {
  opened: SerialOptions | null = null;
  closed = false;
  written: Uint8Array[] = [];
  listeners = new Map<string, () => void>();
  rx!: ReadableStreamDefaultController<Uint8Array>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  failWrites = false;

  constructor(private info: SerialPortInfo = {}) {
    this.readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.rx = c;
      },
    });
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        if (this.failWrites) throw new Error("device gone");
        this.written.push(chunk);
      },
    });
  }
  getInfo(): SerialPortInfo {
    return this.info;
  }
  async open(options: SerialOptions): Promise<void> {
    this.opened = options;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  addEventListener(type: string, fn: () => void): void {
    this.listeners.set(type, fn);
  }
  removeEventListener(type: string, fn: () => void): void {
    if (this.listeners.get(type) === fn) this.listeners.delete(type);
  }
}

function stubSerial(ports: FakePort[], picked?: FakePort) {
  const serial = {
    getPorts: vi.fn(async () => ports as unknown as SerialPort[]),
    requestPort: vi.fn(async () => (picked ?? new FakePort()) as unknown as SerialPort),
  };
  vi.stubGlobal("navigator", { serial });
  return serial;
}

/** Lets the transport's read loop run up to its next await. */
const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("webSerialSupported", () => {
  it("is true only where navigator.serial exists", () => {
    vi.stubGlobal("navigator", {});
    expect(webSerialSupported()).toBe(false);
    stubSerial([]);
    expect(webSerialSupported()).toBe(true);
  });
});

describe("WebSerialTransport", () => {
  it("refuses to pick or connect without Web Serial, and says what to do instead", async () => {
    vi.stubGlobal("navigator", {});
    const t = new WebSerialTransport();
    await expect(t.pickPort()).rejects.toThrow("Web Serial is not available in this browser");
    await expect(t.connect(DEFAULT_SERIAL_SETTINGS)).rejects.toThrow(/switch to the simulated machine/);
    expect(t.connected).toBe(false);
    expect(t.portLabel).toBe("");
  });

  it("opens the one already-granted port with the UART settings it was given", async () => {
    const port = new FakePort({ usbVendorId: 0x403, usbProductId: 0x6001 });
    const serial = stubSerial([port]);
    const t = new WebSerialTransport();
    const settings = { baud: 19200, dataBits: 7, stopBits: 2, parity: "even", flowControl: "hardware" } as const;
    await t.connect(settings);
    expect(serial.requestPort).not.toHaveBeenCalled();
    expect(port.opened).toEqual({ baudRate: 19200, dataBits: 7, stopBits: 2, parity: "even", flowControl: "hardware" });
    expect(t.connected).toBe(true);
    expect(t.kind).toBe("webserial");
    expect(t.portLabel).toBe("USB 0403:6001");
    await t.disconnect();
  });

  it("asks the user to pick when no single port is already granted", async () => {
    const picked = new FakePort();
    const serial = stubSerial([new FakePort(), new FakePort()], picked);
    const t = new WebSerialTransport();
    await t.connect(DEFAULT_SERIAL_SETTINGS);
    expect(serial.requestPort).toHaveBeenCalledOnce();
    expect(picked.opened?.baudRate).toBe(DEFAULT_SERIAL_SETTINGS.baud);
    expect(t.portLabel).toBe("Port picked");
    await t.disconnect();
  });

  it("labels a USB port without a product id with product 0000", async () => {
    const port = new FakePort({ usbVendorId: 0x1a86 });
    stubSerial([port]);
    const t = new WebSerialTransport();
    await t.connect(DEFAULT_SERIAL_SETTINGS);
    expect(t.portLabel).toBe("USB 1a86:0000");
    await t.disconnect();
  });

  it("hands received chunks to drain() in order, once", async () => {
    const port = new FakePort();
    stubSerial([port]);
    const t = new WebSerialTransport();
    await t.connect(DEFAULT_SERIAL_SETTINGS);
    expect(t.drain(0)).toEqual(new Uint8Array(0));
    port.rx.enqueue(new Uint8Array([1, 2]));
    port.rx.enqueue(new Uint8Array([]));
    port.rx.enqueue(new Uint8Array([3]));
    await settle();
    expect(Array.from(t.drain(1))).toEqual([1, 2, 3]);
    expect(t.drain(2)).toHaveLength(0);
    await t.disconnect();
  });

  it("writes what send() is given, and ignores empty sends and sends while closed", async () => {
    const port = new FakePort();
    stubSerial([port]);
    const t = new WebSerialTransport();
    t.send(new Uint8Array([9])); // not connected yet: dropped
    await t.connect(DEFAULT_SERIAL_SETTINGS);
    t.send(new Uint8Array([]));
    t.send(new Uint8Array([0x47, 0x30]));
    await settle();
    expect(port.written.map((c) => Array.from(c))).toEqual([[0x47, 0x30]]);
    await t.disconnect();
    t.send(new Uint8Array([1]));
    await settle();
    expect(port.written).toHaveLength(1);
  });

  it("a deliberate disconnect closes the port and does not report a drop", async () => {
    const port = new FakePort();
    stubSerial([port]);
    const t = new WebSerialTransport();
    const dropped = vi.fn();
    t.onDisconnect = dropped;
    await t.connect(DEFAULT_SERIAL_SETTINGS);
    expect(port.listeners.has("disconnect")).toBe(true);
    await t.disconnect();
    await settle();
    expect(port.closed).toBe(true);
    expect(port.listeners.has("disconnect")).toBe(false);
    expect(t.connected).toBe(false);
    expect(dropped).not.toHaveBeenCalled();
  });

  it("an unplugged port is reported as a drop", async () => {
    const port = new FakePort();
    stubSerial([port]);
    const t = new WebSerialTransport();
    const dropped = vi.fn();
    t.onDisconnect = dropped;
    await t.connect(DEFAULT_SERIAL_SETTINGS);
    port.listeners.get("disconnect")!();
    expect(t.connected).toBe(false);
    expect(dropped).toHaveBeenCalledOnce();
    await t.disconnect();
  });

  it("a read stream that dies is reported as a drop", async () => {
    const port = new FakePort();
    stubSerial([port]);
    const t = new WebSerialTransport();
    const dropped = vi.fn();
    t.onDisconnect = dropped;
    await t.connect(DEFAULT_SERIAL_SETTINGS);
    port.rx.error(new Error("device lost"));
    await settle();
    await settle();
    expect(t.connected).toBe(false);
    expect(dropped).toHaveBeenCalledOnce();
    await t.disconnect();
  });

  it("a write that fails is reported as a drop", async () => {
    const port = new FakePort();
    port.failWrites = true;
    stubSerial([port]);
    const t = new WebSerialTransport();
    const dropped = vi.fn();
    t.onDisconnect = dropped;
    await t.connect(DEFAULT_SERIAL_SETTINGS);
    t.send(new Uint8Array([1]));
    await settle();
    await settle();
    expect(t.connected).toBe(false);
    expect(dropped).toHaveBeenCalled();
    await t.disconnect();
  });

  it("disconnect survives a port whose close fails", async () => {
    const port = new FakePort();
    port.close = async () => {
      throw new Error("already closed");
    };
    stubSerial([port]);
    const t = new WebSerialTransport();
    await t.connect(DEFAULT_SERIAL_SETTINGS);
    await expect(t.disconnect()).resolves.toBeUndefined();
    expect(t.connected).toBe(false);
  });
});
