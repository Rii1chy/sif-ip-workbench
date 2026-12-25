const state = {
  records: [],
  settings: {
    hasApiKey: false,
    apiKeyMasked: '',
    defaultRegions: ['DE', 'WO', 'EM', 'FR'],
    enableDesign: true,
    enableTextTm: true,
    enableGraphicTm: true,
    designTopK: 20,
    onlyValidPatent: true,
    cooldownMinSec: 3,
    cooldownMaxSec: 6,
    closeAmazonTab: true,
    skipCheckedInBatch: true,
  },
  selectedRegions: ['DE', 'WO', 'EM', 'FR'],
  filter: 'all',
  search: '',
  extConnected: false,
  expandedIds: new Set(),
  drawerTab: new Map(), // recordId -> 'design' | 'textTm' | 'graphicTm'
  comparing: null, // { recordId, patentIdx }
  pendingRequests: new Map(),
  queue: {
    running: false,
    paused: false,
    stopped: false,
    ids: [],
    index: 0,
    alertMessage: '',
  },
};

const $ = (sel) => document.querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function showToast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('#toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

// --- Amazon URL & ASIN parser ---
function parseAmazonLine(rawLine, defaultRegion = 'US') {
  const line = rawLine.trim();
  if (!line) return null;

  if (/^[A-Z0-9]{10}$/i.test(line)) {
    const asin = line.toUpperCase();
    const domainMap = {
      US: 'amazon.com',
      GB: 'amazon.co.uk',
      DE: 'amazon.de',
      FR: 'amazon.fr',
      IT: 'amazon.it',
      ES: 'amazon.es',
      EM: 'amazon.de',
      WO: 'amazon.de',
      JP: 'amazon.co.jp',
      CA: 'amazon.ca',
    };
    return {
      url: `https://www.${domainMap[defaultRegion] || 'amazon.com'}/dp/${asin}`,
      asin,
      site: defaultRegion,
    };
  }

  let urlStr = line;
  if (!/^https?:\/\//i.test(urlStr)) urlStr = 'https://' + urlStr;

  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    let site = defaultRegion;
    if (host.includes('amazon.co.uk')) site = 'GB';
    else if (host.includes('amazon.de')) site = 'DE';
    else if (host.includes('amazon.fr')) site = 'FR';
    else if (host.includes('amazon.it')) site = 'IT';
    else if (host.includes('amazon.es')) site = 'ES';
    else if (host.includes('amazon.co.jp')) site = 'JP';
    else if (host.includes('amazon.ca')) site = 'CA';
    else if (host.includes('amazon.com')) site = 'US';

    const asinMatch =
      u.pathname.match(/\/dp\/([A-Z0-9]{10})/i) ||
      u.pathname.match(/\/gp\/product\/([A-Z0-9]{10})/i) ||
      u.pathname.match(/\/product\/([A-Z0-9]{10})/i) ||
      urlStr.match(/[?&]asin=([A-Z0-9]{10})/i);

    const asin = asinMatch ? asinMatch[1].toUpperCase() : '';
    return { url: asin ? `${u.origin}/dp/${asin}` : u.href, asin, site };
  } catch {
    return null;
  }
}

function cleanKeywordFromTitle(title, brand = '') {
  if (!title) return '';
  let text = title;
  if (brand && brand.length >= 2) {
    const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), '');
  }
  text = text.split(/[|\-–—,(\[]/)[0] || text;
  text = text
    .replace(/\b\d+\s*(pack|pcs|piece|pieces|set|sets|inch|in|cm|mm|oz|ml|lb|lbs|ft)\b/gi, '')
    .replace(
      /\b(upgraded|new|latest|2024|2025|2026|portable|mini|large|small|heavy duty|professional|premium|best|gift|gifts)\b/gi,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();
  const words = text.split(' ').filter(Boolean);
  return words.slice(0, 6).join(' ') || title.split(' ').slice(0, 6).join(' ');
}

// --- Extension Bridge (Amazon extraction only) ---
function sendToExtension(type, payload = {}, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const timer = setTimeout(() => {
      state.pendingRequests.delete(requestId);
      reject(new Error('抓图插件响应超时，请确认已安装并刷新配套 Chrome 插件'));
    }, timeoutMs);

    state.pendingRequests.set(requestId, { resolve, reject, timer });
    window.postMessage({ source: 'IP_WORKBENCH_PAGE', requestId, type, payload }, '*');
  });
}

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data) return;
  const msg = event.data;
  if (msg.source !== 'IP_WORKBENCH_EXT') return;

  if (msg.type === 'EXT_READY') {
    setExtConnected(true);
    return;
  }
  if (msg.type === 'RECORDS_UPDATED') {
    loadRecords();
    return;
  }

  const pending = state.pendingRequests.get(msg.requestId);
  if (pending) {
    clearTimeout(pending.timer);
    state.pendingRequests.delete(msg.requestId);
    if (msg.ok) pending.resolve(msg.data);
    else pending.reject(new Error(msg.error || '插件执行失败'));
  }
});

const isDesktopApp = Boolean(window.electronAPI && window.electronAPI.isDesktopApp);

function setExtConnected(connected) {
  state.extConnected = isDesktopApp ? true : connected;
  const badge = $('#extStatusBadge');
  const text = $('#extStatusText');
  if (isDesktopApp) {
    badge.className = 'badge badge-online';
    text.textContent = '桌面版内置引擎就绪';
    badge.title = '已内置亚马逊抓图引擎，无需安装任何浏览器插件';
  } else {
    badge.className = connected ? 'badge badge-online' : 'badge badge-offline';
    text.textContent = connected ? '抓图插件已连接' : '抓图插件未安装';
    badge.title = connected ? '配套抓图插件已连接' : '点击查看浏览器抓图插件安装指引';
  }
}

async function pingExtension() {
  if (isDesktopApp) {
    setExtConnected(true);
    return;
  }
  try {
    await sendToExtension('PING', {}, 1500);
    setExtConnected(true);
  } catch {
    setExtConnected(false);
  }
}

