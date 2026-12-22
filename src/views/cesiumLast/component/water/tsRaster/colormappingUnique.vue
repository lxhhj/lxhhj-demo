<template>
  <div class="wrapper">
    <div class="item" v-for="item in items" :key="item.value">
      <span class="icon" :style="{background: item.color}"></span>
      <span class="text">{{ item.label ?? item.value }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import {computed} from "vue"
import type {UniqueValueColorMapping} from "./lib/color-mapping"

const props = defineProps<{
  data: UniqueValueColorMapping | null;
}>();

//唯一值图例(原版没有): 按录入顺序分两列排列
const items = computed(() => (props.data?.mapping ?? []).filter((i) => i.enable !== false))
</script>

<style lang="scss" scoped>
.wrapper {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px 10px;
  padding: 0 20px 10px;
  max-height: 420px;
  overflow-y: auto;

  .item {
    display: flex;
    align-items: center;
    min-width: 0;
    font-size: 11px;
  }

  .icon {
    width: 20px;
    height: 14px;
    flex: none;
    display: inline-block;
    margin-right: 5px;
  }

  .text {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}
</style>
