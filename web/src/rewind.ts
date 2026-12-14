// A snapshot owns the PCM generated from that point up to the next snapshot
// or the live frame. There are no retained decoded candidates or screenshots.
const intervalFrames = 8;
const intervalMs = 60;
const budget = 64 * 1024 * 1024;
interface Interval {
  bytes: Uint8Array;
  blocks: Float32Array[];
  size: number;
}

export class RewindHistory {
  private entries: Interval[] = [];
  private size = 0;
  private disabled = false;
  private cursor = -1;

  get active() { return this.cursor >= 0; }
  get available() { return this.entries.length > 0; }
  get displayed() { return this.entries[this.cursor].bytes; }

  // Called before running each frame. The core also caps snapshot size at
  // about 1 MiB. Stop trying until the next timeline if capture fails.
  beforeFrame(machine: { capture_snapshot(): Uint8Array }) {
    if (this.disabled || (this.available && this.entries.at(-1)!.blocks.length < intervalFrames)) return;
    try {
      const bytes = machine.capture_snapshot();
      this.entries.push({ bytes, blocks: [], size: bytes.byteLength });
      this.account(bytes.byteLength);
    } catch {
      this.disable();
    }
  }

  afterFrame(samples: Float32Array) {
    const current = this.entries.at(-1);
    if (!current) return;
    try {
      current.blocks.push(samples.slice());
      current.size += samples.byteLength;
      this.account(samples.byteLength);
    } catch {
      this.disable();
    }
  }

  private account(bytes: number) {
    this.size += bytes;
    while (this.size > budget) this.size -= this.entries.shift()!.size;
    if (!this.available) this.disable();
  }

  private disable() {
    this.entries = [];
    this.size = 0;
    this.disabled = true;
  }

  step() {
    if (!this.available) return;
    if (!this.active) this.cursor = this.entries.length;
    if (!this.cursor) return;
    const { bytes, blocks, size } = this.entries[--this.cursor];
    const pcm = new Float32Array((size - bytes.byteLength) / Float32Array.BYTES_PER_ELEMENT);
    let end = pcm.length;
    for (const block of blocks) {
      for (let i = 0; i < block.length; i += 2) {
        end -= 2;
        pcm[end] = block[i];
        pcm[end + 1] = block[i + 1];
      }
    }
    return { pcm, duration: intervalMs * blocks.length / intervalFrames };
  }

  finish(commit: boolean) {
    // The displayed snapshot becomes the live point. Recapture it before
    // the next forward frame, with fresh audio and no held buttons.
    if (commit && this.active) {
      while (this.entries.length > this.cursor) this.size -= this.entries.pop()!.size;
    }
    this.cursor = -1;
  }
}
