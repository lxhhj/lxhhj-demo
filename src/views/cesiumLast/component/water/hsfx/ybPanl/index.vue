<template>
  <teleport to="body">
    <div class="ybPanl-area">
      <div class="time-player">
        <button type="button" class="play-icon" :class="playing ? 'icon-pause' : 'icon-play'"
                :aria-label="playing ? '暂停' : '播放'" @click="emit('toggle')"/>
        <div class="track">
          <el-slider :model-value="current" :disabled="playing || !total" :show-tooltip="false"
                     :min="0" :max="total || 1" :step="3600" aria-label="预报时间" @update:model-value="seek"/>
          <div class="tip-area">
            <div class="tip" :style="{left: progress}">{{ formatTime(current) }}</div>
            <div class="min-val">{{ startLabel }}</div>
            <div class="max-val">{{ endLabel }}</div>
          </div>
        </div>
        <el-select class="tip-area-select" :model-value="rate" size="small" :disabled="playing"
                   aria-label="播放倍速" @change="emit('rate', $event)">
          <el-option v-for="speed in speeds" :key="speed" :label="`${speed}x`" :value="speed"/>
        </el-select>
        <button type="button" class="refresh-btn" title="重置" aria-label="重置" @click="emit('reset')">
          <el-icon><Refresh/></el-icon>
        </button>
      </div>
    </div>
  </teleport>
</template>

<script lang="ts" setup>
import {computed} from 'vue'
import {Refresh} from '@element-plus/icons-vue'
import moment from 'moment'

const props = withDefaults(defineProps<{
  time: number
  duration: number
  playing: boolean
  rate?: number
}>(), {rate: 1})

const emit = defineEmits<{
  (e: 'seek', seconds: number): void
  (e: 'toggle'): void
  (e: 'rate', value: number): void
  (e: 'reset'): void
}>()

const speeds = [0.5, 1, 2, 3]
const total = computed(() => Number.isFinite(props.duration) ? Math.max(0, props.duration) : 0)
const current = computed(() => Math.min(total.value, Math.max(0, props.time || 0)))
const progress = computed(() => total.value ? `${current.value / total.value * 100}%` : '0%')

// 仅将父组件的相对秒换算为显示时间，不在面板内推进时钟。
const start = moment('2020-01-01 08:00', 'YYYY-MM-DD HH:mm').valueOf()
const formatTime = (seconds: number) => moment(start + seconds * 1000).format('YYYY-MM-DD HH:mm')
const startLabel = formatTime(0)
const endLabel = computed(() => formatTime(total.value))

function seek(value: number | number[]) {
  if (typeof value === 'number' && !props.playing && total.value > 0) {
    emit('seek', Math.min(total.value, Math.max(0, value)))
  }
}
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
