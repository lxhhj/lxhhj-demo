<template>
  <teleport to="body">
    <div class="ybPanl-area">
      <div class="time-player">
        <button type="button" class="play-icon" :class="playing ? 'icon-pause' : 'icon-play'"
                :aria-label="playing ? '暂停' : '播放'" @click="toggle"/>
        <div class="track">
          <el-slider :model-value="current" :disabled="playing || total <= 0" :show-tooltip="false"
                     :min="start" :max="end" :step="step" aria-label="时间" @update:model-value="seek"/>
          <div class="tip-area">
            <div class="tip" :style="{left: progress}">{{ format(current) }}</div>
            <div class="min-val">{{ format(start) }}</div>
            <div class="max-val">{{ format(end) }}</div>
          </div>
        </div>
        <el-select class="tip-area-select" v-model="speed" size="small" :disabled="playing"
                   aria-label="播放倍速" @change="stop">
          <el-option v-for="s in speeds" :key="s" :label="`${s}x`" :value="s"/>
        </el-select>
        <button type="button" class="refresh-btn" title="重置" aria-label="重置" @click="reset">
          <el-icon><Refresh/></el-icon>
        </button>
      </div>
    </div>
  </teleport>
</template>

<script lang="ts" setup>
import {computed, onBeforeUnmount, ref, watch} from 'vue'
import {Refresh} from '@element-plus/icons-vue'

//沿用原版 ybPanl 的外观; 时间值直接使用数据单位, 由父组件提供格式化函数
const props = withDefaults(defineProps<{
  start: number
  end: number
  step?: number
  value?: number
  format: (value: number) => string
  duration?: number //1x 速度下播放完整个区间的时间(秒)
}>(), {step: 1, duration: 36})

const emit = defineEmits<{
  (e: 'change', value: number, seek: boolean): void
}>()

const speeds = [0.5, 1, 2, 3]
const speed = ref(1)
const playing = ref(false)
const current = ref(props.value ?? props.start)
const total = computed(() => Math.max(0, props.end - props.start))
const progress = computed(() => total.value ? `${(current.value - props.start) / total.value * 100}%` : '0%')
let timer: ReturnType<typeof setInterval> | undefined

//父组件外部改值(切换数据源等)时同步, 播放中以面板为准
watch(() => [props.value, props.start], () => {
  if (!playing.value) current.value = props.value ?? props.start
})
watch(() => [props.start, props.end], reset)
let seekTarget: number | undefined
watch(current, value => {
  emit('change', value, value === seekTarget)
  seekTarget = undefined
})

function stop() {
  playing.value = false
  clearInterval(timer)
  timer = undefined
}
function toggle() {
  if (playing.value) return stop()
  if (total.value <= 0) return
  if (current.value >= props.end) current.value = props.start
  playing.value = true
  const advance = total.value / (props.duration * 60)
  timer = setInterval(() => {
    current.value = Math.min(props.end, current.value + advance)
    if (current.value >= props.end) stop()
  }, 1000 / 60 / speed.value)
}
function seek(value: number | number[]) {
  if (typeof value === 'number' && !playing.value) {
    const target = Math.min(props.end, Math.max(props.start, value))
    if (target === current.value) return
    seekTarget = target
    current.value = target
  }
}
function reset() {
  stop()
  current.value = props.start
}
onBeforeUnmount(stop)
</script>

<style lang="scss" scoped>
.ybPanl-area {
  position: fixed;
  bottom: 50px;
  left: 50%;
  transform: translateX(-50%);
  width: min(869px, 96vw);
  height: 55px;
  background-color: rgba(0, 31, 50, 0.5);
  padding: 0 5px 10px;
  box-sizing: border-box;
  pointer-events: auto;
}

.time-player {
  display: flex;
  align-items: center;
  height: 100%;
  padding-top: 5px;
  box-sizing: border-box;

  button {
    flex: none;
    margin-left: 10px;
    padding: 0;
    border: 0;
    background: transparent;
    cursor: pointer;
  }

  .play-icon {
    width: 22px;
    height: 22px;

    &.icon-play {
      background: url('@/assets/images/playeCircle.png') no-repeat center/cover;
    }
    &.icon-pause {
      background: url('@/assets/images/pauseCircle.png') no-repeat center/cover;
    }
  }

  .track {
    position: relative;
    flex: 1;
    min-width: 0;
    margin-left: 10px;
  }

  :deep(.el-slider) {
    --el-slider-disabled-color: #409eff;

    .el-slider__button {
      width: 11px;
      height: 11px;
      border: 2px solid #2ea5ff;
    }
  }

  .tip-area {
    position: absolute;
    top: 50%;
    width: 100%;
    pointer-events: none;
    font-size: 12px;
    color: #fff;
    white-space: nowrap;

    .tip {
      position: absolute;
      top: 46px;
      z-index: 1;
      padding: 0 3px;
      transform: translate(-50%, calc(-100% - 20px));
      background: #2ea5ff;
      filter: drop-shadow(0 0 2px black);
      border-radius: 50px;

      &::before {
        content: '';
        position: absolute;
        left: 50%;
        top: -18px;
        border: 10px solid transparent;
        border-right-color: #2ea5ff;
        border-bottom-color: #2ea5ff;
        transform: translate(-50%, 50%) rotate(-135deg) scale(0.5);
      }
    }

    .min-val, .max-val {
      position: absolute;
      top: 10px;
    }
    .min-val { left: 0; }
    .max-val { right: 0; }
  }

  .tip-area-select {
    width: 44px;
    margin-left: 15px;

    :deep(.el-select__suffix) {
      display: none;
    }
  }

  .refresh-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    color: #66c2ff;
    font-size: 16px;

    &:hover { color: #fff; }
  }
}
</style>