// --- Backend API ---
async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code;
    throw err;
  }
  return data;
}

function renderApiKeyBadge() {
  const badge = $('#apiKeyBadge');
  const text = $('#apiKeyText');
  const banner = $('#apiKeyBanner');
  if (state.settings.hasApiKey) {
    badge.className = 'badge badge-online';
    text.textContent = `API Key 已就绪 (${state.settings.apiKeyMasked})`;
    banner.classList.add('hidden');
  } else {
    badge.className = 'badge badge-warn';
    text.textContent = '未配置 API Key（点此设置）';
    banner.classList.remove('hidden');
  }
}

function renderRegionPills() {
  document.querySelectorAll('#quickRegionPills .region-pill').forEach((btn) => {
    btn.classList.toggle('active', state.selectedRegions.includes(btn.dataset.region));
  });
}

async function saveSelectedRegionsAsDefault() {
  try {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ defaultRegions: state.selectedRegions }),
    });
  } catch {
    // non-fatal
  }
}

async function loadSettings() {
  const s = await api('/api/settings');
  state.settings = s;
  state.selectedRegions =
    Array.isArray(s.defaultRegions) && s.defaultRegions.length > 0
      ? [...s.defaultRegions]
      : ['DE', 'WO', 'EM', 'FR'];
  renderRegionPills();

  $('#chkDesign').checked = s.enableDesign !== false;
  $('#chkTextTm').checked = s.enableTextTm !== false;
  $('#chkGraphicTm').checked = s.enableGraphicTm !== false;

  $('#settingApiKey').value = '';
  $('#apiKeyStatusHint').innerHTML = s.hasApiKey
    ? `当前已保存 Key：<code>${escapeHtml(s.apiKeyMasked)}</code>（留空保存将保留原 Key）。`
    : 'API Key 仅保存在你本机 <code>data/settings.json</code> 中，不会上传至任何第三方。';
  $('#settingDesignTopK').value = s.designTopK ?? 20;
  $('#settingCooldownMin').value = s.cooldownMinSec ?? 3;
  $('#settingCooldownMax').value = s.cooldownMaxSec ?? 6;
  $('#settingOnlyValid').checked = s.onlyValidPatent !== false;
  $('#settingSkipChecked').checked = s.skipCheckedInBatch !== false;
  $('#settingCloseAmazonTab').checked = s.closeAmazonTab !== false;

  renderApiKeyBadge();
}

async function loadRecords() {
  state.records = await api('/api/records');
  renderRecords();
}

function replaceRecordInState(updated) {
  const idx = state.records.findIndex((r) => r.id === updated.id);
  if (idx !== -1) {
    state.records[idx] = updated;
    renderRecords();
  }
}

// --- Core: Parse Amazon & Call Official SIF API ---
async function parseRecordWithExtension(record) {
  let data;
  if (isDesktopApp) {
    data = await window.electronAPI.fetchAmazonProduct({ url: record.url });
  } else {
    if (!state.extConnected) {
      openModal('guideModal');
      throw new Error('请先安装或刷新配套抓图插件');
    }
    data = await sendToExtension(
      'FETCH_AMAZON_PRODUCT',
      { url: record.url, closeTab: state.settings.closeAmazonTab !== false },
      60000
    );
  }
  const keyword = cleanKeywordFromTitle(data.title, data.brand);
  const updated = await api(`/api/records/${encodeURIComponent(record.id)}`, {
    method: 'PATCH',
    body: JSON.stringify({
      asin: data.asin || record.asin,
      title: data.title || '',
      brand: data.brand || '',
      imageUrl: data.imageUrl || '',
      keyword,
      parseStatus: 'parsed',
      parseError: '',
    }),
  });
  replaceRecordInState(updated);
  return updated;
}

async function detectRecordViaApi(record) {
  if (!state.settings.hasApiKey) {
    openModal('settingsModal');
    throw Object.assign(new Error('请先配置 LinkFox Agent API Key'), { code: 'AUTH_MISSING' });
  }

  // Optimistic running status
  replaceRecordInState({ ...record, detectStatus: 'running', detectError: '' });

  const updated = await api(`/api/records/${encodeURIComponent(record.id)}/detect`, {
    method: 'POST',
    body: JSON.stringify({
      regions: state.selectedRegions.length > 0 ? state.selectedRegions : record.regions || ['DE', 'WO', 'EM', 'FR'],
      enableDesign: $('#chkDesign').checked,
      enableTextTm: $('#chkTextTm').checked,
      enableGraphicTm: $('#chkGraphicTm').checked,
    }),
  });
  state.expandedIds.add(updated.id);
  replaceRecordInState(updated);
  return updated;
}

// --- Anti-Rate-Limit Batch Serial Queue ---
function updateQueueUI(detailText = '') {
  const bar = $('#queueBar');
  const q = state.queue;
  if (!q.running && !q.alertMessage) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  bar.classList.toggle('paused', q.paused && !q.alertMessage);
  bar.classList.toggle('alert', Boolean(q.alertMessage));

  $('#btnQueuePause').classList.toggle('hidden', q.paused);
  $('#btnQueueResume').classList.toggle('hidden', !q.paused);

  if (q.alertMessage) {
    $('#queueTitle').textContent = '⚠️ 触发限流/鉴权异常，队列已暂停';
    $('#queueDetail').textContent = q.alertMessage;
  } else if (q.paused) {
    $('#queueTitle').textContent = `队列已暂停 (${q.index}/${q.ids.length})`;
    $('#queueDetail').textContent = detailText || '点击「继续」恢复批量检测';
  } else {
    $('#queueTitle').textContent = `批量低频检测运行中 (${Math.min(q.index + 1, q.ids.length)}/${q.ids.length})`;
    $('#queueDetail').textContent = detailText;
  }
}

