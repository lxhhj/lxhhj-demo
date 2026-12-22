<template>
  <div class="wrapper">
    <div class="item" v-for="item in breaks" :key="item.min" :style="{'--color': item.color }">
      <span class="icon"></span>
      <span class="text">{{ item.min?.toFixed(2) }}</span>
    </div>
    <span style="margin-left: 25px;transform: translateY(50%);">{{ max }}</span>
  </div>
</template>

<script setup lang="ts">
import {ref, computed, watch} from "vue"
import {formatClassBreaks, type ClassBreakColorMapping} from "./lib/color-mapping"

const props = defineProps<{
  data: ClassBreakColorMapping | null;
}>();

const breaks = ref<{ min: number; max: number; color: string }[]>([]);
const max = computed(() => {
  const arr = breaks.value
  if (!arr?.length) return ''
  const value = arr.slice(-1)[0].max
  //最后一段的上界可以是 Infinity
  return Number.isFinite(value) ? value.toFixed(2) : '∞'
})

watch(() => props.data, () => {
  if (!props.data) return
  breaks.value = formatClassBreaks(props.data.breaks)
}, {immediate: true})

</script>

<style lang="scss" scoped>
.wrapper {
  display: flex;
  flex-direction: column-reverse;
  padding: 0 20px;
  margin-bottom: 10px;

  .item {
    display: flex;
    align-items: flex-start;
  }

  .icon {
    width: 20px;
    height: 30px;
    display: inline-block;
    background-color: var(--color);
    margin-right: 5px;
  }

  .text {
    transform: translateY(24px);
  }
}
</style>
