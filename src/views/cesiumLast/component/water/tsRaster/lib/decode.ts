import {TypedArray} from "geotiff";
import DecodeWorker from "./decode-worker?worker"; // 导入脚本作为worker
let ctx: ReturnType<typeof initWorker>;
function initWorker() {
    const newTaskId = (() => {
        let id = 0;
        return () => ++id;
    })();
    const worker = new DecodeWorker();
    const taskMap = new Map<
        number,
        {
            resolve: (p?: any) => void;
            reject: (e?: any) => void;
        }
    >();
    worker.onmessage = (e) => {
        const msg = e.data as { taskId: number; type: string; data: any; status: "success" | "error"; error?: any };
        const job = taskMap.get(msg.taskId);
        if (!job) return;
        taskMap.delete(msg.taskId);
        if (msg.status === "success") {
            job.resolve(msg.data);
        } else {
            job.reject(msg.error);
        }
    };
    const invoke = (type: "tiffToArrayBuffer" | "tiffToArrayBufferUV", rawFileArrayBuffer: ArrayBuffer) => {
        const taskId = newTaskId();
        const promise = new Promise<TypedArray>((resolve, reject) => {
            taskMap.set(taskId, {resolve, reject});
        });
        worker.postMessage(
            {
                taskId,
                type,
                data: rawFileArrayBuffer,
            },
            [rawFileArrayBuffer]
        );
        return promise;
    };
    return {
        tiffToArrayBuffer: (raw: ArrayBuffer) => invoke("tiffToArrayBuffer", raw),
        tiffToArrayBufferUV: (raw: ArrayBuffer) => invoke("tiffToArrayBufferUV", raw),
    };
}
function getCtx() {
    if (!ctx) ctx = initWorker();
    return ctx;
}
export function tiffToArrayBuffer(rawFileArrayBuffer: ArrayBuffer) {
    return getCtx().tiffToArrayBuffer(rawFileArrayBuffer);
}
export function tiffToArrayBufferUV(rawFileArrayBuffer: ArrayBuffer) {
    return getCtx().tiffToArrayBufferUV(rawFileArrayBuffer);
}
