/**
 * OC CDP Bridge · 弹窗脚本
 * ---------------------------------------------------------------------------
 * 弹窗本身不直接连接桥接服务，而是通过 chrome.runtime.sendMessage
 * 向 background 查询状态，保证与图标角标显示一致。
 * ---------------------------------------------------------------------------
 */

/**
 * 把毫秒时长格式化成易读文本。
 * @param {number} ms
 * @returns {string} 例如 "12 秒" / "3 分 5 秒" / "1 小时 20 分"
 */
function fmtDuration(ms) {
  if (!ms || ms < 0) return '-';
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + ' 秒';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' 分 ' + (s % 60) + ' 秒';
  const h = Math.floor(m / 60);
  return h + ' 小时 ' + (m % 60) + ' 分';
}

/**
 * 从 background 拉取最新状态并渲染到弹窗 DOM。
 */
async function refresh() {
  let s;
  try {
    s = await chrome.runtime.sendMessage({ type: 'status' });
  } catch {
    s = null; // background 尚未就绪时忽略
  }

  // 顶部状态圆点 + 文字
  const dot = document.getElementById('dot');
  const title = document.getElementById('title');
  if (s && s.connected) {
    dot.classList.add('on');
    title.textContent = '已连接';
  } else {
    dot.classList.remove('on');
    title.textContent = '未连接';
  }

  // 各项明细
  document.getElementById('url').textContent = (s && s.bridgeUrl) || '-';
  document.getElementById('cmds').textContent = (s && s.commands) || 0;
  document.getElementById('last').textContent =
    s && s.lastCmd ? `${s.lastCmd} · ${new Date(s.lastAt).toLocaleTimeString()}` : '-';
  document.getElementById('uptime').textContent =
    s && s.connected ? fmtDuration(Date.now() - s.connectedAt) : '-';

  // 最近错误（有才显示）
  const err = document.getElementById('err');
  err.textContent = s && s.lastError ? '最近错误：' + s.lastError : '';
}

// 「重新连接」按钮：通知 background 断开并重连，稍后刷新界面
document.getElementById('reconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'reconnect' });
  setTimeout(refresh, 700);
});

// 首次渲染 + 每秒刷新（用于让“连接时长”走秒）
refresh();
setInterval(refresh, 1000);
