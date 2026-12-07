<script setup lang="ts">
import { ChevronRight, ChevronLeft } from 'lucide-vue-next';
import OptionSelect from './OptionSelect.vue';
import { encodingOptions, type DisplayMode } from '../document';

defineProps<{
  isMarkdown: boolean;
  isCsv: boolean;
  focusMode: boolean;
  outlineCollapsed: boolean;
  gutterWidth: number;
  large: boolean;
  busy: boolean;
  mode: DisplayMode;
  position: string;
  count: number;
  encoding?: string;
}>();

const emit = defineEmits<{
  'toggle-outline': [];
  encoding: [value: string];
}>();
</script>

<template>
  <footer>
    <button
      v-if="isMarkdown && !focusMode"
      class="outline-toggle"
      :style="{ width: `${gutterWidth}px` }"
      :aria-label="outlineCollapsed ? '展开文档大纲' : '收起文档大纲'"
      :aria-expanded="!outlineCollapsed"
      @click="emit('toggle-outline')"
    >
      <ChevronRight v-if="outlineCollapsed" :size="17" /><ChevronLeft v-else :size="17" />
    </button>
    <span v-if="large" class="large-file-status" role="status"
      >{{ isCsv ? '大 CSV · 后台解析' : '大文件 · TXT 显示' }}；单文件上限 100 MiB，会话上限 256 MiB。</span
    >
    <span v-if="busy" class="file-status" role="status">处理中</span>
    <div id="csv-status-slot" v-show="isCsv && mode !== 'source'"></div>
    <span v-if="!isCsv || mode === 'source'">{{ position }}</span
    ><span>{{ count.toLocaleString() }} 字符</span
    ><OptionSelect
      label="保存编码"
      compact
      :model-value="encoding"
      :options="encodingOptions"
      @update:model-value="emit('encoding', $event)"
    />
  </footer>
</template>
