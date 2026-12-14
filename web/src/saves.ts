import { database } from "./database";
import { isRomIdentity } from "./cartridge-library";

// Browser-only storage. A ROM's content, never its name, selects its save slot.
export async function romIdentity(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return `wonderswan:save:v1:${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")}`;
}

function encodeSave(data: Uint8Array): string {
  let text = "";
  // Keep large SRAM records below the argument stack limit.
  for (let i = 0; i < data.length; i += 8192) text += String.fromCharCode(...data.subarray(i, i + 8192));
  return btoa(text);
}

function decodeSave(text: string): Uint8Array {
  return Uint8Array.from(atob(text), c => c.charCodeAt(0));
}

export class Saves {
  private blocked = new Set<string>();
  private previous = new Map<string, string>();
  constructor(private report: (message: string) => void, private console = false) {}
  restore(key: string, expected: number): Uint8Array | null {
    if (!expected) return null;
    try {
      const text = localStorage.getItem(key);
      if (text === null) return null;
      const bytes = decodeSave(text);
      if (bytes.length !== expected) throw new Error("Unexpected local save length.");
      this.previous.set(key, text);
      return bytes;
    } catch {
      this.blocked.add(key); // Keep an unreadable existing save intact.
      this.report(this.console
        ? "This console model’s local data could not be read. Its stored record will be preserved; console changes this session cannot be saved."
        : "This cartridge's local save could not be read. Its stored data will be preserved; changes this session cannot be saved.");
      return null;
    }
  }
  rewindRecord(key: string, data: Uint8Array) {
    this.previous.delete(key);
    return nativeRecord(key, data, this.blocked, encodeSave);
  }
  store(key: string, data: Uint8Array) {
    if (!data.length || this.blocked.has(key)) return;
    try {
      const encoded = encodeSave(data);
      if (this.previous.get(key) === encoded) return;
      localStorage.setItem(key, encoded);
      this.previous.set(key, encoded);
    } catch {
      this.report(writeWarning(this.console ? "console" : "save"));
    }
  }
}

function writeWarning(kind: string) {
  return `Local ${kind} storage is unavailable or full. Keep this page open and free device space. The player will retry automatically.`;
}

// Version and physical model select the console slot, never a ROM identity.
export const consoleKey = (model: string) => `wonderswan:console:v1:${model}`;

export const orientationKey = (saveKey: string) => saveKey.replace(":save:v1:", ":orientation:v1:");

// Independent envelope and key namespace. Failed decoding/import blocks writes
// for that slot for this session, preserving evidence rather than replacing it.
export const rtcKey = (saveKey: string) => saveKey.replace(":save:v1:", ":rtc:v1:");
const encodeRtc = (bytes: Uint8Array) => JSON.stringify({ version: 1, data: encodeSave(bytes) });

export class RtcRecords {
  private blocked = new Set<string>();
  constructor(private report: (message: string) => void) {}
  restore(key: string, load: (bytes: Uint8Array) => void) {
    try {
      const text = localStorage.getItem(key);
      if (text === null) return;
      const record = JSON.parse(text);
      if (record.version !== 1 || typeof record.data !== "string") throw new Error("Unsupported RTC record");
      load(decodeSave(record.data));
    } catch {
      this.blocked.add(key);
      this.report("This cartridge’s clock record could not be restored. Its stored record will be preserved.");
    }
  }
  rewindRecord(key: string, bytes: Uint8Array) {
    return nativeRecord(key, bytes, this.blocked, encodeRtc);
  }
  store(key: string, bytes: Uint8Array) {
    if (!bytes.length || this.blocked.has(key)) return;
    try {
      localStorage.setItem(key, encodeRtc(bytes));
    } catch {
      this.report(writeWarning("clock"));
    }
  }
}

function nativeRecord(key: string, bytes: Uint8Array, blocked: Set<string>, encode: (bytes: Uint8Array) => string) {
  if (!bytes.length) return;
  if (blocked.has(key)) throw new Error("Unreadable native save.");
  return { key, previous: localStorage.getItem(key), value: encode(bytes) };
}

// localStorage has no multi-key transaction. Read and encode every record
// first, then undo earlier writes if a later one fails in the same turn.
export function commitRewind(...records: ReturnType<typeof nativeRecord>[]) {
  const written = [];
  try {
    for (const record of records) {
      if (!record || record.value === record.previous) continue;
      localStorage.setItem(record.key, record.value);
      written.push(record);
    }
  } catch (error) {
    for (const { key, previous } of written.reverse()) {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
    throw error;
  }
}

const sessionKey = "wonderswan:session:v1";
const resume = database("wonderswan-rust:resume", "Resume", db => db.createObjectStore("checkpoint"));

interface Session {
  key: string;
  model: string;
  clock: string;
  playing: boolean;
  target: string | null;
  timeline: string;
}
interface Checkpoint {
  timeline: string;
  bytes: Uint8Array;
  time: number;
}

export function readSession(): Session | null {
  const text = localStorage.getItem(sessionKey);
  if (text === null) return null;
  const session = JSON.parse(text);
  if (!isRomIdentity(session?.key) || !["mono", "color", "crystal"].includes(session.model)
    || !["auto", "absent"].includes(session.clock) || typeof session.playing !== "boolean"
    || typeof session.timeline !== "string") throw new Error("Invalid session.");
  if (typeof session.target !== "string") session.target = null;
  return session;
}

export async function readCheckpoint(timeline: string): Promise<Checkpoint> {
  const request = await resume("checkpoint", "readonly", tx => tx.objectStore("checkpoint").get("last"));
  const saved = request.result;
  if (saved?.timeline !== timeline || !(saved.bytes instanceof Uint8Array)
    || !Number.isSafeInteger(saved.time) || saved.time < 0) throw new Error("Invalid checkpoint.");
  return saved;
}

// The small session pointer is synchronous, including paused selection changes.
// A new timeline invalidates an older in-flight write even for the same ROM.
export class ResumeWriter {
  private pending?: Checkpoint;
  private writing = false;
  constructor(private report: (message: string) => void) {}

  save(session: Session, capture: () => Uint8Array, time: number) {
    try {
      localStorage.setItem(sessionKey, JSON.stringify(session));
      this.pending = { timeline: session.timeline, bytes: capture(), time };
      if (!this.writing) void this.drain();
    } catch {
      this.report("Could not remember this session.");
    }
  }

  private async drain() {
    this.writing = true;
    while (this.pending) {
      const next = this.pending;
      this.pending = undefined;
      try {
        await resume("checkpoint", "readwrite", tx => tx.objectStore("checkpoint").put(next, "last"));
      } catch {
        this.report("Could not save automatic resume data.");
      }
    }
    this.writing = false;
  }
}
