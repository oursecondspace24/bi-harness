import { Button } from '@crackrammer/prism-design-react';
import { create } from 'zustand';
import { confirmAction, isTauriRuntime } from '../platform/bridge';
import { request } from './canvasStore';

// Switching settings sections unmounts this panel. Keep the operation and the
// pending restart in the window rather than tying them to a particular mount.
export const useUpdateStatus = create(() => ({ operation: '', message: '', error: '', installed: '' }));
const set = useUpdateStatus.setState;

async function checkPublicVersion() {
  const { version, available } = await request<{ version: string | null; available: boolean }>(
    '/api/studio/update-check',
    'GET',
    undefined,
    AbortSignal.timeout?.(20_000),
  );
  if (version === null && available === false) {
    set({ message: '尚无公开的正式更新清单，可前往正式发布页查看版本。' });
    return;
  }
  if (typeof version !== 'string' || !version.trim() || typeof available !== 'boolean') throw Error('发布信息不完整');
  set({
    message: available
      ? `发现正式版 ${version}。当前应用未配置更新公钥，请前往正式发布页下载并手动安装。`
      : `暂无新版本。最新正式版为 ${version}。`,
  });
}

async function requireIdle() {
  const { invoke } = await import('@tauri-apps/api/core');
  const unknown = '无法确认所有窗口的文件和任务状态，请稍后重试。';
  const [files, jobs] = await Promise.all([
    invoke<number>('pending_editor_count'),
    request<{ running: unknown[] }>('/api/agent/jobs', 'GET', undefined, AbortSignal.timeout?.(10_000)),
  ]).catch(() => {
    throw Error(unknown);
  });
  if (!Number.isSafeInteger(files) || files < 0 || !Array.isArray(jobs.running)) throw Error(unknown);
  const pending = [
    files && `${files} 个文件未保存`,
    jobs.running.length && `${jobs.running.length} 个任务尚未结束`,
  ].filter(Boolean);
  if (pending.length) throw Error(`${pending.join('，')}。请先保存文件并等待任务结束，再重试。`);
}

async function restart() {
  set({ operation: '重启' });
  const { invoke } = await import('@tauri-apps/api/core');
  await requireIdle();
  await invoke('restart_updated_app');
}

async function checkSignedVersion() {
  const { check } = await import('@tauri-apps/plugin-updater');
  const update = await check({ timeout: 15_000 });
  if (!update) {
    set({ message: '暂无新版本。' });
    return;
  }
  const version = update.version;
  try {
    set({ operation: '准备更新', message: `发现新版本 ${version}。` });
    const notes = update.body?.trim();
    if (
      !(await confirmAction(
        `发现新版本 ${version}，下载并安装？\n请先保存所有窗口的文件并等待任务结束。${notes ? `\n\n更新说明：\n${notes}` : ''}`,
      ))
    )
      return;
    await requireIdle();
    let total = 0,
      done = 0;
    set({ operation: '下载更新', message: `正在下载 ${version}…` });
    await update.download(
      (event) => {
        if (useUpdateStatus.getState().operation !== '下载更新') return;
        if (event.event === 'Started') total = event.data.contentLength || 0;
        if (event.event === 'Progress') {
          done += event.data.chunkLength;
          const progress = total
            ? `${Math.min(100, Math.floor((done * 100) / total))}%`
            : `${Math.ceil(done / 1024)} KB`;
          set({ message: `正在下载 ${version} · ${progress}` });
        }
        if (event.event === 'Finished') set({ message: '下载完成，正在校验签名…' });
      },
      { timeout: 300_000 },
    );
    // On Windows installation may exit the application immediately. A task
    // started in another window during the download must block installation.
    set({ operation: '安装更新' });
    await requireIdle();
    set({ message: `正在安装 ${version}…` });
    await update.install();
    set({ installed: version, message: `${version} 已安装，重启后生效。` });
  } finally {
    await update.close().catch(() => {});
  }
  if (await confirmAction(`已安装 ${version}，现在重启 BI Harness？`)) await restart();
}

async function runUpdate() {
  const { operation, installed } = useUpdateStatus.getState();
  if (operation) return;
  set({ operation: installed ? '重启' : '检查更新', error: '', ...(installed ? {} : { message: '正在检查更新…' }) });
  try {
    if (!installed) {
      const { invoke } = await import('@tauri-apps/api/core');
      if (!(await invoke<boolean>('updates_enabled'))) {
        await checkPublicVersion();
        return;
      }
    }
    const action = installed ? restart : checkSignedVersion;
    // Also coordinate desktop windows when supported. Never leave another
    // installation queued to start silently after this one finishes.
    if (navigator.locks) {
      await navigator.locks.request('bih:app-update', { ifAvailable: true }, async (lock) => {
        if (!lock) {
          set({ error: '其他窗口正在更新应用。', ...(installed ? {} : { message: '' }) });
          return;
        }
        await action();
      });
    } else await action();
  } catch (error) {
    const { installed, operation } = useUpdateStatus.getState();
    const detail = error instanceof Error ? error.message : String(error);
    const failed = operation === '检查更新' ? '检查更新失败，请检查网络连接' : `${operation}未完成`;
    set(
      installed
        ? { error: `暂未重启：${detail}` }
        : { error: `${failed}：${detail} 可重试或前往正式发布页查看。`, message: '' },
    );
  } finally {
    set({ operation: '' });
  }
}

async function openReleases() {
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('open_release_page');
  } catch {
    set({ error: '无法打开正式发布页，请检查默认浏览器设置。' });
  }
}

export function UpdatePanel() {
  const { operation, message, error, installed } = useUpdateStatus();
  const busy = !!operation;
  if (!isTauriRuntime()) return null;
  return (
    <div className="hs-stack">
      {message && <small role="status">{message}</small>}
      {error && <small role="alert">{error}</small>}
      <div className="pref-actions">
        <Button type="button" preset="secondary" disabled={busy} onClick={() => void openReleases()}>
          正式发布页
        </Button>
        <Button type="button" preset="primary" disabled={busy} onClick={() => void runUpdate()}>
          {installed ? '立即重启' : '检查应用更新'}
        </Button>
      </div>
    </div>
  );
}
