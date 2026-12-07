<script setup lang="ts">
import {
  FilePlus2,
  FolderOpen,
  Save,
  Download,
  Search,
  X,
  ChevronRight,
  Minus,
  Square,
  Copy,
  Scissors,
  ClipboardPaste,
  Settings,
  RefreshCw,
  Focus,
  Info,
  WrapText,
  FileText,
  Table2,
  FileJson,
} from 'lucide-vue-next';
import type { NoteFormat } from '../document';

export type MenuName = 'file' | 'edit' | 'format' | 'help' | null;

defineProps<{
  menu: MenuName;
  modifierLabel: string;
  isMac: boolean;
  native: boolean;
  maximized: boolean;
  busy: boolean;
  large: boolean;
  canExport: boolean;
  focusMode: boolean;
  sourceWrapping: boolean;
  displayMenu: 'enabled' | 'disabled';
  conversionMenu: 'enabled' | 'disabled' | 'hidden';
  isMarkdown: boolean;
  isCsv: boolean;
  checkingUpdate: boolean;
  downloadingUpdate: boolean;
  updateProgress: number | null;
  appVersion: string;
  activeName: string;
  activeNeedsSave: boolean;
}>();

const emit = defineEmits<{
  'toggle-menu': [value: MenuName];
  'close-menu': [];
  'new-note': [];
  'open-file': [];
  'save-note': [saveAs: boolean];
  'export-format': [format: 'docx' | 'pdf'];
  clipboard: [action: 'copy' | 'cut' | 'paste'];
  'search-panel': [];
  'toggle-focus': [];
  'toggle-wrapping': [];
  'display-as': [format: Exclude<NoteFormat, 'txt'>];
  'change-format': [format: Exclude<NoteFormat, 'txt'>];
  'open-settings': [kind: 'general' | 'markdown' | 'csv'];
  'check-updates': [];
  'open-about': [];
  minimize: [];
  'toggle-maximize': [];
  'close-window': [];
}>();
</script>

