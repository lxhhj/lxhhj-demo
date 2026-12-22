import {createRasterReprojectContext, rasterReprojectExtentSplit} from "./raster.worker";
import type {RasterProjectSplitParams} from "./reproject-split";

interface EntryMessage {
    id: number;
    type: "createContext" | "split";
    opts?: RasterProjectSplitParams;
}

//标准 Vite Worker 入口: 按需创建重投影上下文(MessagePort)或执行重投影切片
//lib.dom 下 self 被推断为 Window, 这里按 Worker 全局作用域使用
const scope = self as unknown as {
    onmessage: ((e: MessageEvent<EntryMessage>) => void) | null;
    postMessage: (message: unknown, transfer?: Transferable[]) => void;
};

scope.onmessage = async (e: MessageEvent<EntryMessage>) => {
    const {id, type} = e.data;
    try {
        if (type === "createContext") {
            const {result} = await createRasterReprojectContext();
            scope.postMessage({id, type: "context", port: result.port}, [result.port]);
        } else {
            const result = await rasterReprojectExtentSplit(e.data.opts);
            scope.postMessage({id, type: "split", result});
        }
    } catch (error) {
        scope.postMessage({id, type: "error", error: error instanceof Error ? error.message : String(error)});
    }
};
