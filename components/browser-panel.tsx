"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { remoteKey } from "@/lib/browser/keys";
import { AppWindow, ArrowLeft, ArrowRight, Bot, Hand, Keyboard, LoaderCircle, Move, Plus, Power, RotateCw, X, ZoomIn } from "lucide-react";

type Tab = { index: number; title: string; url: string; active: boolean };
export type BrowserState = { running: boolean; url: string; title: string; tabs: Tab[]; control: "model" | "user"; acting: boolean; notice: string | null; viewport: { width: number; height: number } };
type Input = { kind: "move" | "down" | "up" | "click" | "wheel" | "key" | "text"; x?: number; y?: number; button?: "left" | "right" | "middle"; count?: number; dx?: number; dy?: number; key?: string; text?: string };
type Api = <T>(url: string, init?: RequestInit) => Promise<T>;
const BUTTONS: Record<number, Input["button"]> = { 0: "left", 1: "middle", 2: "right" };
const NAMED = new Set(["Enter", "Backspace", "Tab", "Escape", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Insert",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12"]);
const shortUrl = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

/**
 * The account's own browser, live: frames from Brave on the host, drawn on a canvas. Any click, tap, scroll or key here takes
 * over from the model until you hand it back. On a phone, a swipe scrolls; switch to Drag for canvases, and use the keyboard
 * button to type.
 */
