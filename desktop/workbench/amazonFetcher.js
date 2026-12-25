const { URL } = require('url');

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MARKETPLACE_LANG = {
  'amazon.de': 'de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7',
  'amazon.fr': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
  'amazon.it': 'it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7',
  'amazon.es': 'es-ES,es;q=0.9,en-US;q=0.8,en;q=0.7',
  'amazon.co.uk': 'en-GB,en;q=0.9',
  'amazon.co.jp': 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7',
  'amazon.ca': 'en-CA,en;q=0.9,fr-CA;q=0.8',
  'amazon.com': 'en-US,en;q=0.9',
};

// Lightweight in-memory visitor cookie jar (for standalone Node fallback; Electron uses persist:amazon session)
const hostCookieJar = new Map();

function getAcceptLanguage(hostname) {
  const host = String(hostname || '').toLowerCase();
  for (const [domain, lang] of Object.entries(MARKETPLACE_LANG)) {
    if (host.endsWith(domain)) return lang;
  }
  return 'en-US,en;q=0.9';
}

function buildHeaders(urlObj, cookieHeader = '') {
  const headers = {
    'User-Agent': CHROME_UA,
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': getAcceptLanguage(urlObj.hostname),
    'Cache-Control': 'max-age=0',
    'Sec-CH-UA': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
  };
  if (cookieHeader) headers.Cookie = cookieHeader;
  return headers;
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return '';
      }
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]*>/g, ' '));
}

function extractTagInnerById(html, id) {
  const re = new RegExp(`<([a-z0-9]+)[^>]*\\bid=["']${id}["'][^>]*>([\\s\\S]*?)<\\/\\1>`, 'i');
  const m = html.match(re);
  return m ? stripTags(m[2]) : '';
}

