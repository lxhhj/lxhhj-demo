import * as C from "cesium";
import {Extent, lonLatToMercator} from "./crs";
import {Lod} from "./tile-scheme";

export interface CameraViewState {
    level: number; //距离当前分辨率最近的LOD
    rect: Extent | null; //可视地面范围的Web墨卡托包围盒
    centerLatitude: number; //视图中心的纬度(弧度)
    metersPerPixel: number; //视图中心的地面分辨率(米/CSS像素)
}

const ellipsoid = C.Ellipsoid.WGS84;

//相机处于过渡状态(页面切换中画布尺寸为0、相机向量未就绪)时无法计算, level 为 NaN
const invalidView = (): CameraViewState => ({level: NaN, rect: null, centerLatitude: NaN, metersPerPixel: NaN});

const isFiniteVector = (v: C.Cartesian3) => Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

//取相机可视地面范围与分辨率, 替代原版的 view.extent / state.resolution
export function computeCameraViewState(
    camera: C.Camera,
    width: number,
    height: number,
    lods: Lod[],
    samplesPerEdge = 9
): CameraViewState {
    if (!(width > 0 && height > 0)) return invalidView();
    if (![camera.positionWC, camera.directionWC, camera.upWC].every(isFiniteVector)) return invalidView();
    const frustum = camera.frustum as C.PerspectiveFrustum;
    //Cesium.PerspectiveFrustum.fovy 已按宽高比换算为竖直方向视场角
    const fovy = Number.isFinite(frustum.fovy) ? frustum.fovy : C.Math.toRadians(60);
    //pickEllipsoid 在画布尺寸为0等过渡状态下会抛 DeveloperError(normalized result is not a number)
    const pick = (x: number, y: number) => {
        try {
            return camera.pickEllipsoid(new C.Cartesian2(x, y), ellipsoid, new C.Cartesian3());
        } catch (error) {
            const canvas = (camera as unknown as {_scene?: {canvas?: HTMLCanvasElement}})._scene?.canvas;
            console.warn("[tsRaster] 跳过本帧可视范围计算", {
                clientWidth: canvas?.clientWidth,
                clientHeight: canvas?.clientHeight,
                fovy: frustum.fovy,
                aspectRatio: frustum.aspectRatio,
                near: frustum.near,
                error,
            });
            return undefined;
        }
    };

    const center = pick(width / 2, height / 2);
    let depth: number;
    let centerLatitude: number;
    if (center) {
        //沿视线方向的深度决定屏幕中心处的像元地面尺寸
        depth = C.Cartesian3.dot(C.Cartesian3.subtract(center, camera.positionWC, new C.Cartesian3()), camera.directionWC);
        centerLatitude = C.Cartographic.fromCartesian(center, ellipsoid)?.latitude ?? camera.positionCartographic.latitude;
    } else {
        depth = camera.positionCartographic.height;
        centerLatitude = camera.positionCartographic.latitude;
    }
    depth = Number.isFinite(depth) ? Math.max(depth, 1) : 1;
    const metersPerPixel = (2 * depth * Math.tan(fovy / 2)) / height;

    //Web墨卡托在纬度 phi 处的尺度因子为 1/cos(phi)
    const resolution = metersPerPixel / Math.max(Math.cos(centerLatitude), 1e-3);
    const level = C.Math.clamp(Math.round(Math.log2(lods[0].resolution / resolution)), 0, lods.length - 1);

    //采样屏幕网格点, 求可视地面范围的包围盒
    let xmin = Infinity,
        ymin = Infinity,
        xmax = -Infinity,
        ymax = -Infinity;
    let hits = 0;
    for (let i = 0; i < samplesPerEdge; i++) {
        for (let j = 0; j < samplesPerEdge; j++) {
            const point = pick((width * i) / (samplesPerEdge - 1), (height * j) / (samplesPerEdge - 1));
            if (!point) continue;
            const cartographic = C.Cartographic.fromCartesian(point, ellipsoid);
            if (!cartographic) continue;
            const [x, y] = lonLatToMercator(cartographic.longitude, cartographic.latitude);
            xmin = Math.min(xmin, x);
            xmax = Math.max(xmax, x);
            ymin = Math.min(ymin, y);
            ymax = Math.max(ymax, y);
            hits++;
        }
    }
    return {
        level,
        rect: hits ? {xmin, ymin, xmax, ymax} : null,
        centerLatitude,
        metersPerPixel,
    };
}

export function rectCenter(rect: Extent): [number, number] {
    return [(rect.xmin + rect.xmax) / 2, (rect.ymin + rect.ymax) / 2];
}