export function BrowserPanel({ api, subject, onClose, onError, replyRunning, onStopReply }: {
  api: Api; subject: string; onClose: () => void; onError: (error: unknown) => void; replyRunning: boolean; onStopReply: () => void;
}) {
  const [state, setState] = useState<BrowserState | null>(null);
  const [phase, setPhase] = useState<"checking" | "starting" | "live" | "closed" | "unavailable">("checking");
  const [reason, setReason] = useState("");
  const [address, setAddress] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);
  const [drag, setDrag] = useState(false);
  const [typing, setTyping] = useState(false);
  const [zoom, setZoom] = useState(1);
  const canvas = useRef<HTMLCanvasElement>(null);
  const typer = useRef<HTMLTextAreaElement>(null);
  const queue = useRef<Input[]>([]);
  const sending = useRef(false);
  const pointer = useRef<{ id: number; x: number; y: number; moved: boolean; touch: boolean; lastX: number; lastY: number } | null>(null);
  const wheel = useRef({ dx: 0, dy: 0, x: 0.5, y: 0.5, timer: 0 as unknown as ReturnType<typeof setTimeout> | 0 });
  const lastMove = useRef(0);
  const stream = useRef<AbortController | null>(null);
  const alive = useRef(true);
  // The chat app recreates these on every render; refs keep the start-up effect from restarting.
  const apiRef = useRef(api), errorRef = useRef(onError);
  apiRef.current = api; errorRef.current = onError;
  const call = useCallback(<T,>(url: string, init?: RequestInit) => apiRef.current<T>(url, init), []);
  const fail = useCallback((error: unknown) => errorRef.current(error), []);
  const headers = useCallback((json = true): HeadersInit => ({ ...(json ? { "Content-Type": "application/json" } : {}), "x-model-chat-subject": subject }), [subject]);

  // Frames decode one at a time and only the newest waiting frame is drawn, so a slow phone never shows them out of order.
  const nextFrame = useRef<string | null>(null);
  const drawing = useRef(false);
  const draw = useCallback(async (data: string) => {
    nextFrame.current = data;
    if (drawing.current) return;
    drawing.current = true;
    try {
      while (nextFrame.current) {
        const frame = nextFrame.current; nextFrame.current = null;
        const node = canvas.current;
        if (!node) break;
        const bytes = Uint8Array.from(atob(frame), character => character.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" })).catch(() => null);
        if (!bitmap) continue;
        if (node.width !== bitmap.width || node.height !== bitmap.height) { node.width = bitmap.width; node.height = bitmap.height; }
        node.getContext("2d")?.drawImage(bitmap, 0, 0);
        bitmap.close();
      }
    } finally { drawing.current = false; }
  }, []);
  const watch = useCallback(async () => {
    stream.current?.abort();
    const controller = new AbortController();
    stream.current = controller;
    try {
      const response = await fetch("/api/browser/stream", { headers: headers(false), signal: controller.signal });
      if (!response.ok || !response.body) throw new Error((await response.json().catch(() => ({}))).error || "The live view didn't open.");
      setPhase("live");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          if (!line) continue;
          const event = JSON.parse(line) as { type: "frame"; data: string } | { type: "state"; state: BrowserState } | { type: "ping" };
          if (event.type === "frame") void draw(event.data);
          else if (event.type === "state") { setState(event.state); if (!event.state.running) setPhase("closed"); }
        }
      }
      if (alive.current && !controller.signal.aborted) setPhase(previous => previous === "live" ? "closed" : previous);
    } catch (error) {
      if (controller.signal.aborted || !alive.current) return;
      // A dropped connection (for example the phone sleeping) reconnects; a closed browser shows Open again.
      const status = await call<{ state: BrowserState | null }>("/api/browser").catch(() => null);
      if (status?.state?.running) { setTimeout(() => { if (alive.current) void watch(); }, 1500); return; }
      setPhase("closed");
      if (!(error instanceof TypeError)) fail(error);
    }
  }, [call, draw, fail, headers]);
  const start = useCallback(async () => {
    setPhase("checking");
    try {
      const status = await call<{ available: boolean; reason: string | null; state: BrowserState | null }>("/api/browser");
      if (!status.available) { setReason(status.reason || "The browser isn't available."); setPhase("unavailable"); return; }
      if (!status.state?.running) {
        setPhase("starting");
        const started = await call<{ state: BrowserState }>("/api/browser/start", { method: "POST" });
        setState(started.state);
      } else setState(status.state);
      if (alive.current) void watch();
    } catch (error) { if (alive.current) { setPhase("closed"); fail(error); } }
  }, [call, fail, watch]);
  useEffect(() => {
    alive.current = true;
    void start();
    return () => { alive.current = false; stream.current?.abort(); };
  }, [start]);
  useEffect(() => { if (!editingAddress) setAddress(state ? shortUrl(state.url === "about:blank" ? "" : state.url) : ""); }, [state, editingAddress]);

  // Input goes out in order, one request at a time; moves that pile up while a request is out are merged into the latest.
  const flush = useCallback(async () => {
    if (sending.current || !queue.current.length) return;
    sending.current = true;
    const events = queue.current.splice(0, 60).filter((event, index, list) => event.kind !== "move" || list[index + 1]?.kind !== "move");
    try { await call("/api/browser/input", { method: "POST", body: JSON.stringify({ events }) }); }
    catch (error) { queue.current = []; fail(error); }
    finally { sending.current = false; if (queue.current.length) void flush(); }
  }, [call, fail]);
  const send = useCallback((event: Input) => {
    if (state?.control !== "user") setState(previous => previous ? { ...previous, control: "user" } : previous);
    queue.current.push(event);
    void flush();
  }, [flush, state?.control]);
  // Where the page is drawn inside the canvas element (object-fit: contain can leave bars when the panel is short).
  const drawnBox = () => {
    const node = canvas.current!, rect = node.getBoundingClientRect();
    const scale = Math.min(rect.width / node.width, rect.height / node.height);
    return { left: rect.left + (rect.width - node.width * scale) / 2, top: rect.top + (rect.height - node.height * scale) / 2, width: node.width * scale, height: node.height * scale };
  };
  const position = (event: { clientX: number; clientY: number }) => {
    const box = drawnBox();
    return { x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)), y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)) };
  };
  // Zoomed in on a touch screen, a swipe pans the view (the phone scrolls it) and a tap still clicks.
  const panning = zoom > 1 && !drag;
  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    canvas.current?.focus({ preventScroll: true });
    canvas.current?.setPointerCapture(event.pointerId);
    const at = position(event);
    const touch = event.pointerType !== "mouse";
    pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false, touch };
    if (!touch || drag) send({ kind: "down", ...at, button: BUTTONS[event.button] ?? "left" });
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const current = pointer.current;
    const at = position(event);
    if (!current || current.id !== event.pointerId) {
      // Hover, for menus and tooltips: at most a few moves a second.
      if (event.pointerType === "mouse" && Date.now() - lastMove.current > 120) { lastMove.current = Date.now(); send({ kind: "move", ...at }); }
      return;
    }
    if (Math.hypot(event.clientX - current.x, event.clientY - current.y) > 8) current.moved = true;
    if (current.touch && !drag) {
      // A swipe scrolls the page under the finger (unless zoomed, where it pans the view).
      const scale = (state?.viewport.width ?? 1280) / drawnBox().width;
      if (!panning) scroll((current.lastX - event.clientX) * scale, (current.lastY - event.clientY) * scale, at);
    } else if (Date.now() - lastMove.current > 30) { lastMove.current = Date.now(); send({ kind: "move", ...at }); }
    current.lastX = event.clientX; current.lastY = event.clientY;
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const current = pointer.current;
    if (!current || current.id !== event.pointerId) return;
    pointer.current = null;
    const at = position(event);
    if (current.touch && !drag) { if (!current.moved) send({ kind: "click", ...at }); return; }
    send({ kind: "up", ...at, button: BUTTONS[event.button] ?? "left" });
  };
  const scroll = (dx: number, dy: number, at: { x: number; y: number }) => {
    const pending = wheel.current;
    pending.dx += dx; pending.dy += dy; pending.x = at.x; pending.y = at.y;
    if (pending.timer) return;
    pending.timer = setTimeout(() => {
      const { dx: x, dy: y } = pending;
      pending.dx = 0; pending.dy = 0; pending.timer = 0;
      if (x || y) send({ kind: "wheel", x: pending.x, y: pending.y, dx: Math.round(x), dy: Math.round(y) });
    }, 60);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if ((event.ctrlKey || event.metaKey) && ["v", "V"].includes(event.key)) return; // The paste event carries the text.
    const remote = remoteKey(event);
    if (!remote) return;
    event.preventDefault();
    send(remote);
  };
  const post = async (url: string, body: unknown) => {
    try { const result = await call<{ state?: BrowserState }>(url, { method: "POST", body: JSON.stringify(body) }); if (result.state) setState(result.state); }
    catch (error) { fail(error); }
  };
  const go = (event: FormEvent) => {
    event.preventDefault();
    setEditingAddress(false);
    if (address.trim()) void post("/api/browser/navigate", { url: address.trim() });
    canvas.current?.focus({ preventScroll: true });
  };
  const closeBrowser = async () => {
    stream.current?.abort();
    try { await call("/api/browser/close", { method: "POST" }); } catch (error) { fail(error); }
    setPhase("closed"); setState(null);
  };

  const userControl = state?.control === "user";
  const width = state?.viewport.width ?? 1280, height = state?.viewport.height ?? 800;
  return <aside className="browser-panel" aria-label="Browser">
    <div className="browser-head">
      <span className="browser-title"><AppWindow size={16} aria-hidden="true" /><span>Browser</span>
        {state?.running && <span className={`browser-status ${userControl ? "user" : state.acting ? "model" : ""}`} role="status">{userControl ? "You're in control" : state.acting ? "Model is using it" : "Ready"}</span>}</span>
      {state?.running && (userControl
        ? <button type="button" className="text-button browser-control" onClick={() => void post("/api/browser/control", { to: "model" })} title="Let the model use the browser again"><Bot size={14} aria-hidden="true" />Hand back</button>
        : <button type="button" className="text-button browser-control" onClick={() => void post("/api/browser/control", { to: "user" })} title="Stop the model's browser actions and use it yourself (for example to sign in)"><Hand size={14} aria-hidden="true" />Take over</button>)}
      {replyRunning && <button type="button" className="text-button browser-stop" onClick={onStopReply} title="Stop the reply and its browser actions">Stop</button>}
      {state?.running && <button type="button" className="icon-button" aria-label="Close the browser" title="Close the browser (sign-ins are kept)" onClick={() => void closeBrowser()}><Power size={16} /></button>}
      <button type="button" className="icon-button" aria-label="Hide the browser panel" title="Hide the panel (the browser keeps running for a while)" onClick={onClose}><X size={18} /></button>
    </div>
    {state?.running && <form className="browser-bar" onSubmit={go}>
      <button type="button" className="icon-button" aria-label="Back" onClick={() => void post("/api/browser/history", { action: "back" })}><ArrowLeft size={16} /></button>
      <button type="button" className="icon-button" aria-label="Forward" onClick={() => void post("/api/browser/history", { action: "forward" })}><ArrowRight size={16} /></button>
      <button type="button" className="icon-button" aria-label="Reload" onClick={() => void post("/api/browser/history", { action: "reload" })}><RotateCw size={16} /></button>
      <label className="sr-only" htmlFor="browser-address">Address</label>
      <input id="browser-address" value={address} placeholder="Search or type a web address" autoComplete="off" spellCheck={false} inputMode="url"
        onFocus={event => { setEditingAddress(true); event.currentTarget.select(); }} onBlur={() => setEditingAddress(false)} onChange={event => setAddress(event.target.value)} />
    </form>}
    {state?.running && state.tabs.length > 0 && <div className="browser-tabs" role="tablist" aria-label="Tabs">
      {state.tabs.map(tab => <span key={tab.index} className={`browser-tab ${tab.active ? "active" : ""}`}>
        <button type="button" role="tab" aria-selected={tab.active} title={tab.url} onClick={() => void post("/api/browser/tabs", { action: "select", index: tab.index })}>{tab.title || shortUrl(tab.url) || "New tab"}</button>
        {state.tabs.length > 1 && <button type="button" aria-label={`Close tab ${tab.title || tab.url}`} onClick={() => void post("/api/browser/tabs", { action: "close", index: tab.index })}><X size={12} /></button>}
      </span>)}
      <button type="button" className="icon-button" aria-label="New tab" onClick={() => void post("/api/browser/tabs", { action: "new" })}><Plus size={14} /></button>
    </div>}
    {state?.notice && <p className="browser-notice" role="status">{state.notice}</p>}
    <div className={`browser-screen ${zoom > 1 ? "zoomed" : ""}`}>
      {phase === "unavailable" ? <p className="browser-message">{reason}</p>
        : phase === "checking" || phase === "starting" ? <p className="browser-message"><LoaderCircle className="spin" size={16} aria-hidden="true" />{phase === "starting" ? "Starting Brave…" : "Opening…"}</p>
        : phase === "closed" ? <div className="browser-message"><p>The browser is closed. Sign-ins and history are kept for next time.</p><button type="button" className="secondary-button" onClick={() => void start()}>Open the browser</button></div>
        : null}
      <canvas ref={canvas} width={width} height={height} tabIndex={0} aria-label="Live view of the browser. Click, tap, scroll or type here to take over."
        className={phase === "live" ? "" : "hidden"} style={{ aspectRatio: `${width} / ${height}`, touchAction: panning ? "pan-x pan-y" : "none", ...(zoom > 1 ? { width: `${zoom * 100}%`, maxWidth: "none", maxHeight: "none", flex: "none" } : {}) }}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={event => { if (pointer.current && (!pointer.current.touch || drag)) send({ kind: "up", ...position(event), button: "left" }); pointer.current = null; }}
        onWheel={event => scroll(event.deltaX, event.deltaY, position(event))} onContextMenu={event => event.preventDefault()}
        onKeyDown={onKeyDown} onPaste={event => { const text = event.clipboardData.getData("text"); if (text) { event.preventDefault(); send({ kind: "text", text: text.slice(0, 5000) }); } }} />
    </div>
    {phase === "live" && <div className="browser-foot">
      <button type="button" className={`text-button ${drag ? "active" : ""}`} aria-pressed={drag} onClick={() => setDrag(value => !value)} title="On touch screens a swipe scrolls; turn this on to drag instead (for canvases such as Figma)"><Move size={14} aria-hidden="true" />Drag</button>
      <button type="button" className={`text-button ${zoom > 1 ? "active" : ""}`} aria-label={`Zoom ${zoom}×`} title="Zoom the live view in (1×, 2×, 3×); when zoomed, a swipe moves around and a tap clicks" onClick={() => setZoom(value => value === 3 ? 1 : value + 1)}><ZoomIn size={14} aria-hidden="true" />{zoom}×</button>
      <button type="button" className={`text-button ${typing ? "active" : ""}`} aria-pressed={typing} onClick={() => { setTyping(value => !value); setTimeout(() => typer.current?.focus(), 0); }}><Keyboard size={14} aria-hidden="true" />Keyboard</button>
      <small>Brave on the host computer · public sites only · your input takes over from the model</small>
      {typing && <textarea ref={typer} className="browser-typer" aria-label="Type into the browser" autoCapitalize="off" autoCorrect="off" spellCheck={false} rows={1}
        onKeyDown={event => { if (NAMED.has(event.key)) { event.preventDefault(); send({ kind: "key", key: event.key }); } }}
        onInput={event => { const text = event.currentTarget.value; if (text) { send({ kind: "text", text }); event.currentTarget.value = ""; } }} />}
    </div>}
  </aside>;
}
