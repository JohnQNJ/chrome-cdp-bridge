/**
 * OC CDP Bridge · 弹窗脚本
 * ---------------------------------------------------------------------------
 * 弹窗本身不直接连接桥接服务，而是通过 chrome.runtime.sendMessage
 * 向 background 查询状态，保证与图标角标显示一致。
 * ---------------------------------------------------------------------------
 */

function fmtDuration(ms: number | null | undefined): string {
  if (!ms || ms < 0) return '-';
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + ' 秒';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' 分 ' + (s % 60) + ' 秒';
  const h = Math.floor(m / 60);
  return h + ' 小时 ' + (m % 60) + ' 分';
}

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

async function refresh(): Promise<void> {
  let s: any;
  try {
    s = await chrome.runtime.sendMessage({ type: 'status' });
  } catch {
    s = null;
  }

  const dot = $('dot');
  const title = $('title');
  if (s && s.connected) {
    dot.classList.add('on');
    title.textContent = '已连接';
  } else {
    dot.classList.remove('on');
    title.textContent = '未连接';
  }

  $('url').textContent = (s && s.bridgeUrl) || '-';
  $('browser').textContent = (s && s.name) || '-';
  $('cid').textContent = s && s.clientId ? s.clientId.slice(0, 8) + '…' : '-';
  $('cmds').textContent = String((s && s.commands) || 0);
  $('last').textContent =
    s && s.lastCmd ? `${s.lastCmd} · ${new Date(s.lastAt).toLocaleTimeString()}` : '-';
  $('uptime').textContent =
    s && s.connected ? fmtDuration(Date.now() - s.connectedAt) : '-';

  const err = $('err');
  err.textContent = s && s.lastError ? '最近错误：' + s.lastError : '';
}

document.getElementById('reconnect')!.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'reconnect' });
  setTimeout(refresh, 700);
});

refresh();
setInterval(refresh, 1000);
