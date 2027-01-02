/**
 * Streamed PCM16 playback through one AudioWorklet that reads a ring buffer.
 *
 * Never schedule one AudioBufferSourceNode per streamed chunk instead. Chrome 152, the engine
 * of Electron 44, sometimes replaces the start of such a chunk with one 128-sample render block
 * repeated about 100 times, heard as a beep or a sustained tone
 * (https://issues.chromium.org/issues/557605837). A single node that plays continuously is not
 * affected.
 */

const PROCESSOR_NAME = "paseo-pcm-stream";
const FLUSH_MESSAGE = "flush";
/** Gemini Live sends a whole spoken turn in a burst, so the buffer holds minutes of audio. */
const BUFFER_SECONDS = 120;

// Runs in the AudioWorkletGlobalScope: plain JavaScript, no imports. A chunk that would
// overflow the ring drops the oldest audio.
const PROCESSOR_SOURCE = `
class PcmStreamProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.ring = new Int16Array(options.processorOptions.capacity);
    this.read = 0;
    this.size = 0;
    this.port.onmessage = (event) => {
      if (event.data === "${FLUSH_MESSAGE}") {
        this.size = 0;
        return;
      }
      const samples = new Int16Array(event.data);
      const ring = this.ring;
      let write = (this.read + this.size) % ring.length;
      for (let i = 0; i < samples.length; i += 1) {
        ring[write] = samples[i];
        write = write + 1 === ring.length ? 0 : write + 1;
      }
      this.size += samples.length;
      if (this.size > ring.length) {
        this.read = write;
        this.size = ring.length;
      }
    };
  }

  process(_inputs, outputs) {
    const channel = outputs[0][0];
    const ring = this.ring;
    for (let i = 0; i < channel.length; i += 1) {
      if (this.size === 0) {
        channel[i] = 0;
        continue;
      }
      channel[i] = ring[this.read] / 32768;
      this.read = this.read + 1 === ring.length ? 0 : this.read + 1;
      this.size -= 1;
    }
    return true;
  }
}
registerProcessor("${PROCESSOR_NAME}", PcmStreamProcessor);
`;

export interface PcmStreamPlayer {
  /** Resolves once the worklet runs, or failed to start; `push` throws the failure from then on. */
  readonly ready: Promise<void>;
  /**
   * Queues 16-bit little-endian mono PCM at the context's sample rate, right after the audio
   * pushed before it. Returns the milliseconds until everything queued has played.
   */
  push(pcm: Uint8Array): number;
  /** Drops everything queued and not played yet. */
  flush(): void;
  /** Disconnects the worklet. The context stays open; it belongs to the caller. */
  close(): void;
}

export function createPcmStreamPlayer(context: BaseAudioContext): PcmStreamPlayer {
  let node: AudioWorkletNode | null = null;
  let pending: ArrayBuffer[] = [];
  let failure: unknown = null;
  let closed = false;
  // When the audio queued so far finishes, in context time.
  let endTime = 0;

  async function start(): Promise<void> {
    const moduleUrl = URL.createObjectURL(
      new Blob([PROCESSOR_SOURCE], { type: "application/javascript" }),
    );
    try {
      await context.audioWorklet.addModule(moduleUrl);
    } catch (error) {
      failure = error;
      pending = [];
      return;
    } finally {
      URL.revokeObjectURL(moduleUrl);
    }
    if (closed) return;
    node = new AudioWorkletNode(context, PROCESSOR_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { capacity: context.sampleRate * BUFFER_SECONDS },
    });
    node.connect(context.destination);
    for (const buffer of pending) node.port.postMessage(buffer, [buffer]);
    pending = [];
  }
  const ready = start();

  return {
    ready,

    push(pcm) {
      if (failure) throw failure;
      const now = context.currentTime;
      const sampleCount = Math.floor(pcm.byteLength / 2);
      if (sampleCount === 0) return Math.max(0, endTime - now) * 1000;
      const samples = new Int16Array(sampleCount);
      new Uint8Array(samples.buffer).set(pcm.subarray(0, sampleCount * 2));
      if (node) node.port.postMessage(samples.buffer, [samples.buffer]);
      else pending.push(samples.buffer);
      endTime = Math.max(endTime, now) + sampleCount / context.sampleRate;
      return (endTime - now) * 1000;
    },

    flush() {
      endTime = 0;
      pending = [];
      node?.port.postMessage(FLUSH_MESSAGE, []);
    },

    close() {
      closed = true;
      pending = [];
      node?.port.close();
      node?.disconnect();
      node = null;
    },
  };
}