async function startBatchQueue(recordIds) {
  if (state.queue.running) {
    showToast('批量队列正在运行中', 'error');
    return;
  }
  if (!state.settings.hasApiKey) {
    openModal('settingsModal');
    showToast('请先在设置中填写 LinkFox Agent API Key', 'error');
    return;
  }
  if (!recordIds || recordIds.length === 0) {
    showToast('没有需要检测的记录');
    return;
  }

  state.queue = { running: true, paused: false, stopped: false, ids: [...recordIds], index: 0, alertMessage: '' };
  updateQueueUI('准备启动...');
  renderCounts();

  const minSec = Math.max(1, Number(state.settings.cooldownMinSec) || 3);
  const maxSec = Math.max(minSec, Number(state.settings.cooldownMaxSec) || 6);

  while (state.queue.index < state.queue.ids.length && !state.queue.stopped) {
    while (state.queue.paused && !state.queue.stopped) await sleep(300);
    if (state.queue.stopped) break;

    const id = state.queue.ids[state.queue.index];
    let rec = state.records.find((r) => r.id === id);
    if (!rec) {
      state.queue.index++;
      continue;
    }

    if (state.settings.skipCheckedInBatch !== false && rec.detectStatus === 'done') {
      state.queue.index++;
      continue;
    }

    try {
      if (!rec.imageUrl && rec.url) {
        updateQueueUI(`正在抓取亚马逊主图：${rec.asin || rec.url}`);
        rec = await parseRecordWithExtension(rec);
      }

      updateQueueUI(`正在调用官方 SIF API 检测：${rec.asin || rec.title || '本地图片'}...`);
      await detectRecordViaApi(rec);
      state.queue.index++;

      if (state.queue.index < state.queue.ids.length && !state.queue.stopped) {
        const waitSec = Math.floor(Math.random() * (maxSec - minSec + 1)) + minSec;
        for (let s = waitSec; s > 0; s--) {
          if (state.queue.stopped) break;
          while (state.queue.paused && !state.queue.stopped) await sleep(300);
          updateQueueUI(`低频冷却中，${s} 秒后检测下一条...`);
          await sleep(1000);
        }
      }
    } catch (err) {
      await loadRecords();
      if (err.code === 'RATE_LIMIT' || err.code === 'AUTH_INVALID' || err.code === 'AUTH_MISSING') {
        state.queue.paused = true;
        state.queue.alertMessage = err.message;
        updateQueueUI();
        showToast(err.message, 'error');
      } else {
        showToast(`${rec.asin || '商品'} 检测失败：${err.message}`, 'error');
        state.queue.index++;
      }
    }
  }

  const doneCount = state.queue.index;
  const stopped = state.queue.stopped;
  state.queue.running = false;
  state.queue.paused = false;
  state.queue.alertMessage = '';
  updateQueueUI();
  renderCounts();
  showToast(stopped ? `队列已停止（已完成 ${doneCount} 条）` : `批量检测完成，共处理 ${doneCount} 条！`, 'success');
}

