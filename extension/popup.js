const endpointInput = document.querySelector('#endpoint');
const tokenInput = document.querySelector('#token');
const status = document.querySelector('#status');
const captureButton = document.querySelector('#capture');
const saved = await chrome.storage.local.get({ endpoint: 'http://127.0.0.1:4317', token: '' });
endpointInput.value = saved.endpoint;
tokenInput.value = saved.token;
document.querySelector('#open').href = saved.endpoint;
function message(text, error = false) { status.textContent = text; status.classList.toggle('error', error); }
function config() {
  const address = new URL(endpointInput.value.trim());
  if (address.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname)) throw new Error('请填写本机的 http://127.0.0.1:端口 地址。');
  if (!tokenInput.value.trim()) throw new Error('请先填写工作台设置页面的配对码。');
  return { endpoint: address.origin, token: tokenInput.value.trim() };
}
document.querySelector('#save').addEventListener('click', async () => {
  try { const value = config(); await chrome.storage.local.set(value); document.querySelector('#open').href = value.endpoint; message('配置已保存在此浏览器扩展中。'); } catch (e) { message(e.message, true); }
});
captureButton.addEventListener('click', async () => {
  captureButton.disabled = true; message('正在识别当前题目…');
  try {
    const value = config();
    await chrome.storage.local.set(value);
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !/^https?:/i.test(tab.url || '')) throw new Error('请先打开一个 HTTP(S) 题目页面。');
    const results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: collectChallenge });
    const task = results[0]?.result;
    if (!task?.title) throw new Error('未识别到题目，请打开具体题目后重试。');
    const response = await fetch(`${value.endpoint}/api/capture`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${value.token}` }, body: JSON.stringify(task), signal: AbortSignal.timeout(15000) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `导入失败（${response.status}）`);
    message(`已导入「${result.title || task.title}」\n发现 ${task.attachments.length} 个附件。请到工作台查看。`);
    document.querySelector('#open').href = value.endpoint;
  } catch (e) { message(e.name === 'TimeoutError' || e instanceof TypeError ? '无法连接工作台。请确认本地服务已启动、地址和配对码正确。' : e.message, true); }
  finally { captureButton.disabled = false; }
});
function collectChallenge() {
  const visible = element => element && element.getClientRects().length > 0;
  const candidates = [...document.querySelectorAll('.challenge-window,.challenge-detail,.modal.show .modal-content,[role=dialog],#challenge-window')];
  const root = candidates.find(visible) || document.querySelector('main,article') || document.body;
  const titleElement = root.querySelector('.challenge-name,[data-testid=challenge-title],h1,h2,h3');
  const title = (titleElement?.textContent || document.title || '未命名题目').trim().slice(0, 200);
  const selection = window.getSelection()?.toString().trim();
  const copy = root.cloneNode(true);
  copy.querySelectorAll('script,style,nav,footer,noscript,input,textarea').forEach(element => element.remove());
  const description = (selection || copy.innerText || copy.textContent || '').trim().slice(0, 50000);
  const categoryText = `${root.querySelector('.challenge-category,[data-category]')?.textContent || ''} ${title}`.toLowerCase();
  const category = /crypt|密码/.test(categoryText) ? 'crypto' : /forensic|取证/.test(categoryText) ? 'forensics' : /reverse|逆向|reversing/.test(categoryText) ? 'reverse' : /\bpwn\b/.test(categoryText) ? 'pwn' : /\bweb\b/.test(categoryText) ? 'web' : /\bmisc\b/.test(categoryText) ? 'misc' : 'auto';
  const attachments = []; const seen = new Set();
  for (const link of root.querySelectorAll('a[href]')) {
    try {
      const url = new URL(link.getAttribute('href'), location.href);
      if (!['http:', 'https:'].includes(url.protocol)) continue;
      const isAttachment = link.hasAttribute('download') || link.closest('.challenge-files,.attachments,[data-attachments]') || /\/(files|attachments|download)(\/|\?)/i.test(url.href) || /\.(zip|7z|rar|tar|gz|xz|bz2|bin|exe|elf|py|txt|pdf|pcap|pcapng|png|jpe?g|wav|mp3|iso|img|dmp|db|sqlite)(\?|$)/i.test(url.href);
      if (!isAttachment || seen.has(url.href)) continue;
      seen.add(url.href);
      let fileName = link.getAttribute('download') || '';
      if (!fileName) { try { fileName = decodeURIComponent(url.pathname.split('/').pop() || 'attachment'); } catch { fileName = 'attachment'; } }
      attachments.push({ url: url.href, fileName: fileName.slice(0, 160) });
      if (attachments.length >= 32) break;
    } catch {}
  }
  return { title, description, category, difficulty: 'unknown', sourceUrl: location.href, attachments, autoRun: false, allowShell: false };
}
