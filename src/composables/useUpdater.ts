import { ref, type Ref } from 'vue';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import packageJson from '../../package.json';

export function useUpdater(options: {
  native: boolean;
  busy: Ref<boolean>;
  closingWindow: Ref<boolean>;
  notify: (message: string, opts?: { error?: boolean }) => void;
  persistRecovery: () => Promise<boolean>;
}) {
  const appVersion = ref(packageJson.version);
  const checkingUpdate = ref(false);
  const updateProgress = ref<number | null>(null);
  const downloadingUpdate = ref(false);

  async function checkUpdates() {
    if (checkingUpdate.value || options.busy.value || options.closingWindow.value) return;
    if (!options.native) {
      options.notify('请在安装版中检查更新');
      return;
    }
    checkingUpdate.value = true;
    updateProgress.value = null;
    options.notify('正在检查更新…');
    let update: Update | null = null;
    let installing = false;
    try {
      update = await check({ timeout: 30000 });
      if (!update) {
        options.notify(`当前已是最新版本 (${appVersion.value})`);
        return;
      }
      downloadingUpdate.value = true;
      updateProgress.value = 0;
      let downloaded = 0;
      let total = 0;
      options.notify(`正在后台下载版本 ${update.version}…`);
      await update.download((event) => {
        if (event.event === 'Started') {
          downloaded = 0;
          total = event.data.contentLength ?? 0;
          updateProgress.value = total > 0 ? 0 : null;
        } else if (event.event === 'Progress') {
          downloaded += event.data.chunkLength;
          if (total > 0) updateProgress.value = Math.min(99, Math.floor((downloaded / total) * 100));
        } else if (event.event === 'Finished') {
          updateProgress.value = 100;
        }
      });
      updateProgress.value = 100;
      // 下载期间允许继续编辑，安装前才冻结编辑并保存最新会话。
      options.busy.value = true;
      installing = true;
      if (!(await options.persistRecovery())) return;
      options.notify('下载完成，正在安装并重启…');
      await update.install();
      await relaunch();
    } catch (error) {
      options.notify(
        `${installing ? '安装更新' : downloadingUpdate.value ? '下载更新' : '检查更新'}失败：${error}`,
        { error: true },
      );
    } finally {
      if (installing) options.busy.value = false;
      downloadingUpdate.value = false;
      updateProgress.value = null;
      checkingUpdate.value = false;
      if (update) await update.close().catch(() => {});
    }
  }

  return {
    appVersion,
    checkingUpdate,
    updateProgress,
    downloadingUpdate,
    checkUpdates,
  };
}
