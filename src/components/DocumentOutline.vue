<script setup lang="ts">
import { computed } from 'vue';
import { ChevronDown, ChevronRight } from 'lucide-vue-next';
import { visibleOutline, type OutlineNode } from '../outline';

const props = defineProps<{ headings: OutlineNode[]; collapsed: string[]; currentKey?: string }>();
const emit = defineEmits<{ toggle: [key: string]; select: [heading: OutlineNode] }>();
const collapsedKeys = computed(() => new Set(props.collapsed));
const visibleHeadings = computed(() => visibleOutline(props.headings, collapsedKeys.value));
</script>

<template>
  <aside class="sidebar">
    <div class="section-title outline-title">文档大纲</div>
    <nav class="outline" aria-label="文档大纲">
      <div v-for="h in visibleHeadings" :key="h.key" class="outline-row" :class="{ current: h.key === currentKey }" :style="{ paddingLeft: `${h.depth * 14}px` }">
        <button v-if="h.children.length" class="outline-disclosure" :aria-label="`${collapsedKeys.has(h.key) ? '展开' : '折叠'} ${h.title}`" :aria-expanded="!collapsedKeys.has(h.key)" @click="emit('toggle', h.key)">
          <ChevronRight v-if="collapsedKeys.has(h.key)" :size="13" /><ChevronDown v-else :size="13" />
        </button>
        <span v-else class="outline-disclosure-placeholder" aria-hidden="true"></span>
        <button class="outline-link" :title="h.title" :aria-current="h.key === currentKey ? 'location' : undefined" @click="emit('select', h)">{{ h.title }}</button>
      </div>
      <p v-if="!headings.length" class="outline-empty">暂无标题</p>
    </nav>
  </aside>
</template>
