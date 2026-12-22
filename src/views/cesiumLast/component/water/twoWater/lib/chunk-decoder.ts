import type { DecodeResult } from "./lerc.worker";

/** 每层独占 Worker；销毁时同时中止网络请求和等待回包的任务。 */
export class ChunkDecoder {
  private controller = new AbortController();
  readonly signal = this.controller.signal;
  private worker = new Worker(new URL("./lerc.worker.ts", import.meta.url), { type: "module" });
  private seq = 0;
  private pending = new Map<number, { resolve: (data: DecodeResult) => void; reject: (error: Error) => void }>();

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<DecodeResult>) => {
      this.pending.get(data.taskId)?.resolve(data);
      this.pending.delete(data.taskId);
    };
    this.worker.onerror = this.worker.onmessageerror = () => this.destroy(new Error("LERC Worker failed"));
  }

  async decode(url: string) {
    const resp = await fetch(url, { signal: this.signal });
    if (!resp.ok) throw new Error(`fetch ${url} -> ${resp.status}`);
    const bytes = await resp.arrayBuffer();
    this.signal.throwIfAborted();
    const taskId = ++this.seq;
    const result = await new Promise<DecodeResult>((resolve, reject) => {
      this.pending.set(taskId, { resolve, reject });
      try {
        this.worker.postMessage({ taskId, bytes }, [bytes]);
      } catch (error) {
        this.pending.delete(taskId);
        reject(error);
      }
    });
    if (!result.ok || !result.pixels) throw new Error(result.error || "decode failed");
    return { ...result, pixels: result.pixels };
  }

  destroy(error: Error = new DOMException("Layer disposed", "AbortError")) {
    if (this.signal.aborted) return;
    this.controller.abort(error);
    this.worker.terminate();
    for (const task of this.pending.values()) task.reject(error);
    this.pending.clear();
  }
}
