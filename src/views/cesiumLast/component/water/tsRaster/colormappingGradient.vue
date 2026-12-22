<template>
  <div class="wrapper">
    <span>{{ valueRange?.[0]?.toFixed(2) }}</span>
    <img :src="src"/>
    <span>{{ valueRange?.[1]?.toFixed(2) }}</span>
  </div>
</template>

<script setup lang="ts">
import {ref, watch} from "vue"
import type {GradientColorMapping} from "./lib/color-mapping"
import type {PartialOptional} from "./lib/global"

const props = defineProps<{
  data: PartialOptional<GradientColorMapping, 'valueRange'> | null
}>();
const src = ref("");
const valueRange = ref<number[]>();

const createGradientColorMappingFromStops = (stopDef, width, height) => {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  canvas.height = Math.floor(height ?? 1);
  canvas.width = Math.floor(width ?? 128);
  let stops;
  if (typeof stopDef[0] === "string") {
    const length = stopDef.length + 1;
    stops = new Array(stopDef.length).fill(0).map((_, index) => {
      return {
        value: (index + 1) / length,
        color: stopDef[index] as string,
      };
    });
  } else {
    stops = ([...stopDef]).sort((a, b) => a.value - b.value);
  }
  if (!stops.length) throw new Error("GradientColorRamp参数错误");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const gradient = ctx.createLinearGradient(0, 0, canvas.width, 0);
  for (let {value, color} of stops) {
    gradient.addColorStop(value, color);
  }
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("png");
}

watch(() => props.data, () => {
  if (!props.data) return
  const d = props.data
  valueRange.value = d.valueRange;
  src.value = Array.isArray(d.stops) ? createGradientColorMappingFromStops(d.stops, 128, 32) : d.stops;
}, {immediate: true})
</script>

<style lang="scss" scoped>
.wrapper {
  display: flex;
  align-items: center;
  padding: 10px;

  img {
    display: block;
    width: 128px;
    height: 20px;
    object-fit: fill;
    margin: 0 10px;
  }
}
</style>
