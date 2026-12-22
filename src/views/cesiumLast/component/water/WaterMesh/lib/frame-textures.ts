/** 每个渲染上下文独占两个物理槽；帧号是内容标识，不能依赖 packed 数组地址。 */
export class FrameTextures<T> {
    private a = -1;
    private b = -1;
    private same = false;

    constructor(private left: T, private right: T, private upload: (texture: T, id: number) => void) {}

    get first() { return this.left; }
    get second() { return this.same ? this.left : this.right; }

    update(i: number, j: number) {
        // 前进、回退或反转时，先把仍需要的帧移到目标槽，再覆盖缺失帧。
        if (this.b === i || (i !== j && this.a === j)) {
            [this.left, this.right] = [this.right, this.left];
            [this.a, this.b] = [this.b, this.a];
        }
        if (this.a !== i) {
            this.upload(this.left, i);
            this.a = i;
        }
        // 仅同帧时两个采样器指向同一纹理；blend=0 也可能需要另一帧判湿。
        this.same = i === j;
        if (!this.same && this.b !== j) {
            this.upload(this.right, j);
            this.b = j;
        }
    }
}
