import { collectPage } from './collector.js';

const endpointInput = document.querySelector('#endpoint');
const tokenInput = document.querySelector('#token');
const status = document.querySelector('#status');
const captureButton = document.querySelector('#capture');
const scanButton = document.querySelector('#scan');
const importButton = document.querySelector('#import-selected');
const showSolved = document.querySelector('#show-solved');
const selectAllButton = document.querySelector('#select-all');
const invertButton = document.querySelector('#invert-selection');
let scanResult;
let busy = false;
const saved = await chrome.storage.local.get({ endpoint: 'http://127.0.0.1:4317', token: '' });
endpointInput.value = saved.endpoint;
tokenInput.value = saved.token;
document.querySelector('#open').href = saved.endpoint;
document.querySelector('#configuration').open = !saved.token;
function message(text, error = false) { status.textContent = text; status.classList.toggle('fw-custom-error', error); }
function config() {
  const address = new URL(endpointInput.value.trim());
  if (address.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname) || address.username || address.password) throw new Error('请填写本机的 http://127.0.0.1:端口 地址。');
  if (!tokenInput.value.trim()) throw new Error('请先填写工作台设置页面的配对码。');
  return { endpoint: address.origin, token: tokenInput.value.trim() };
}
function setBusy(value) {
  busy = value; captureButton.disabled = value; scanButton.disabled = value;
  showSolved.disabled = value; document.querySelector('#save').disabled = value;
  document.querySelectorAll('.fw-custom-item input').forEach(input => { input.disabled = value || input.dataset.imported === 'true'; });
  updateSelection();
}
function selectableBoxes() {
  return [...document.querySelectorAll('#challenge-list .fw-custom-item input[data-key]')].filter(input => input.dataset.imported !== 'true');
}
function applySelection(mode) {
  for (const input of selectableBoxes()) {
    input.checked = mode === 'all' ? true : !input.checked;
    const item = scanResult?.items.find(entry => entry.key === input.dataset.key);
    if (item) item.selected = input.checked;
  }
  updateSelection();
}
function updateSelection() {
  const boxes = selectableBoxes(), count = boxes.filter(input => input.checked).length;
  importButton.textContent = count ? `导入所选摘要（${count}）` : '导入所选摘要';
  importButton.disabled = busy || !count;
  selectAllButton.disabled = invertButton.disabled = busy || !boxes.length;
}
selectAllButton.addEventListener('click', () => applySelection('all'));
invertButton.addEventListener('click', () => applySelection('invert'));
async function inspect(mode) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https?:/i.test(tab.url || '')) throw new Error('请先打开一个 HTTP(S) 题目页面。');
  const results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: collectPage, args: [mode] });
  if (!results[0]?.result) throw new Error('未读取到当前页面，请刷新题目页面后重试。');
  return results[0].result;
}
async function sendTask(value, task) {
  const response = await fetch(`${value.endpoint}/api/capture`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${value.token}` }, body: JSON.stringify(task), signal: AbortSignal.timeout(15000) });
  let result; try { result = await response.json(); } catch { throw new Error(`工作台返回了无法识别的响应（${response.status}）。`); }
  if (!response.ok) throw new Error(result.error || `导入失败（${response.status}）`);
  document.querySelector('#open').href = value.endpoint;
  return result;
}
function report(error) {
  message(error.name === 'TimeoutError' || error instanceof TypeError ? '无法连接工作台。请确认本地服务已启动、地址和配对码正确。' : error.message, true);
}
document.querySelector('#save').addEventListener('click', async () => {
  try { const value = config(); await chrome.storage.local.set(value); document.querySelector('#open').href = value.endpoint; message('配置已保存在此浏览器扩展中。'); } catch (error) { report(error); }
});
captureButton.addEventListener('click', async () => {
  setBusy(true); message('正在识别当前题目…');
  try {
    const value = config(); await chrome.storage.local.set(value);
    const task = await inspect('challenge');
    if (!task?.title) throw new Error('未识别到题目，请打开具体题目后重试。');
    const result = await sendTask(value, task);
    message(`已导入「${result.title || task.title}」\n${task.attachments.length} 个附件 · ${task.targetUrls.length} 个远程目标。请到工作台确认并测试。`);
  } catch (error) { report(error); } finally { setBusy(false); }
});
function renderList() {
  const list = document.querySelector('#challenge-list'); list.replaceChildren();
  if (!scanResult) return;
  const items = scanResult.items.filter(item => showSolved.checked || item.status !== 'solved');
  for (const item of items) {
    const row = document.createElement('div'); row.className = 'fw-custom-item';
    const label = document.createElement('label'); label.className = 'fw-custom-item-label';
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.dataset.key = item.key;
    checkbox.checked = item.selected ?? item.status === 'unsolved'; checkbox.disabled = busy || item.imported === true;
    if (item.imported) checkbox.dataset.imported = 'true';
    checkbox.addEventListener('change', () => { item.selected = checkbox.checked; updateSelection(); });
    const title = document.createElement('span'); title.textContent = item.title; label.append(checkbox, title); row.append(label);
    const meta = document.createElement('div'); meta.className = 'fw-custom-item-meta';
    const state = document.createElement('span'); state.textContent = item.imported ? '已导入摘要' : ({ solved: '已完成', unsolved: '未完成', unknown: '状态未知' }[item.status] + (item.estimated ? ' · 颜色估计' : '')); state.title = item.statusReason;
    meta.append(state);
    if (item.url && item.url !== scanResult.sourceUrl) {
      const link = document.createElement('a'); link.href = item.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = '打开题目 ↗'; meta.append(link);
    }
    row.append(meta); list.append(row);
  }
  if (!items.length) { const empty = document.createElement('p'); empty.className = 'fw-custom-note'; empty.textContent = scanResult.items.length ? '当前结果均为已完成，可勾选“显示已完成题目”查看。' : '没有识别到题目卡片。请等待列表加载，或打开具体题目后采集。'; list.append(empty); }
  updateSelection();
}
scanButton.addEventListener('click', async () => {
  setBusy(true); message('正在扫描当前页面的题目卡片…');
  try {
    scanResult = await inspect('list'); showSolved.checked = false;
    document.querySelector('#scan-results').hidden = false;
    const counts = scanResult.items.reduce((result, item) => { result[item.status]++; return result; }, { solved: 0, unsolved: 0, unknown: 0 });
    document.querySelector('#scan-summary').textContent = `${scanResult.items.length} 题 · 已完成 ${counts.solved} · 未完成 ${counts.unsolved} · 未知 ${counts.unknown}${scanResult.truncated ? '（最多显示100题）' : ''}`;
    renderList(); message(scanResult.items.length ? '已完成题目默认跳过；未知状态需手动选择。列表导入仅保存摘要，完整题面需打开题目后采集。' : '未找到可识别的题目卡片，请确认已登录并展开题目列表。');
  } catch (error) { report(error); } finally { setBusy(false); }
});
showSolved.addEventListener('change', renderList);
importButton.addEventListener('click', async () => {
  if (!scanResult) return;
  const selectedKeys = new Set([...document.querySelectorAll('.fw-custom-item input:checked:not([data-imported="true"])')].map(input => input.dataset.key));
  const selected = scanResult.items.filter(item => selectedKeys.has(item.key));
  if (!selected.length) return;
  setBusy(true); let imported = 0;
  try {
    const value = config(); await chrome.storage.local.set(value);
    for (const item of selected) {
      message(`正在导入摘要 ${imported + 1}/${selected.length}：${item.title}`);
      const task = { title: item.title, description: `【列表摘要，尚未采集完整题面】\n来源：${scanResult.sourceUrl}\n题目：${item.title}\n状态：${{ solved: '已完成', unsolved: '未完成', unknown: '未知' }[item.status]}${item.estimated ? '（颜色估计，未验证）' : ''}\n${item.summary || ''}\n请在浏览器打开具体题目后补充题面、附件及远程实例地址，再执行 Agent。`, sourceUrl: item.url || scanResult.sourceUrl, category: item.category, difficulty: 'unknown', attachments: [], targetUrls: [], autoRun: false, allowShell: false };
      await sendTask(value, task); item.imported = true; item.selected = false; imported++; renderList();
    }
    message(`已导入 ${imported} 道题的列表摘要。未调用模型；请补充完整题面后执行。`);
  } catch (error) { report(error); if (imported) status.textContent += `\n本次已有 ${imported} 道摘要导入成功，重试不会重复选择这些题目。`; } finally { setBusy(false); }
});
