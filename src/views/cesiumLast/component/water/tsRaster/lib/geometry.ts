import {Extent} from "./crs";

//计算多个点[x,y][]的extent
export function calcCoordsExtent(points: number[][]): Extent {
    let xmin = Infinity,
        ymin = Infinity,
        xmax = -Infinity,
        ymax = -Infinity;
    for (let i = points.length; i--; ) {
        const [x, y] = points[i];
        xmin = Math.min(xmin, x);
        xmax = Math.max(xmax, x);
        ymin = Math.min(ymin, y);
        ymax = Math.max(ymax, y);
    }
    return {
        xmin,
        ymin,
        xmax,
        ymax,
    };
}

//计算三角形的extent
export function calcTriangleExtent(p1: number[], p2: number[], p3: number[]): Extent {
    return {
        xmin: Math.min.call(null, p1[0], p2[0], p3[0]),
        xmax: Math.max.call(null, p1[0], p2[0], p3[0]),
        ymin: Math.min.call(null, p1[1], p2[1], p3[1]),
        ymax: Math.max.call(null, p1[1], p2[1], p3[1]),
    };
}

//返回两个extent相交范围
export function extentIntersection(extent1: Extent, extent2: Extent): Extent | null {
    const xmin = Math.max(extent1.xmin, extent2.xmin);
    const ymin = Math.max(extent1.ymin, extent2.ymin);
    const xmax = Math.min(extent1.xmax, extent2.xmax);
    const ymax = Math.min(extent1.ymax, extent2.ymax);
    return xmax > xmin && ymax > ymin
        ? {
            xmin,
            ymin,
            xmax,
            ymax,
        }
        : null;
}

//两个extent是否相交(含边界)
export function extentIntersects(a: Extent, b: Extent) {
    return a.xmin <= b.xmax && a.xmax >= b.xmin && a.ymin <= b.ymax && a.ymax >= b.ymin;
}

//多边形有向面积的2倍
export function polygonDoubleArea(points: number[][]) {
    let area = 0;
    for (let i = 0, n = points.length; i < n; i++) {
        const [x1, y1] = points[i];
        const [x2, y2] = points[(i + 1) % n];
        area += x1 * y2 - x2 * y1;
    }
    return area;
}

//Sutherland-Hodgman: 用轴对齐矩形裁剪多边形, 输入为凸多边形时输出也是凸多边形, 空数组表示不相交
export function clipConvexPolygonByRect(
    points: number[][],
    xmin: number,
    ymin: number,
    xmax: number,
    ymax: number
): number[][] {
    const clipEdge = (
        input: number[][],
        inside: (p: number[]) => boolean,
        intersect: (a: number[], b: number[]) => number[]
    ) => {
        const output = [] as number[][];
        for (let i = 0; i < input.length; i++) {
            const cur = input[i];
            const prev = input[(i + input.length - 1) % input.length];
            const curIn = inside(cur);
            const prevIn = inside(prev);
            if (curIn) {
                if (!prevIn) output.push(intersect(prev, cur));
                output.push(cur);
            } else if (prevIn) {
                output.push(intersect(prev, cur));
            }
        }
        return output;
    };
    const lerp = (a: number[], b: number[], t: number) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const crossX = (a: number[], b: number[], x: number) => lerp(a, b, (x - a[0]) / (b[0] - a[0]));
    const crossY = (a: number[], b: number[], y: number) => lerp(a, b, (y - a[1]) / (b[1] - a[1]));
    let polygon = points;
    if (!polygon.length) return polygon;
    polygon = clipEdge(polygon, (p) => p[0] >= xmin, (a, b) => crossX(a, b, xmin));
    if (!polygon.length) return polygon;
    polygon = clipEdge(polygon, (p) => p[0] <= xmax, (a, b) => crossX(a, b, xmax));
    if (!polygon.length) return polygon;
    polygon = clipEdge(polygon, (p) => p[1] >= ymin, (a, b) => crossY(a, b, ymin));
    if (!polygon.length) return polygon;
    polygon = clipEdge(polygon, (p) => p[1] <= ymax, (a, b) => crossY(a, b, ymax));
    return polygon;
}
