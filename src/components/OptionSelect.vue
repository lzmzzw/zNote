<script setup lang="ts">
export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}
defineProps<{ modelValue?: string; options: SelectOption[]; label: string; compact?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

function onChange(event: Event) {
  emit('update:modelValue', (event.target as HTMLSelectElement).value);
}
</script>

<template>
  <div class="option-select" :class="{ compact }">
    <select :aria-label="label" :value="modelValue ?? ''" @change="onChange">
      <option v-for="option in options" :key="option.value" :value="option.value" :disabled="option.disabled">
        {{ option.label }}
      </option>
    </select>
  </div>
</template>