<template>
  <div class="titlebar" data-tauri-drag-region>
    <img class="titlebar-icon" src="/znote.svg" alt="" width="20" height="20" data-tauri-drag-region />
    <nav class="app-menu" aria-label="主菜单">
      <div class="menu-group">
        <button :aria-expanded="menu === 'file'" @click="emit('toggle-menu', 'file')">文件</button>
        <div v-if="menu === 'file'" class="menu-popup">
          <button
            @click="
              emit('close-menu');
              emit('new-note');
            "
          >
            <FilePlus2 :size="15" />新建 <kbd>{{ modifierLabel }}+N</kbd></button
          ><button
            :disabled="busy"
            @click="
              emit('close-menu');
              emit('open-file');
            "
          >
            <FolderOpen :size="15" />打开 <kbd>{{ modifierLabel }}+O</kbd></button
          ><button
            :disabled="busy"
            @click="
              emit('close-menu');
              emit('save-note', false);
            "
          >
            <Save :size="15" />保存 <kbd>{{ modifierLabel }}+S</kbd></button
          ><button
            :disabled="busy"
            @click="
              emit('close-menu');
              emit('save-note', true);
            "
          >
            <Save :size="15" />另存为 <kbd>{{ modifierLabel }}+Shift+S</kbd>
          </button>
          <hr />
          <details class="export-submenu">
            <summary><Download :size="15" />导出 <ChevronRight :size="14" class="export-chevron" /></summary>
            <button :disabled="!canExport" class="menu-subitem" @click="emit('export-format', 'docx')">
              Word (.docx)</button
            ><button :disabled="!canExport" class="menu-subitem" @click="emit('export-format', 'pdf')">
              PDF (.pdf)
            </button>
          </details>
        </div>
      </div>
      <div class="menu-group">
        <button :aria-expanded="menu === 'edit'" @click="emit('toggle-menu', 'edit')">编辑</button>
        <div v-if="menu === 'edit'" class="menu-popup">
          <button @click="emit('clipboard', 'copy')">
            <Copy :size="15" />复制 <kbd>{{ modifierLabel }}+C</kbd></button
          ><button @click="emit('clipboard', 'cut')">
            <Scissors :size="15" />剪切 <kbd>{{ modifierLabel }}+X</kbd></button
          ><button @click="emit('clipboard', 'paste')">
            <ClipboardPaste :size="15" />粘贴 <kbd>{{ modifierLabel }}+V</kbd></button
          ><button @click="emit('clipboard', 'paste')"><ClipboardPaste :size="15" />粘贴为纯文本</button>
          <hr />
          <button @click="emit('search-panel')">
            <Search :size="15" />查找与替换 <kbd>{{ modifierLabel }}+F</kbd>
          </button>
          <hr />
          <button :aria-pressed="focusMode" @click="emit('toggle-focus')">
            <Focus :size="15" />专注模式 <kbd>{{ modifierLabel }}+Shift+Enter</kbd>
          </button>
        </div>
      </div>
      <div class="menu-group">
        <button :aria-expanded="menu === 'format'" @click="emit('toggle-menu', 'format')">格式</button>
        <div v-if="menu === 'format'" class="menu-popup">
          <button role="menuitemcheckbox" :aria-checked="sourceWrapping" @click="emit('toggle-wrapping')">
            <WrapText :size="15" />自动换行
          </button>
          <hr />
          <button :disabled="displayMenu !== 'enabled' || busy" @click="emit('display-as', 'markdown')"><FileText :size="15" />显示为 Markdown</button
          ><button :disabled="displayMenu !== 'enabled' || busy" @click="emit('display-as', 'csv')"><Table2 :size="15" />显示为 CSV</button
          ><button :disabled="displayMenu !== 'enabled' || busy" @click="emit('display-as', 'json')"><FileJson :size="15" />显示为 JSON</button>
          <hr />
          <template v-if="conversionMenu !== 'hidden'"
            ><button :disabled="conversionMenu !== 'enabled' || busy" @click="emit('change-format', 'markdown')"><FileText :size="15" />转为 Markdown</button
            ><button :disabled="conversionMenu !== 'enabled' || busy" @click="emit('change-format', 'csv')"><Table2 :size="15" />转为 CSV</button
            ><button :disabled="conversionMenu !== 'enabled' || busy" @click="emit('change-format', 'json')"><FileJson :size="15" />转为 JSON</button>
            <hr /></template
          ><button
            :disabled="!isMarkdown || busy || large"
            @click="
              emit('close-menu');
              emit('open-settings', 'markdown');
            "
          ><Settings :size="15" />Markdown 设置</button
          ><button
            :disabled="!isCsv || busy"
            @click="
              emit('close-menu');
              emit('open-settings', 'csv');
            "
          ><Settings :size="15" />CSV设置</button>
        </div>
      </div>
      <div class="menu-group">
        <button :aria-expanded="menu === 'help'" @click="emit('toggle-menu', 'help')">帮助</button>
        <div v-if="menu === 'help'" class="menu-popup">
          <button
            @click="
              emit('close-menu');
              emit('open-settings', 'general');
            "
          >
            <Settings :size="15" />设置</button
          ><button :disabled="checkingUpdate || busy" @click="emit('check-updates')">
            <RefreshCw :size="15" />检查更新<span class="menu-version" aria-live="polite">{{
              downloadingUpdate
                ? updateProgress === null
                  ? '下载中…'
                  : `${updateProgress}%`
                : checkingUpdate
                  ? '检查中…'
                  : `v${appVersion}`
            }}</span>
          </button>
          <hr />
          <button
            @click="
              emit('close-menu');
              emit('open-about');
            "
          >
            <Info :size="15" />关于 zNote
          </button>
        </div>
      </div>
    </nav>
    <div class="titlebar-drag" data-tauri-drag-region></div>
    <div v-if="isMac" class="titlebar-document" data-tauri-drag-region>
      <span class="titlebar-document-name" data-tauri-drag-region>{{ activeName }}</span>
      <span v-if="activeNeedsSave" class="titlebar-document-dirty" aria-label="未保存" data-tauri-drag-region>●</span>
    </div>
    <button
      class="focus-toggle"
      :aria-label="focusMode ? '退出专注模式' : '进入专注模式'"
      :data-tooltip="focusMode ? '退出专注模式' : '进入专注模式'"
      :aria-pressed="focusMode"
      @click="emit('toggle-focus')"
    >
      <Focus :size="16" />
    </button>
    <div v-if="native && !isMac" class="window-controls">
      <button aria-label="最小化" @click="emit('minimize')"><Minus :size="16" /></button
      ><button :aria-label="maximized ? '还原' : '最大化'" @click="emit('toggle-maximize')">
        <Copy v-if="maximized" :size="13" /><Square v-else :size="13" /></button
      ><button class="window-close" aria-label="关闭" @click="emit('close-window')">
        <X :size="17" />
      </button>
    </div>
  </div>
</template>