// --- Batch Amazon Input ---
async function handleAmazonBatch(autoDetect = false) {
  const raw = $('#urlInput').value.trim();
  if (!raw) return showToast('请先粘贴至少一条亚马逊链接或 ASIN', 'error');
  if (!state.extConnected) {
    openModal('guideModal');
    return showToast('解析亚马逊链接需要先安装/刷新抓图插件', 'error');
  }

  const defaultRegion = state.selectedRegions[0] || 'DE';
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const parsedItems = lines.map((l) => parseAmazonLine(l, defaultRegion)).filter(Boolean);
  if (parsedItems.length === 0) return showToast('未识别到有效的亚马逊链接或 ASIN', 'error');

  const existingAsins = new Set(state.records.map((r) => r.asin).filter(Boolean));
  const freshItems = [];
  let dupCount = 0;
  for (const item of parsedItems) {
    if (item.asin && existingAsins.has(item.asin)) dupCount++;
    else {
      freshItems.push(item);
      if (item.asin) existingAsins.add(item.asin);
    }
  }
  if (freshItems.length === 0) return showToast(`粘贴的 ${dupCount} 个 ASIN 已在列表中（已自动去重）`);
  if (dupCount > 0) showToast(`已跳过 ${dupCount} 个重复 ASIN，入库 ${freshItems.length} 条新商品`);

  $('#btnOneClick').disabled = true;
  $('#btnParseOnly').disabled = true;
  try {
    const created = await api('/api/records', {
      method: 'POST',
      body: JSON.stringify(
        freshItems.map((it) => ({
          sourceType: 'amazon',
          url: it.url,
          asin: it.asin,
          site: state.selectedRegions[0] || it.site,
          regions: [...state.selectedRegions],
          parseStatus: 'pending',
        }))
      ),
    });

    $('#urlInput').value = '';
    state.records = [...created, ...state.records];
    renderRecords();

    for (let i = 0; i < created.length; i++) {
      const rec = created[i];
      $('#taskStatusText').textContent = `正在抓取第 ${i + 1}/${created.length} 条亚马逊商品：${rec.asin || rec.url}`;
      try {
        await parseRecordWithExtension(rec);
      } catch (err) {
        const failed = await api(`/api/records/${encodeURIComponent(rec.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ parseStatus: 'error', parseError: err.message }),
        });
        replaceRecordInState(failed);
        showToast(`抓取失败 (${rec.asin || '链接'}): ${err.message}`, 'error');
      }
    }

    if (autoDetect) {
      startBatchQueue(created.map((c) => c.id));
    }
  } finally {
    $('#btnOneClick').disabled = false;
    $('#btnParseOnly').disabled = false;
    $('#taskStatusText').textContent =
      '💡 官方 API 同步直连，严格串行（并发=1）+ 随机冷却防限流，遇 429 自动暂停保护。';
  }
}

// --- Batch Local Image Upload ---
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function handleLocalFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f.type.startsWith('image/'));
  if (files.length === 0) return showToast('请选择 JPG / PNG / WebP / GIF 格式图片', 'error');
  if (!state.settings.hasApiKey) {
    openModal('settingsModal');
    return showToast('上传本地图片走官方 OSS 接口，请先配置 API Key', 'error');
  }

  const regions = [...state.selectedRegions];
  const createdIds = [];
  showToast(`正在上传 ${files.length} 张本地图片至官方 OSS...`);

  for (const file of files) {
    try {
      const base64Data = await fileToBase64(file);
      const ext = (file.name.split('.').pop() || 'jpg').toLowerCase();
      const uploaded = await api('/api/upload-image', {
        method: 'POST',
        body: JSON.stringify({
          base64Data,
          contentType: file.type || 'image/jpeg',
          fileExtension: ext === 'jpeg' ? 'jpeg' : ext,
        }),
      });

      const baseTitle = file.name.replace(/\.[^.]+$/, '');
      const rec = await api('/api/records', {
        method: 'POST',
        body: JSON.stringify({
          sourceType: 'local',
          site: regions[0] || 'DE',
          regions,
          title: baseTitle,
          keyword: baseTitle,
          imageUrl: uploaded.imageUrl,
          parseStatus: 'parsed',
        }),
      });
      state.records.unshift(rec);
      createdIds.push(rec.id);
      renderRecords();
    } catch (err) {
      showToast(`上传 ${file.name} 失败：${err.message}`, 'error');
    }
  }

  if (createdIds.length > 0) {
    showToast(`成功上传 ${createdIds.length} 张图片，开始批量检测！`, 'success');
    startBatchQueue(createdIds);
  }
}

// --- Side-by-Side Comparison Modal ---
function openCompareModal(recordId, patentIdx) {
  const rec = state.records.find((r) => r.id === recordId);
  const pat = rec?.designResult?.candidates?.[patentIdx];
  if (!rec || !pat) return;

  state.comparing = { recordId, patentIdx };
  $('#cmpMyImg').src = rec.imageUrl || '';
  $('#cmpMyTitle').textContent = rec.title || rec.url || '本地产品图';
  $('#cmpMySub').textContent = `${rec.asin ? 'ASIN: ' + rec.asin + ' · ' : ''}关键词: ${rec.keyword || '-'}`;

  const imgs = pat.images && pat.images.length > 0 ? pat.images : pat.imageUrl ? [pat.imageUrl] : [];
  $('#cmpPatImg').src = imgs[0] || '';

  const strip = $('#cmpPatThumbs');
  if (imgs.length > 1) {
    strip.innerHTML = imgs
      .map(
        (u, i) =>
          `<div class="pat-thumb-mini ${i === 0 ? 'active' : ''}" data-thumb-url="${escapeHtml(u)}"><img src="${escapeHtml(u)}" alt="视图${i + 1}" /></div>`
      )
      .join('');
    strip.classList.remove('hidden');
  } else {
    strip.innerHTML = '';
    strip.classList.add('hidden');
  }

  const troBox = $('#cmpTroAlert');
  if (pat.troCases && pat.troCases.length > 0) {
    troBox.textContent = `🚨 TRO 维权预警：该外观专利关联 ${pat.troCases.length} 条美国法院 TRO 案件记录，强烈建议规避！`;
    troBox.classList.remove('hidden');
  } else {
    troBox.classList.add('hidden');
  }

  $('#cmpPatTitle').textContent = pat.title || pat.primaryIdentifier || '相似外观专利';
  renderCompareMeta(pat);

  $('#cmpGooglePatentLink').href = `https://patents.google.com/?q=${encodeURIComponent(
    pat.primaryIdentifier || pat.registrationNumber || pat.title || ''
  )}`;
  $('#btnLoadProfile').disabled = !pat.designRegistrationId && !pat.primaryIdentifier;
  $('#btnLoadProfile').textContent = '📄 加载完整登记详情';
  openModal('compareModal');
}

function renderCompareMeta(pat, profile = null) {
  const holders = (profile?.holder_names || pat.holderNames || []).join(', ') || '-';
  const designers = (profile?.designer_names || pat.designerNames || []).join(', ') || '-';
  const locs = (profile?.locarno_classes || pat.locarnoClasses || []).join(', ') || '-';
  $('#cmpPatMeta').innerHTML = `
    <div><span>主专利号：</span><strong>${escapeHtml(pat.primaryIdentifier || pat.registrationNumber || '-')}</strong></div>
    <div><span>相关性：</span><strong>${pat.similarity !== null ? pat.similarity + '%' : '-'}</strong></div>
    <div><span>法律状态：</span><strong>${escapeHtml(profile?.simple_legal_status || pat.legalStatus || '-')}</strong></div>
    <div><span>受理局：</span><strong>${escapeHtml(pat.jurisdictionIso2 || pat.jurisdictionCode || '-')}</strong></div>
    <div><span>LOC分类：</span><strong>${escapeHtml(locs)}</strong></div>
    <div><span>申请/授权日：</span><strong>${escapeHtml(profile?.application_date || pat.applicationDate || '-')} / ${escapeHtml(profile?.registration_date || pat.registrationDate || '-')}</strong></div>
    <div style="grid-column: 1 / -1;"><span>权利人：</span><strong>${escapeHtml(holders)}</strong></div>
    <div style="grid-column: 1 / -1;"><span>设计人：</span><strong>${escapeHtml(designers)}</strong></div>
    ${pat.estimatedExpirationDate ? `<div style="grid-column: 1 / -1;"><span>预估到期日：</span><strong>${escapeHtml(pat.estimatedExpirationDate)}</strong></div>` : ''}
  `;
}

// --- Render Helpers ---
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function renderCounts() {
  const all = state.records;
  $('#countAll').textContent = all.length;
  $('#countUnchecked').textContent = all.filter((r) => r.riskStatus === 'unchecked').length;
  $('#countSafe').textContent = all.filter((r) => r.riskStatus === 'safe').length;
  $('#countWarning').textContent = all.filter((r) => r.riskStatus === 'warning').length;
  $('#countDanger').textContent = all.filter((r) => r.riskStatus === 'danger').length;

  const needDetect = all.filter((r) => (r.imageUrl || r.title) && r.detectStatus !== 'done').length;
  $('#countNeedDetect').textContent = needDetect;
  $('#btnBatchQueue').disabled = needDetect === 0 || state.queue.running;
}

function renderSummaryCell(r) {
  if (r.detectStatus === 'running') {
    return `<div class="parse-pill parse-pending">⏳ 官方 API 检测中...</div>`;
  }
  if (r.detectStatus === 'error') {
    return `
      <div class="parse-pill parse-error" title="${escapeHtml(r.detectError)}">检测失败</div>
      <div class="auto-risk-text">${escapeHtml((r.detectError || '').slice(0, 48))}</div>
    `;
  }
  if (!r.designResult && !r.textTmResult && !r.graphicTmResult) {
    return `<span class="auto-risk-text">尚未检测</span>`;
  }

  const pills = [];
  if (r.designResult) {
    const sim = r.designResult.maxSimilarity ?? 0;
    const cls = sim >= 85 ? 'pill-danger' : sim >= 72 ? 'pill-warn' : 'pill-safe';
    pills.push(`<span class="mini-pill ${cls}">📐 外观 ${sim}%</span>`);
    if (r.designResult.troCount > 0) {
      pills.push(`<span class="mini-pill pill-tro">🚨 TRO ${r.designResult.troCount}</span>`);
    }
  }
  if (r.textTmResult) {
    const map = { 0: ['pill-safe', '低'], 1: ['pill-warn', '待核'], 2: ['pill-danger', '高危'] };
    const [cls, lbl] = map[r.textTmResult.radar] || ['pill-safe', '低'];
    pills.push(`<span class="mini-pill ${cls}">🔤 文本 ${lbl}</span>`);
  }
  if (r.graphicTmResult) {
    const map = {
      low_risk: ['pill-safe', '低'],
      medium_risk: ['pill-warn', '中'],
      high_risk: ['pill-danger', '高危'],
      unknown: ['', '未知'],
    };
    const [cls, lbl] = map[r.graphicTmResult.radarResult] || ['', '未知'];
    pills.push(`<span class="mini-pill ${cls}">🎨 图形 ${lbl}</span>`);
  }

  const expanded = state.expandedIds.has(r.id);
  return `
    <div class="summary-pills">${pills.join('')}</div>
    <div class="auto-risk-text">${escapeHtml(r.autoRiskSuggestion || '')}</div>
    <div style="margin-top:4px;">
      <button class="text-btn" data-action="toggle-detail">${expanded ? '收起三合一详情 ▴' : '展开三合一详情 ▾'}</button>
    </div>
  `;
}

function renderDrawerRow(r) {
  const activeTab = state.drawerTab.get(r.id) || (r.designResult ? 'design' : r.textTmResult ? 'textTm' : 'graphicTm');
  const dCount = r.designResult?.candidates?.length || 0;
  const tCount = r.textTmResult?.riskCandidates?.length || 0;
  const gCount = r.graphicTmResult?.items?.length || 0;

  let bodyHtml = '';
  if (activeTab === 'design') {
    const list = r.designResult?.candidates || [];
    if (list.length === 0) {
      bodyHtml = `<div class="auto-risk-text">暂无外观专利候选结果。</div>`;
    } else {
      bodyHtml = `<div class="patent-grid">${list
        .map((p, idx) => {
          const simCls = (p.similarity || 0) >= 85 ? 'pill-danger' : (p.similarity || 0) >= 72 ? 'pill-warn' : 'pill-safe';
          return `
            <div class="patent-card">
              <div class="patent-thumb" data-action="compare" data-rec-id="${escapeHtml(r.id)}" data-pat-idx="${idx}" title="点击左右同屏放大比对">
                ${p.imageUrl ? `<img src="${escapeHtml(p.imageUrl)}" alt="专利图" loading="lazy" />` : '<span>无图</span>'}
                ${p.images?.length > 1 ? `<span class="thumb-count-badge">${p.images.length}图</span>` : ''}
              </div>
              <div class="patent-name" title="${escapeHtml(p.title)}">${escapeHtml(p.title || p.primaryIdentifier || '外观专利')}</div>
              <div class="patent-meta-row">
                <span class="patent-no">${escapeHtml(p.primaryIdentifier || '-')}</span>
                <span>${escapeHtml(p.jurisdictionIso2 || '')} · ${escapeHtml(p.legalStatus || '')}</span>
              </div>
              <div class="patent-meta-row">
                <span class="mini-pill ${simCls}">相似 ${p.similarity !== null ? p.similarity + '%' : '-'}</span>
                ${p.troCases?.length > 0 ? `<span class="mini-pill pill-tro">🚨 TRO ${p.troCases.length}</span>` : ''}
                <button class="text-btn" data-action="compare" data-rec-id="${escapeHtml(r.id)}" data-pat-idx="${idx}">🔍 比对</button>
              </div>
              <div class="patent-meta-row">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml((p.holderNames || []).join(', '))}">${escapeHtml((p.holderNames || []).join(', ') || '-')}</span>
              </div>
            </div>
          `;
        })
        .join('')}</div>`;
    }
  } else if (activeTab === 'textTm') {
    const list = r.textTmResult?.riskCandidates || [];
    if (list.length === 0) {
      bodyHtml = `<div class="auto-risk-text">未检出文本商标风险词（标题相对安全）。</div>`;
    } else {
      bodyHtml = `
        <table class="tm-table">
          <thead>
            <tr>
              <th>风险等级</th>
              <th>命中商标词</th>
              <th>标题匹配片段</th>
              <th>法域 / 尼斯分类</th>
              <th>权利人</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            ${list
              .map((t) => {
                const cls = t.riskLevel === 'high' ? 'pill-danger' : t.riskLevel === 'medium' ? 'pill-warn' : 'pill-safe';
                const lbl = t.riskLevel === 'high' ? '高风险' : t.riskLevel === 'medium' ? '中风险' : '低风险';
                return `
                  <tr>
                    <td><span class="mini-pill ${cls}">${lbl}</span></td>
                    <td>
                      <strong>${escapeHtml(t.trademarkName)}</strong>
                      ${t.isFamous ? '<span class="tag-chip">著名商标</span>' : ''}
                      ${t.isAmazonBrand ? '<span class="tag-chip">亚马逊品牌</span>' : ''}
                    </td>
                    <td>${escapeHtml(t.matchedText || '-')}</td>
                    <td>${escapeHtml(t.region || '-')} · ${escapeHtml(t.niceClass || '-')}</td>
                    <td>${escapeHtml(t.holder || '-')}</td>
                    <td>${escapeHtml(t.statusSummary || '-')}</td>
                  </tr>
                `;
              })
              .join('')}
          </tbody>
        </table>
      `;
    }
  } else if (activeTab === 'graphicTm') {
    const list = r.graphicTmResult?.items || [];
    if (list.length === 0) {
      bodyHtml = `<div class="auto-risk-text">未检出相似图形商标。</div>`;
    } else {
      bodyHtml = `<div class="patent-grid">${list
        .map((g) => {
          const cls =
            g.subRadarResult === 'high_risk'
              ? 'pill-danger'
              : g.subRadarResult === 'medium_risk'
                ? 'pill-warn'
                : 'pill-safe';
          const lbl =
            g.subRadarResult === 'high_risk'
              ? '高风险'
              : g.subRadarResult === 'medium_risk'
                ? '中风险'
                : '低风险';
          return `
            <div class="patent-card">
              <div class="patent-thumb">
                ${g.image ? `<img src="${escapeHtml(g.image)}" alt="图形商标" loading="lazy" />` : '<span>无图</span>'}
              </div>
              <div class="patent-name" title="${escapeHtml(g.trademarkName)}">${escapeHtml(g.trademarkName || g.registrationNumber || '图形商标')}</div>
              <div class="patent-meta-row">
                <span class="patent-no">${escapeHtml(g.registrationNumber || '-')}</span>
                <span>${escapeHtml(g.officeCode || '')} · ${escapeHtml(g.status || '')}</span>
              </div>
              <div class="patent-meta-row">
                <span>相似 <strong>${g.similarity !== null ? g.similarity + '%' : '-'}</strong></span>
                <span class="mini-pill ${cls}">${lbl}</span>
              </div>
              <div class="patent-meta-row">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(g.applicantName)}">${escapeHtml(g.applicantName || '-')}</span>
              </div>
            </div>
          `;
        })
        .join('')}</div>`;
    }
  }

  return `
    <tr class="detail-row" data-detail-for="${escapeHtml(r.id)}">
      <td colspan="7">
        <div class="drawer-header">
          <div class="drawer-tabs">
            <button class="drawer-tab ${activeTab === 'design' ? 'active' : ''}" data-action="drawer-tab" data-rec-id="${escapeHtml(r.id)}" data-tab="design">📐 外观专利 (${dCount})</button>
            <button class="drawer-tab ${activeTab === 'textTm' ? 'active' : ''}" data-action="drawer-tab" data-rec-id="${escapeHtml(r.id)}" data-tab="textTm">🔤 文本商标 (${tCount})</button>
            <button class="drawer-tab ${activeTab === 'graphicTm' ? 'active' : ''}" data-action="drawer-tab" data-rec-id="${escapeHtml(r.id)}" data-tab="graphicTm">🎨 图形商标 (${gCount})</button>
          </div>
          <button class="btn btn-secondary btn-sm" data-action="toggle-detail" data-rec-id="${escapeHtml(r.id)}">收起</button>
        </div>
        ${bodyHtml}
      </td>
    </tr>
  `;
}

function renderRecords() {
  renderCounts();
  const q = state.search.trim().toLowerCase();
  const list = state.records.filter((r) => {
    if (state.filter !== 'all' && r.riskStatus !== state.filter) return false;
    if (!q) return true;
    const patText = (r.designResult?.candidates || []).map((p) => `${p.primaryIdentifier} ${(p.holderNames || []).join(' ')}`).join(' ');
    const tmText = (r.textTmResult?.riskCandidates || []).map((t) => `${t.trademarkName} ${t.holder}`).join(' ');
    return [r.asin, r.title, r.keyword, r.brand, r.note, r.url, patText, tmText].join(' ').toLowerCase().includes(q);
  });

  const tbody = $('#recordsBody');
  const empty = $('#emptyState');
  const table = $('#recordsTable');

  if (list.length === 0) {
    empty.classList.remove('hidden');
    table.classList.add('hidden');
    tbody.innerHTML = '';
    return;
  }

  empty.classList.add('hidden');
  table.classList.remove('hidden');

  tbody.innerHTML = list
    .map((r) => {
      const thumbHtml = r.imageUrl
        ? `<a href="${escapeHtml(r.imageUrl)}" target="_blank" title="查看大图"><img src="${escapeHtml(r.imageUrl)}" alt="主图" /></a>`
        : r.parseStatus === 'pending'
          ? `<span>抓取中</span>`
          : `<span>无图</span>`;

      const statusPill =
        r.parseStatus === 'pending'
          ? `<div class="parse-pill parse-pending">抓取中...</div>`
          : r.parseStatus === 'error'
            ? `<div class="parse-pill parse-error" title="${escapeHtml(r.parseError)}">抓取失败</div>`
            : '';

      const idLabel = r.url
        ? `<a class="asin-link" href="${escapeHtml(r.url)}" target="_blank" rel="noopener">${escapeHtml(r.asin || '查看链接')}</a>`
        : `<span class="asin-link" style="color:var(--text);">本地图片</span>`;

      const regionsLabel =
        Array.isArray(r.regions) && r.regions.length > 0 ? r.regions.join(' · ') : r.site || 'US';

      const mainRow = `
        <tr class="record-row" data-id="${escapeHtml(r.id)}">
          <td><div class="thumb-wrap">${thumbHtml}</div></td>
          <td>
            ${idLabel}
            <div><span class="site-tag">${escapeHtml(regionsLabel)}</span></div>
            ${statusPill}
          </td>
          <td>
            <div class="title-text" title="${escapeHtml(r.title)}">${escapeHtml(r.title || r.url || '未命名产品')}</div>
            <input type="text" class="keyword-input" data-field="keyword" value="${escapeHtml(r.keyword || '')}" placeholder="输入检索关键词..." />
          </td>
          <td>${renderSummaryCell(r)}</td>
          <td>
            <select class="risk-select risk-${escapeHtml(r.riskStatus || 'unchecked')}" data-field="riskStatus">
              <option value="unchecked" ${r.riskStatus === 'unchecked' ? 'selected' : ''}>待排查</option>
              <option value="safe" ${r.riskStatus === 'safe' ? 'selected' : ''}>✅ 安全</option>
              <option value="warning" ${r.riskStatus === 'warning' ? 'selected' : ''}>⚠️ 疑似风险</option>
              <option value="danger" ${r.riskStatus === 'danger' ? 'selected' : ''}>🚨 高危侵权</option>
            </select>
            <div class="meta-sub">${formatTime(r.lastCheckedAt || r.createdAt)}</div>
          </td>
          <td>
            <input type="text" class="note-input" data-field="note" value="${escapeHtml(r.note || '')}" placeholder="备注专利号/结论..." />
          </td>
          <td>
            <div class="row-actions">
              <button class="btn btn-primary btn-sm" data-action="detect" ${(!r.imageUrl && !r.title) || r.detectStatus === 'running' ? 'disabled' : ''}>
                ${r.detectStatus === 'done' ? '🔁 重查' : '🚀 检测'}
              </button>
              ${r.url ? `<button class="btn btn-secondary btn-sm" data-action="reparse" title="重新抓取亚马逊主图和标题">🔄</button>` : ''}
              <button class="btn btn-danger-ghost btn-sm" data-action="delete" title="删除记录">🗑</button>
            </div>
          </td>
        </tr>
      `;

      const hasAnyResult = r.designResult || r.textTmResult || r.graphicTmResult;
      const detailRow = state.expandedIds.has(r.id) && hasAnyResult ? renderDrawerRow(r) : '';
      return mainRow + detailRow;
    })
    .join('');
}

function openModal(id) { $(`#${id}`).classList.remove('hidden'); }
function closeModal(id) { $(`#${id}`).classList.add('hidden'); }

// --- Bind Events ---
function bindEvents() {
  // Multi-select region pills & presets
  $('#quickRegionPills').addEventListener('click', (e) => {
    const pill = e.target.closest('.region-pill');
    if (!pill) return;
    const code = pill.dataset.region;
    if (state.selectedRegions.includes(code)) {
      if (state.selectedRegions.length === 1) {
        showToast('请至少保留 1 个检测法域');
        return;
      }
      state.selectedRegions = state.selectedRegions.filter((r) => r !== code);
    } else {
      state.selectedRegions = [...state.selectedRegions, code];
    }
    renderRegionPills();
    saveSelectedRegionsAsDefault();
  });

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedRegions = btn.dataset.preset.split(',').filter(Boolean);
      renderRegionPills();
      saveSelectedRegionsAsDefault();
      showToast(`已切换检测法域：${state.selectedRegions.join(' · ')}`);
    });
  });

  // Input mode tabs
  $('#inputModeTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.mode-tab');
    if (!tab) return;
    document.querySelectorAll('.mode-tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    const mode = tab.dataset.mode;
    $('#modeAmazonBox').classList.toggle('hidden', mode !== 'amazon');
    $('#modeLocalBox').classList.toggle('hidden', mode !== 'local');
  });

  // Drop zone for local images
  const dz = $('#dropZone');
  const fi = $('#localFileInput');
  dz.addEventListener('click', () => fi.click());
  fi.addEventListener('change', (e) => {
    handleLocalFiles(e.target.files);
    fi.value = '';
  });
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    handleLocalFiles(e.dataTransfer.files);
  });

  $('#btnOneClick').addEventListener('click', () => handleAmazonBatch(true));
  $('#btnParseOnly').addEventListener('click', () => handleAmazonBatch(false));

  $('#btnSettings').addEventListener('click', () => openModal('settingsModal'));
  $('#apiKeyBadge').addEventListener('click', () => openModal('settingsModal'));
  $('#btnBannerKey').addEventListener('click', () => openModal('settingsModal'));
  $('#extStatusBadge').addEventListener('click', () => {
    if (isDesktopApp) {
      showToast('当前为独立桌面版，已内置亚马逊抓图引擎，无需安装浏览器插件！', 'success');
    } else {
      openModal('guideModal');
    }
  });

  $('#btnBatchQueue').addEventListener('click', () => {
    const ids = state.records.filter((r) => (r.imageUrl || r.title) && r.detectStatus !== 'done').map((r) => r.id);
    startBatchQueue(ids);
  });

  $('#btnQueuePause').addEventListener('click', () => { state.queue.paused = true; updateQueueUI('已手动暂停'); });
  $('#btnQueueResume').addEventListener('click', () => { state.queue.paused = false; state.queue.alertMessage = ''; updateQueueUI('恢复检测中...'); });
  $('#btnQueueStop').addEventListener('click', () => { state.queue.stopped = true; state.queue.paused = false; state.queue.alertMessage = ''; updateQueueUI(); });

  document.querySelectorAll('[data-close]').forEach((btn) => btn.addEventListener('click', () => closeModal(btn.dataset.close)));
  document.querySelectorAll('.modal-backdrop').forEach((bd) => bd.addEventListener('click', () => bd.closest('.modal').classList.add('hidden')));

  // Test API Key
  $('#btnTestKey').addEventListener('click', async () => {
    const btn = $('#btnTestKey');
    const rawKey = $('#settingApiKey').value.trim();
    btn.disabled = true;
    btn.textContent = '⏳ 测试中...';
    try {
      const res = await api('/api/sif/test-key', {
        method: 'POST',
        body: JSON.stringify({ apiKey: rawKey }),
      });
      showToast(`✅ API Key 连通成功！支持 ${res.regionsCount} 个法域`, 'success');
    } catch (err) {
      showToast(`❌ 测试失败：${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '🔍 测试连通';
    }
  });

  // Save settings
  $('#btnSaveSettings').addEventListener('click', async () => {
    const minSec = Math.max(1, parseInt($('#settingCooldownMin').value, 10) || 3);
    const maxSec = Math.max(minSec, parseInt($('#settingCooldownMax').value, 10) || 6);
    const payload = {
      apiKey: $('#settingApiKey').value.trim(),
      defaultRegions: [...state.selectedRegions],
      designTopK: Math.min(100, Math.max(5, parseInt($('#settingDesignTopK').value, 10) || 20)),
      cooldownMinSec: minSec,
      cooldownMaxSec: maxSec,
      onlyValidPatent: $('#settingOnlyValid').checked,
      skipCheckedInBatch: $('#settingSkipChecked').checked,
      closeAmazonTab: $('#settingCloseAmazonTab').checked,
      enableDesign: $('#chkDesign').checked,
      enableTextTm: $('#chkTextTm').checked,
      enableGraphicTm: $('#chkGraphicTm').checked,
    };
    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
      await loadSettings();
      closeModal('settingsModal');
      showToast('设置已保存！', 'success');
    } catch (err) {
      showToast('保存失败：' + err.message, 'error');
    }
  });

  // Compare modal thumbnail switch & Load full profile
  $('#cmpPatThumbs').addEventListener('click', (e) => {
    const thumb = e.target.closest('.pat-thumb-mini');
    if (!thumb) return;
    document.querySelectorAll('.pat-thumb-mini').forEach((t) => t.classList.remove('active'));
    thumb.classList.add('active');
    $('#cmpPatImg').src = thumb.dataset.thumbUrl;
  });

  $('#btnLoadProfile').addEventListener('click', async () => {
    if (!state.comparing) return;
    const rec = state.records.find((r) => r.id === state.comparing.recordId);
    const pat = rec?.designResult?.candidates?.[state.comparing.patentIdx];
    if (!pat) return;

    const btn = $('#btnLoadProfile');
    btn.disabled = true;
    btn.textContent = '⏳ 加载中...';
    try {
      const payload = pat.designRegistrationId
        ? { designRegistrationIds: [pat.designRegistrationId] }
        : { primaryIdentifier: pat.primaryIdentifier, jurisdictionIso2: pat.jurisdictionIso2 };
      const res = await api('/api/sif/design-profile', { method: 'POST', body: JSON.stringify(payload) });
      if (res.items && res.items[0]) {
        renderCompareMeta(pat, res.items[0]);
        btn.textContent = '✅ 已加载完整详情';
      } else {
        btn.textContent = '无更多详情';
      }
    } catch (err) {
      showToast('加载详情失败：' + err.message, 'error');
      btn.disabled = false;
      btn.textContent = '📄 加载完整登记详情';
    }
  });

  document.querySelectorAll('[data-verdict]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!state.comparing) return;
      const updated = await api(`/api/records/${encodeURIComponent(state.comparing.recordId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ riskStatus: btn.dataset.verdict }),
      });
      replaceRecordInState(updated);
      closeModal('compareModal');
      showToast('已更新人工结论！', 'success');
    });
  });

  // Filters & search
  $('#filterTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    document.querySelectorAll('#filterTabs .tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    state.filter = tab.dataset.filter;
    renderRecords();
  });
  $('#searchInput').addEventListener('input', (e) => { state.search = e.target.value; renderRecords(); });

  // Table delegated events
  $('#recordsBody').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === 'compare') {
      openCompareModal(btn.dataset.recId, parseInt(btn.dataset.patIdx, 10));
      return;
    }
    if (action === 'drawer-tab') {
      state.drawerTab.set(btn.dataset.recId, btn.dataset.tab);
      renderRecords();
      return;
    }

    const row = btn.closest('tr');
    const id = btn.dataset.recId || row?.dataset.id;
    const record = state.records.find((r) => r.id === id);
    if (!record) return;

    if (action === 'toggle-detail') {
      if (state.expandedIds.has(id)) state.expandedIds.delete(id);
      else state.expandedIds.add(id);
      renderRecords();
    } else if (action === 'detect') {
      try {
        showToast(`正在调用官方 SIF API 检测：${record.asin || record.title}...`);
        await detectRecordViaApi(record);
        showToast('三合一检测完成！', 'success');
      } catch (err) {
        await loadRecords();
        showToast(err.message, 'error');
      }
    } else if (action === 'reparse') {
      btn.disabled = true;
      try {
        await parseRecordWithExtension(record);
        showToast('重新抓取亚马逊信息成功！', 'success');
      } catch (err) {
        showToast('抓取失败：' + err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    } else if (action === 'delete') {
      await api(`/api/records/${encodeURIComponent(id)}`, { method: 'DELETE' });
      state.records = state.records.filter((r) => r.id !== id);
      state.expandedIds.delete(id);
      renderRecords();
      showToast('已删除记录');
    }
  });

  $('#recordsBody').addEventListener('change', async (e) => {
    const input = e.target.closest('[data-field]');
    if (!input) return;
    const row = input.closest('tr');
    const id = row?.dataset.id;
    const field = input.dataset.field;
    if (!id || !field) return;
    try {
      const updated = await api(`/api/records/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ [field]: input.value }),
      });
      replaceRecordInState(updated);
    } catch (err) {
      showToast('更新失败：' + err.message, 'error');
    }
  });
}

(async function init() {
  bindEvents();
  await Promise.all([loadSettings(), loadRecords()]);
  setTimeout(pingExtension, 450);
})();
