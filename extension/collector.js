// Keep this function self-contained: chrome.scripting serializes the function.
export function collectPage(mode = 'challenge') {
  const visible = element => Boolean(element && element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden');
  const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
  const httpUrl = value => { try { const url = new URL(value, location.href); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null; } catch { return null; } };
  const categoryOf = value => /crypt|密码/i.test(value) ? 'crypto' : /forensic|取证/i.test(value) ? 'forensics' : /reverse|逆向|reversing/i.test(value) ? 'reverse' : /\bpwn\b/i.test(value) ? 'pwn' : /\bweb\b/i.test(value) ? 'web' : /\bmisc\b/i.test(value) ? 'misc' : 'auto';
  const cards = [...document.querySelectorAll('.challenge-button,.challenge-card,.challenge-item,.challenge-box,[data-challenge-id],.challenge[data-id],a[href*="/challenges/"]')].filter(visible).filter((element, index, all) => !all.some(other => other !== element && other.contains(element)));
  const isCtfShow = /(^|\.)ctf\.show$/i.test(location.hostname);
  function statusOf(card) {
    const button = card.matches('.challenge-button') ? card : card.querySelector('.challenge-button') || card;
    for (const key of ['data-solved', 'data-completed']) {
      const value = (card.getAttribute(key) ?? button.getAttribute(key))?.toLowerCase();
      if (['true', '1', 'yes'].includes(value)) return { status: 'solved', statusReason: `${key}=${value}` };
      if (['false', '0', 'no'].includes(value)) return { status: 'unsolved', statusReason: `${key}=${value}` };
    }
    const marker = card.querySelector('.challenge-status,[data-status],.solve-status');
    const semantic = `${card.getAttribute('data-status') || ''} ${card.getAttribute('aria-label') || ''} ${card.getAttribute('title') || ''} ${marker?.textContent || ''} ${marker?.getAttribute('data-status') || ''}`;
    const classes = `${card.className || ''} ${button.className || ''}`;
    if (/未完成|未解出|未解答|未解决|未通过|not[ -]?solved|unsolved|incomplete/i.test(semantic) || /(?:^|\s)(?:unsolved(?:-challenge)?|not-solved|incomplete)(?:\s|$)/i.test(classes)) return { status: 'unsolved', statusReason: '页面明确标记为未完成' };
    if (/已完成|已解出|已解答|已解决|已通过|(?:^|\s)(?:solved|completed|correct)(?:\s|$)/i.test(semantic) || /(?:^|\s)(?:solved(?:-challenge)?|completed|challenge-solved|btn-success)(?:\s|$)/i.test(classes) || card.querySelector('.fa-check,.fa-check-circle,[data-solved="true"]')) return { status: 'solved', statusReason: '页面明确标记为已完成' };
    if (isCtfShow) {
      const values = getComputedStyle(button).backgroundColor.match(/[\d.]+/g)?.map(Number) || [];
      const [red, green, blue, alpha = 1] = values;
      if (alpha > 0.5 && green >= 60 && green > red * 1.18 && green > blue * 1.08) return { status: 'solved', estimated: true, statusReason: 'ctf.show 绿色卡片，按已完成估计；优先使用语义标记' };
      if (alpha > 0.5 && Math.max(red, green, blue) < 130 && Math.max(red, green, blue) - Math.min(red, green, blue) < 35) return { status: 'unsolved', estimated: true, statusReason: 'ctf.show 深色卡片，按未完成估计；优先使用语义标记' };
    }
    return { status: 'unknown', statusReason: '页面没有可确认的完成标记' };
  }
  if (mode === 'list') {
    const items = []; const keys = new Set();
    for (const card of cards) {
      const titleNode = card.querySelector('.challenge-name,.challenge-title,[data-testid="challenge-title"],h2,h3,h4,strong');
      const title = clean(titleNode?.textContent || card.getAttribute('data-name') || card.innerText?.split('\n').find(line => clean(line) && !/^\d+$/.test(clean(line))) || card.textContent).slice(0, 200);
      if (!title) continue;
      const link = card.matches('a[href]') ? card : card.querySelector('a[href]');
      const rawLink = link?.getAttribute('href') || card.getAttribute('data-href');
      const parsed = rawLink && rawLink !== '#' ? httpUrl(rawLink) : null;
      const url = parsed?.href || '';
      const id = card.getAttribute('data-challenge-id') || card.getAttribute('data-id') || card.getAttribute('value');
      const key = id ? `id:${id}` : url ? `url:${url}` : `title:${title}`;
      if (keys.has(key)) continue; keys.add(key);
      const category = categoryOf(`${card.getAttribute('data-category') || ''} ${card.querySelector('.challenge-category')?.textContent || ''} ${title}`);
      items.push({ key, title, url, category, summary: clean(card.innerText || card.textContent).slice(0, 1200), ...statusOf(card) });
      if (items.length >= 100) break;
    }
    return { sourceUrl: location.href, items, truncated: cards.length > 100 };
  }
  const detail = [...document.querySelectorAll('.challenge-window,.challenge-detail,.modal.show .modal-content,[role="dialog"],#challenge-window')].find(visible);
  if (!detail && (cards.length > 1 || (isCtfShow && /^\/challenges\/?$/.test(location.pathname)))) throw new Error('当前是题目列表，请先打开具体题目，或使用“扫描题目列表”导入摘要。');
  const root = detail || document.querySelector('main,article') || document.body;
  const titleElement = root.querySelector('.challenge-name,[data-testid="challenge-title"],h1,h2,h3');
  const title = clean(titleElement?.textContent || document.title || '未命名题目').slice(0, 200);
  const selection = window.getSelection()?.toString().trim();
  const copy = root.cloneNode(true);
  copy.querySelectorAll('script,style,nav,footer,noscript,input,textarea').forEach(element => element.remove());
  const description = (selection || copy.innerText || copy.textContent || '').trim().slice(0, 50000);
  const category = categoryOf(`${root.querySelector('.challenge-category,[data-category]')?.textContent || ''} ${title}`);
  const attachments = []; const seen = new Set(); const targetUrls = new Set();
  const isFile = (link, url) => link?.hasAttribute('download') || link?.closest('.challenge-files,.attachments,[data-attachments]') || /\/(files|attachments|download)(\/|\?)/i.test(url.href) || /\.(zip|7z|rar|tar|gz|xz|bz2|bin|exe|elf|py|txt|pdf|pcap|pcapng|png|jpe?g|wav|mp3|iso|img|dmp|db|sqlite)(?:\?|$)/i.test(url.href);
  const targetLabel = /靶机|实例|题目地址|远程地址|访问地址|连接地址|在线环境|访问题目|打开题目|目标地址|target|instance|connection|service\s*url/i;
  const targetContainer = '.challenge-connection-info,.connection-info,.target-url,.challenge-instance,.docker-info,.remote-instance,[data-target-url]';
  function addTarget(value) { const url = httpUrl(value); if (url && !isFile(null, url) && targetUrls.size < 16) targetUrls.add(url.href); }
  for (const link of root.querySelectorAll('a[href]')) {
    if (!visible(link)) continue;
    const url = httpUrl(link.getAttribute('href')); if (!url) continue;
    if (isFile(link, url)) {
      if (seen.has(url.href) || attachments.length >= 32) continue; seen.add(url.href);
      let fileName = link.getAttribute('download') || '';
      if (!fileName) { try { fileName = decodeURIComponent(url.pathname.split('/').pop() || 'attachment'); } catch { fileName = 'attachment'; } }
      attachments.push({ url: url.href, fileName: fileName.slice(0, 160) }); continue;
    }
    const context = clean(link.parentElement?.innerText).slice(0, 600);
    if (link.closest(targetContainer) || targetLabel.test(link.textContent || '') || (targetLabel.test(context) && link.parentElement?.querySelectorAll('a').length <= 2) || (url.origin !== location.origin && (Boolean(url.port) || /(^|\.)(?:challenge|node\d*|target|instance)[-.]/i.test(url.hostname)))) addTarget(url.href);
  }
  for (const element of root.querySelectorAll('input[readonly],input[type="url"],textarea[readonly],[data-target-url]')) {
    if (!visible(element)) continue;
    const value = element.getAttribute('data-target-url') || element.value || '';
    if (/^https?:\/\//i.test(value) && (element.matches('input[type="url"],[data-target-url]') || element.closest(targetContainer) || targetLabel.test(clean(element.parentElement?.innerText)))) addTarget(value);
  }
  const readable = root.innerText || root.textContent || '';
  for (const line of readable.split('\n')) {
    if (!targetLabel.test(line)) continue;
    for (const value of line.match(/https?:\/\/[^\s<>"']+/gi) || []) addTarget(value.replace(/[，。；、）)]+$/, ''));
  }
  return { title, description, category, difficulty: 'unknown', sourceUrl: location.href, attachments, targetUrls: [...targetUrls], autoRun: true, allowShell: false };
}
