import type {RasterProjectSplitParams} from "./reproject-split";
import type {RasterTileSplitResult} from "./raster-messages";

interface Pending {
    resolve: (value: any) => void;
    reject: (error: any) => void;
}

/**
 * 栅格线程池(替代原版的 ArcGIS worker):
 * 线程常驻, 每个数据源创建一组重投影上下文(MessagePort), 切换数据源时仅关闭旧上下文。
 */
export class RasterWorkerPool {
    private workers: Worker[] = [];
    private seq = 0;
    private pending = new Map<number, Pending>();
    private destroyed = false;

    constructor(count: number) {
        const n = Math.max(1, count | 0);
        for (let i = 0; i < n; i++) {
            //构造参数须为静态字面量, Vite 才能识别并打包 worker 入口
            const worker = new Worker(new URL("./raster-worker-entry.ts", import.meta.url), {type: "module"});
            worker.onmessage = ({data}) => {
                const job = this.pending.get(data.id);
                if (!job) return;
                this.pending.delete(data.id);
                if (data.type === "error") job.reject(new Error(data.error));
                else job.resolve(data);
            };
            worker.onerror = (e) => this.fail(e.message || "栅格线程异常");
            this.workers.push(worker);
        }
    }

    get count() {
        return this.workers.length;
    }

    //每个线程创建一个重投影上下文
    createContexts(): Promise<MessagePort[]> {
        return Promise.all(
            this.workers.map((worker) => this.request(worker, "createContext").then((r) => r.port as MessagePort))
        );
    }

    //重投影切片(耗时, 放在第一个线程执行)
    split(opts: RasterProjectSplitParams): Promise<RasterTileSplitResult> {
        return this.request(this.workers[0], "split", opts).then((r) => r.result);
    }

    private request(worker: Worker, type: "createContext" | "split", opts?: RasterProjectSplitParams) {
        if (this.destroyed) return Promise.reject(new DOMException("栅格线程已销毁", "AbortError"));
        const id = ++this.seq;
        return new Promise<any>((resolve, reject) => {
            this.pending.set(id, {resolve, reject});
            worker.postMessage({id, type, opts});
        });
    }

    private fail(message: string) {
        Array.from(this.pending.values()).forEach((job) => job.reject(new Error(message)));
        this.pending.clear();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.fail("已取消");
        this.workers.forEach((worker) => worker.terminate());
        this.workers = [];
    }
}