function extractAttrFromTagById(html, id, attr) {
  const tagRe = new RegExp(`<[^>]*\\bid=["']${id}["'][^>]*>`, 'i');
  const tagMatch = html.match(tagRe);
  if (!tagMatch) return '';
  const tag = tagMatch[0];
  const attrRe = new RegExp(`\\b${attr}=(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = tag.match(attrRe);
  return m ? decodeHtmlEntities(m[1] ?? m[2] ?? '') : '';
}

function pickLargestFromDynamicImage(jsonStr) {
  if (!jsonStr) return '';
  try {
    const map = JSON.parse(jsonStr);
    const entries = Object.entries(map);
    entries.sort(
      (a, b) => ((b[1]?.[0] || 0) * (b[1]?.[1] || 0)) - ((a[1]?.[0] || 0) * (a[1]?.[1] || 0))
    );
    return entries.length > 0 ? entries[0][0] : '';
  } catch {
    return '';
  }
}

function normalizeAmazonImageUrl(url) {
  if (!url) return '';
  const cleaned = String(url).replace(/\\u002F/g, '/').replace(/\\\//g, '/').trim();
  if (!/^https?:\/\//i.test(cleaned)) return '';
  if (/sprite|transparent-pixel|grey-pixel|nav-sprite|loading/i.test(cleaned)) return '';
  return cleaned;
}

function parseAmazonHtml(html, finalUrl = '') {
  const textSample = String(html || '').slice(0, 60000);
  const isCaptcha =
    /action=["'][^"']*validateCaptcha/i.test(html) ||
    /enter the characters you see below|type the characters you see in this image|sorry, we just need to make sure you're not a robot/i.test(
      textSample
    ) ||
    /<title>\s*(Robot Check|Amazon\.[^<]*CAPTCHA|Sorry! Something went wrong)/i.test(textSample);

  if (isCaptcha) {
    return { blocked: true, reason: 'captcha' };
  }

  // Soft interstitial ("Click the button below to continue shopping")
  const hasProductMarkers =
    /id=["']productTitle["']/i.test(html) ||
    /id=["']landingImage["']/i.test(html) ||
    /id=["']imgBlkFront["']/i.test(html) ||
    /id=["']imageBlock["']/i.test(html);

  if (
    !hasProductMarkers &&
    /continue shopping|opfcaptcha|api-services-support@amazon/i.test(textSample)
  ) {
    return { blocked: true, reason: 'bot_check' };
  }

  // 1. Title
  let title = extractTagInnerById(html, 'productTitle');
  if (!title) {
    const ogTitle =
      html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']/i) ||
      html.match(/<meta[^>]*name=["']title["'][^>]*content=["']([^"']+)["']/i);
    if (ogTitle) title = decodeHtmlEntities(ogTitle[1]);
  }
  if (!title) {
    const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (titleTag) {
      title = stripTags(titleTag[1])
        .replace(/^Amazon\.[a-z.]+\s*[:：\-|]\s*/i, '')
        .replace(/\s*[:：\-|]\s*Amazon\.[a-z.]+.*$/i, '')
        .trim();
    }
  }

  // 2. Brand
  let brand = extractTagInnerById(html, 'bylineInfo');
  if (!brand) {
    const brandJson = html.match(/"brand"\s*:\s*"([^"]{1,80})"/i);
    if (brandJson) brand = decodeHtmlEntities(brandJson[1]);
  }
  brand = brand
    .replace(/^(Visit the|Besuche den|Visiter la boutique|Visita lo Store di|Visita la tienda de|Brand:|Marke:|Marque\s*:)\s*/i, '')
    .replace(/\s*(Store|Shop|-Store)$/i, '')
    .trim();

  // 3. High-res Main Image
  let imageUrl = '';
  for (const id of ['landingImage', 'imgBlkFront', 'ebooksImgBlkFront']) {
    imageUrl = normalizeAmazonImageUrl(extractAttrFromTagById(html, id, 'data-old-hires'));
    if (imageUrl) break;
    imageUrl = normalizeAmazonImageUrl(
      pickLargestFromDynamicImage(extractAttrFromTagById(html, id, 'data-a-dynamic-image'))
    );
    if (imageUrl) break;
  }

  if (!imageUrl) {
    const hiResMatch = html.match(/"hiRes"\s*:\s*"(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i);
    if (hiResMatch) imageUrl = normalizeAmazonImageUrl(hiResMatch[1]);
  }
  if (!imageUrl) {
    const largeMatch = html.match(/"large"\s*:\s*"(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i);
    if (largeMatch) imageUrl = normalizeAmazonImageUrl(largeMatch[1]);
  }
  if (!imageUrl) {
    for (const id of ['landingImage', 'imgBlkFront', 'ebooksImgBlkFront']) {
      imageUrl = normalizeAmazonImageUrl(extractAttrFromTagById(html, id, 'src'));
      if (imageUrl) break;
    }
  }
  if (!imageUrl) {
    const ogImg =
      html.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i);
    if (ogImg) imageUrl = normalizeAmazonImageUrl(ogImg[1]);
  }

  // 4. ASIN
  let asin = '';
  const urlAsin =
    String(finalUrl || '').match(/\/dp\/([A-Z0-9]{10})/i) ||
    String(finalUrl || '').match(/\/gp\/product\/([A-Z0-9]{10})/i);
  if (urlAsin) asin = urlAsin[1].toUpperCase();
  if (!asin) {
    const inputAsin =
      html.match(/<input[^>]*id=["']ASIN["'][^>]*value=["']([A-Z0-9]{10})["']/i) ||
      html.match(/<input[^>]*name=["']ASIN["'][^>]*value=["']([A-Z0-9]{10})["']/i) ||
      html.match(/"asin"\s*:\s*"([A-Z0-9]{10})"/i);
    if (inputAsin) asin = inputAsin[1].toUpperCase();
  }

  return { blocked: false, title, brand, imageUrl, asin };
}

function saveSetCookies(hostname, res) {
  let setCookies = [];
  if (res.headers && typeof res.headers.getSetCookie === 'function') {
    setCookies = res.headers.getSetCookie();
  } else if (res.headers && typeof res.headers.get === 'function') {
    const raw = res.headers.get('set-cookie');
    if (raw) setCookies = raw.split(/,(?=\s*[a-zA-Z0-9_\-]+=)/);
  }
  if (!setCookies.length) return;

  const existing = hostCookieJar.get(hostname) || new Map();
  for (const line of setCookies) {
    const pair = String(line).split(';')[0];
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (k && v && v !== '""') existing.set(k, v);
    }
  }
  hostCookieJar.set(hostname, existing);
}

function getCookieHeader(hostname) {
  const jar = hostCookieJar.get(hostname);
  if (!jar || jar.size === 0) return '';
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function doHttpGet(targetUrl, { fetchImpl, manageCookies, timeoutMs }) {
  const urlObj = new URL(targetUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const cookieHeader = manageCookies ? getCookieHeader(urlObj.hostname) : '';
    const res = await fetchImpl(targetUrl, {
      method: 'GET',
      headers: buildHeaders(urlObj, cookieHeader),
      redirect: 'follow',
      signal: controller.signal,
    });
    if (manageCookies) saveSetCookies(urlObj.hostname, res);
    const html = await res.text();
    return { status: res.status, finalUrl: res.url || targetUrl, html };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAmazonProductHttp(rawUrl, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const manageCookies = options.manageCookies !== false;
  const timeoutMs = options.timeoutMs || 20000;

  let targetUrl = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(targetUrl)) targetUrl = 'https://' + targetUrl;
  const urlObj = new URL(targetUrl);

  let resp;
  try {
    resp = await doHttpGet(targetUrl, { fetchImpl, manageCookies, timeoutMs });
  } catch (err) {
    const msg = err.name === 'AbortError' ? `请求超时（${Math.round(timeoutMs / 1000)}秒）` : err.message;
    throw new Error(`HTTP 抓取亚马逊失败：${msg}（请检查网络/代理连接）`);
  }

  let parsed = parseAmazonHtml(resp.html, resp.finalUrl);

  // If first attempt hit soft bot-check / 503 / missing product markers, warm up anonymous visitor session once and retry
  if (resp.status === 503 || parsed.blocked || (!parsed.title && !parsed.imageUrl)) {
    try {
      await doHttpGet(`${urlObj.origin}/`, { fetchImpl, manageCookies, timeoutMs: 12000 });
      await new Promise((r) => setTimeout(r, 1200));
      resp = await doHttpGet(targetUrl, { fetchImpl, manageCookies, timeoutMs });
      parsed = parseAmazonHtml(resp.html, resp.finalUrl);
    } catch {
      // Keep original result error handling below
    }
  }

  if (resp.status === 404) {
    throw new Error('亚马逊返回 404，商品链接不存在或已下架');
  }

  if (parsed.blocked) {
    throw new Error(
      '亚马逊触发了临时反爬验证（未弹窗拦截），建议稍等几秒重试、降低频率，或切换网络/代理节点后再试'
    );
  }

  if (resp.status >= 400) {
    throw new Error(`亚马逊返回状态码 HTTP ${resp.status}，暂时无法读取该页面`);
  }

  if (!parsed.title && !parsed.imageUrl) {
    throw new Error('未提取到商品标题和主图，请确认链接有效、未下架，或改用「本地产品图」模式上传');
  }

  return {
    title: parsed.title,
    brand: parsed.brand,
    imageUrl: parsed.imageUrl,
    asin: parsed.asin,
  };
}

module.exports = {
  fetchAmazonProductHttp,
  parseAmazonHtml,
};
