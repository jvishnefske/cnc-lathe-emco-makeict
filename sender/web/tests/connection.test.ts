// @vitest-environment happy-dom
/**
 * The connection bar and the webcam pane in a DOM (happy-dom). The bar
 * defaults to the simulated machine, warns before the experimental Web
 * Serial path and refuses it where Web Serial is missing, passes the UART
 * settings to onConnect, shows a failed connect as a warning, toggles back
 * with onDisconnect, and forwards fault injection and port picking. The
 * webcam pane starts and stops a local camera stream and says why when there
 * is none.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionBar, type ConnectionCallbacks } from "../src/ui/connectionBar";
import { WebcamPane } from "../src/ui/webcam";
import { DEFAULT_SERIAL_SETTINGS } from "../src/transport/transport";

const q = <T extends HTMLElement>(root: HTMLElement, k: string) => root.querySelector<T>(`[data-e="${k}"]`)!;
const change = (el: HTMLElement) => el.dispatchEvent(new Event("change"));

function makeBar(over: Partial<ConnectionCallbacks> = {}) {
  const cb: ConnectionCallbacks = {
    onConnect: vi.fn(async () => undefined),
    onDisconnect: vi.fn(async () => undefined),
    onPickPort: vi.fn(async () => "USB 0403:6001"),
    onInjectFault: vi.fn(),
    ...over,
  };
  const bar = new ConnectionBar(DEFAULT_SERIAL_SETTINGS, cb);
  return { bar, cb, el: bar.el };
}

const withSerial = () => vi.stubGlobal("navigator", { serial: { getPorts: async () => [], requestPort: async () => ({}) } });
const withoutSerial = () => vi.stubGlobal("navigator", {});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ConnectionBar", () => {
  it("starts on the simulated machine, with fault injection and no serial fields", () => {
    withSerial();
    const { bar, el } = makeBar();
    expect(bar.transport).toBe("loopback");
    expect(q(el, "serial").hidden).toBe(true);
    expect(q(el, "faultwrap").hidden).toBe(false);
    expect(q(el, "warn").hidden).toBe(true);
    expect(q(el, "status").textContent).toBe("disconnected");
  });

  it("marks Web Serial unavailable, and warns instead of offering it, where the browser lacks it", () => {
    withoutSerial();
    const { el } = makeBar();
    const option = el.querySelector<HTMLOptionElement>('option[value="webserial"]')!;
    expect(option.disabled).toBe(true);
    expect(option.textContent).toContain("(unavailable)");
    const sel = q<HTMLSelectElement>(el, "transport");
    sel.value = "webserial";
    change(sel);
    expect(q(el, "warn").hidden).toBe(false);
    expect(q(el, "warn").textContent).toMatch(/^Web Serial is not available here/);
  });

  it("shows the RS-485 warning and the UART fields for the experimental serial path", () => {
    withSerial();
    const { el } = makeBar();
    const sel = q<HTMLSelectElement>(el, "transport");
    sel.value = "webserial";
    change(sel);
    expect(q(el, "serial").hidden).toBe(false);
    expect(q(el, "faultwrap").hidden).toBe(true);
    expect(q(el, "warn").textContent).toMatch(/^EXPERIMENTAL .*RS-485.*USB-RS232 cable is electrically wrong/);
    sel.value = "loopback";
    change(sel);
    expect(q(el, "warn").hidden).toBe(true);
  });

  it("connects with the chosen transport and UART settings, then disconnects", async () => {
    withSerial();
    const { bar, cb, el } = makeBar();
    const sel = q<HTMLSelectElement>(el, "transport");
    sel.value = "webserial";
    change(sel);
    q<HTMLSelectElement>(el, "baud").value = "19200";
    q<HTMLSelectElement>(el, "databits").value = "7";
    q<HTMLSelectElement>(el, "parity").value = "even";
    q<HTMLSelectElement>(el, "stopbits").value = "2";
    q<HTMLSelectElement>(el, "flow").value = "hardware";
    const btn = q<HTMLButtonElement>(el, "connect");
    btn.click();
    expect(btn.disabled).toBe(true); // busy until the connect settles
    btn.click(); // a second click while busy does nothing
    await vi.waitFor(() => expect(btn.disabled).toBe(false));
    expect(cb.onConnect).toHaveBeenCalledOnce();
    expect(cb.onConnect).toHaveBeenCalledWith("webserial", { baud: 19200, dataBits: 7, parity: "even", stopBits: 2, flowControl: "hardware" });
    expect(btn.textContent).toBe("Disconnect");
    expect(q(el, "status").textContent).toBe("linked (serial)");
    expect(q(el, "dot").classList.contains("on")).toBe(true);
    expect(sel.disabled).toBe(true);
    btn.click();
    await vi.waitFor(() => expect(cb.onDisconnect).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(btn.textContent).toBe("Connect"));
    expect(q(el, "status").textContent).toBe("disconnected");
    expect(sel.disabled).toBe(false);
    bar.setConnected(true, "loopback");
    expect(q(el, "status").textContent).toBe("linked (simulated)");
  });

  it("shows why a connect failed and stays disconnected", async () => {
    withSerial();
    const { el } = makeBar({
      onConnect: vi.fn(async () => {
        throw new Error("port busy");
      }),
    });
    q<HTMLButtonElement>(el, "connect").click();
    await vi.waitFor(() => expect(q(el, "warn").textContent).toBe("port busy"));
    expect(q(el, "warn").hidden).toBe(false);
    expect(q(el, "connect").textContent).toBe("Connect");
    const { el: el2 } = makeBar({
      onConnect: vi.fn(() => Promise.reject("no port chosen")),
    });
    q<HTMLButtonElement>(el2, "connect").click();
    await vi.waitFor(() => expect(q(el2, "warn").textContent).toBe("no port chosen"));
  });

  it("names the picked port on its button, and keeps the label when picking is cancelled", async () => {
    withSerial();
    const { el } = makeBar();
    const port = q<HTMLButtonElement>(el, "port");
    port.click();
    await vi.waitFor(() => expect(port.textContent).toBe("USB 0403:6001"));
    const { el: el2 } = makeBar({ onPickPort: vi.fn(async () => "") });
    q<HTMLButtonElement>(el2, "port").click();
    await vi.waitFor(() => expect(q(el2, "port").textContent).toBe("Port picked"));
    const { el: el3 } = makeBar({ onPickPort: vi.fn(() => Promise.reject(new Error("cancelled"))) });
    q<HTMLButtonElement>(el3, "port").click();
    await new Promise((r) => setTimeout(r, 0));
    expect(q(el3, "port").textContent).toBe("Pick port…");
  });

  it("injects the chosen fault once and resets the picker", () => {
    withSerial();
    const { bar, cb, el } = makeBar();
    const fault = q<HTMLSelectElement>(el, "fault");
    fault.value = "turret_jam";
    change(fault);
    expect(cb.onInjectFault).toHaveBeenCalledWith("turret_jam");
    expect(fault.value).toBe("");
    change(fault);
    expect(cb.onInjectFault).toHaveBeenCalledOnce();
    bar.setCoreNote("wasm 0.1.0");
    expect(q(el, "core").textContent).toBe("core: wasm 0.1.0");
  });
});

describe("WebcamPane", () => {
  it("says the camera is unavailable where getUserMedia is missing", async () => {
    vi.stubGlobal("navigator", {});
    const p = new WebcamPane();
    q<HTMLButtonElement>(p.el, "start").click();
    await vi.waitFor(() => expect(q(p.el, "msg").hidden).toBe(false));
    expect(q(p.el, "msg").textContent).toBe("Camera unavailable: getUserMedia not supported in this browser");
    expect(q<HTMLButtonElement>(p.el, "start").disabled).toBe(false);
  });

  it("reports a refused camera in words", async () => {
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => Promise.reject("denied") } });
    const p = new WebcamPane();
    q<HTMLButtonElement>(p.el, "start").click();
    await vi.waitFor(() => expect(q(p.el, "msg").textContent).toBe("Camera unavailable: denied"));
  });

  it("plays a local video-only stream, and stops every track on Stop", async () => {
    const track = { stop: vi.fn() };
    class OneTrackStream extends MediaStream {
      override getTracks() {
        return [track as unknown as MediaStreamTrack];
      }
    }
    const stream = new OneTrackStream();
    const getUserMedia = vi.fn(async () => stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => undefined);
    const p = new WebcamPane();
    const video = p.el.querySelector("video")!;
    const start = q<HTMLButtonElement>(p.el, "start");
    const stop = q<HTMLButtonElement>(p.el, "stop");
    expect(stop.disabled).toBe(true);
    start.click();
    await vi.waitFor(() => expect(start.disabled).toBe(true));
    expect(getUserMedia).toHaveBeenCalledWith({ video: true, audio: false });
    expect(video.srcObject).toBe(stream);
    expect(play).toHaveBeenCalled();
    expect(stop.disabled).toBe(false);
    stop.click();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(video.srcObject).toBeNull();
    expect(start.disabled).toBe(false);
    expect(stop.disabled).toBe(true);
    p.stop(); // stopping twice is harmless
    expect(track.stop).toHaveBeenCalledOnce();
  });
});
