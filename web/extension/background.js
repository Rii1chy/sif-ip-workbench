// Lightweight background service worker:
// Only responsible for extracting Amazon product info (main image, title, brand, ASIN)
// All LinkFox SIF detection is handled directly by the local backend via official REST APIs.

const WORKBENCH_API = 'http://127.0.0.1:3456';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

function waitForTabComplete(tabId, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      fn(val);
    };

    const timer = setTimeout(() => {
      finish(resolve);
    }, timeoutMs);

    function onUpdated(updatedTabId, info, tab) {
      if (updatedTabId !== tabId) return;
      if (info.status === 'complete' && tab && isHttpUrl(tab.url)) {
        finish(resolve);
      }
    }

    function onRemoved(removedTabId) {
      if (removedTabId === tabId) {
        finish(reject, new Error('标签页已关闭'));
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) {
        finish(reject, new Error('标签页已关闭'));
        return;
      }
      // Only resolve early if it actually finished loading an http(s) URL (never about:blank)
      if (tab && tab.status === 'complete' && isHttpUrl(tab.url)) {
        finish(resolve);
      }
    });
  });
}

function extractAmazonPageData() {
  const bodyText = (document.body?.innerText || '').slice(0, 2500);
  const titleText = document.title || '';

  const hasProductMarkers = Boolean(
    document.querySelector('#productTitle') ||
      document.querySelector('#landingImage') ||
      document.querySelector('#imgBlkFront') ||
      document.querySelector('#ebooksImgBlkFront') ||
      document.querySelector('#imageBlock')
  );

  const isCaptcha =
    Boolean(document.querySelector('form[action*="validateCaptcha"]')) ||
    /enter the characters you see below|type the characters you see in this image|sorry, we just need to make sure you're not a robot/i.test(
      bodyText
    ) ||
    /robot check|captcha|sorry! something went wrong/i.test(titleText);

  const isSoftInterstitial =
    !hasProductMarkers &&
    /continue shopping|click the button below|opfcaptcha|api-services-support@amazon/i.test(bodyText);

  if (isCaptcha || isSoftInterstitial) {
    return { captcha: true };
  }

  let title = '';
  const titleEl = document.querySelector('#productTitle') || document.querySelector('h1 span');
  if (titleEl) title = titleEl.textContent.trim();
  if (!title) {
    const ogTitle = document.querySelector('meta[property="og:title"]');
    if (ogTitle && ogTitle.content) title = ogTitle.content.trim();
  }

  const brandEl = document.querySelector('#bylineInfo');
  let brand = brandEl ? brandEl.textContent.trim() : '';
  brand = brand
    .replace(
      /^(Visit the|Besuche den|Visiter la boutique|Visita lo Store di|Visita la tienda de|Brand:|Marke:|Marque\s*:)\s*/i,
      ''
    )
    .replace(/\s*(Store|Shop|-Store)$/i, '')
    .trim();

  let imageUrl = '';
  const imgEl =
    document.querySelector('#landingImage') ||
    document.querySelector('#imgBlkFront') ||
    document.querySelector('#ebooksImgBlkFront') ||
    document.querySelector('#main-image-container img') ||
    document.querySelector('img[data-old-hires]');

  if (imgEl) {
    imageUrl = imgEl.getAttribute('data-old-hires') || '';
    if (!imageUrl) {
      const dyn = imgEl.getAttribute('data-a-dynamic-image');
      if (dyn) {
        try {
          const map = JSON.parse(dyn);
          const entries = Object.entries(map);
          entries.sort((a, b) => (b[1][0] || 0) * (b[1][1] || 0) - (a[1][0] || 0) * (a[1][1] || 0));
          if (entries.length > 0) imageUrl = entries[0][0];
        } catch {}
      }
    }
    if (!imageUrl) imageUrl = imgEl.src || '';
  }
  if (!imageUrl) {
    const ogImg = document.querySelector('meta[property="og:image"]');
    if (ogImg && ogImg.content && /^https?:\/\//i.test(ogImg.content)) {
      imageUrl = ogImg.content.trim();
    }
  }

  const asinMatch =
    location.pathname.match(/\/dp\/([A-Z0-9]{10})/i) ||
    location.pathname.match(/\/gp\/product\/([A-Z0-9]{10})/i);
  const asinInput = document.querySelector('input#ASIN') || document.querySelector('input[name="ASIN"]');
  const asin = (asinMatch ? asinMatch[1] : asinInput ? asinInput.value : '').toUpperCase();

  return {
    captcha: false,
    title,
    brand,
    imageUrl,
    asin,
  };
}

async function fetchAmazonProduct({ url, closeTab = true }) {
  const tab = await chrome.tabs.create({ url, active: false });
  let keepTabOpen = false;
  try {
    await waitForTabComplete(tab.id, 25000);

    let data = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      await sleep(attempt === 0 ? 700 : 900);
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: extractAmazonPageData,
      });
      data = results && results[0] ? results[0].result : null;
      if (!data) continue;
      if (data.captcha) {
        keepTabOpen = true;
        await chrome.tabs.update(tab.id, { active: true });
        throw new Error('亚马逊页面触发了人机验证或拦截页，已为您切到该标签页，请手动完成后回到工作台点击「重新抓取」');
      }
      if (data.title || data.imageUrl) {
        break;
      }
    }

    if (!data || (!data.title && !data.imageUrl)) {
      throw new Error('未提取到商品标题和主图，请确认链接有效、网络正常或商品未下架');
    }

    if (closeTab && !keepTabOpen) {
      chrome.tabs.remove(tab.id).catch(() => {});
    }
    return data;
  } catch (err) {
    if (closeTab && !keepTabOpen) {
      chrome.tabs.remove(tab.id).catch(() => {});
    }
    throw err;
  }
}

async function handleQuickAddFromAmazon(product) {
  const createRes = await fetch(`${WORKBENCH_API}/api/records`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...product,
      sourceType: 'amazon',
      parseStatus: 'parsed',
    }),
  });
  if (!createRes.ok) throw new Error('写入本地工作台失败，请确认已双击启动工作台');
  const record = await createRes.json();

  // Trigger immediate API detection if configured
  fetch(`${WORKBENCH_API}/api/records/${encodeURIComponent(record.id)}/detect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  }).catch(() => {});

  const wbTabs = await chrome.tabs.query({
    url: ['http://localhost:3456/*', 'http://127.0.0.1:3456/*'],
  });
  for (const t of wbTabs) {
    chrome.tabs.sendMessage(t.id, { type: 'WORKBENCH_REFRESH' }).catch(() => {});
  }
  return record;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'PING') {
    sendResponse({ ok: true, data: { version: '3.1.0' } });
    return;
  }

  if (msg.type === 'FETCH_AMAZON_PRODUCT') {
    fetchAmazonProduct(msg.payload)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'QUICK_ADD_FROM_AMAZON') {
    handleQuickAddFromAmazon(msg.payload)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});
