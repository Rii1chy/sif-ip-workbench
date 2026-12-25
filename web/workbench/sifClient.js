// Official LinkFox SIF Compliance Detection API Client
// Docs: https://skill.linkfox.com/api-docs/sif_compliance_detection

const GATEWAY_BASE = 'https://tool-gateway.linkfox.com';

class SifApiError extends Error {
  constructor(message, { status = 500, code = 'SIF_ERROR', details = null } = {}) {
    super(message);
    this.name = 'SifApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function isGatewayErrcodeOk(errcode) {
  if (errcode === undefined || errcode === null || errcode === '') return true;
  if (errcode === 0 || errcode === false) return false;
  const n = Number(errcode);
  return !Number.isNaN(n) && n >= 200 && n < 300;
}

async function callGateway(path, apiKey, body = {}, timeoutMs = 150000) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new SifApiError('尚未配置 LinkFox Agent API Key，请先在右上角「设置」中填写', {
      status: 401,
      code: 'AUTH_MISSING',
    });
  }

  let res;
  try {
    res = await fetch(`${GATEWAY_BASE}${path}`, {
      method: 'POST',
      headers: {
        Authorization: String(apiKey).trim(),
        REQUEST_MODE: 'skill',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new SifApiError(`请求 LinkFox 网关失败：${err.message}`, {
      status: 502,
      code: 'NETWORK_ERROR',
    });
  }

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }

  if (res.status === 429) {
    throw new SifApiError('触发 LinkFox 平台限流 (429)，队列已自动暂停，请稍候降低频率再继续', {
      status: 429,
      code: 'RATE_LIMIT',
      details: json,
    });
  }
  if (res.status === 401 || res.status === 403) {
    throw new SifApiError('LinkFox API Key 无效或无权限 (401/403)，请检查设置中的 API Key', {
      status: res.status,
      code: 'AUTH_INVALID',
      details: json,
    });
  }
  if (res.status === 402) {
    throw new SifApiError('LinkFox 账号算力不足 (402)', {
      status: 402,
      code: 'INSUFFICIENT_CREDIT',
      details: json,
    });
  }
  if (!res.ok) {
    const msg = json?.errmsg || json?.message || json?.error || `HTTP ${res.status}`;
    throw new SifApiError(`接口请求失败 (${res.status})：${msg}`, {
      status: res.status,
      code: 'HTTP_ERROR',
      details: json,
    });
  }

  if (!isGatewayErrcodeOk(json.errcode)) {
    const msg = json?.errmsg || json?.message || `errcode=${json.errcode}`;
    throw new SifApiError(`网关返回业务错误：${msg}`, {
      status: 400,
      code: String(json.errcode),
      details: json,
    });
  }

  return { json, headers: res.headers };
}

// 1. Supported regions metadata (0 credits)
async function getCapabilityMetadata(apiKey, capabilityCode = 'search_similar_design') {
  const { json } = await callGateway('/ecDw/capabilityMetadata', apiKey, { capabilityCode });
  return {
    capabilityCode: json?.data?.capabilityCode || capabilityCode,
    regions: Array.isArray(json?.data?.regions) ? json.data.regions : [],
  };
}

// 2. Design Patent Similar Search (0 credits)
async function searchSimilarDesign(apiKey, { imageUrl, imageBase64, title, regions, topK = 20, onlyValid = true }) {
  const body = {
    topK: Math.min(Math.max(Number(topK) || 20, 1), 100),
    patentStatus: onlyValid ? [1] : [0, 1],
  };
  if (imageUrl) body.imageUrl = imageUrl;
  else if (imageBase64) body.imageBase64 = imageBase64;
  else throw new SifApiError('缺少商品图片（imageUrl 或 imageBase64）', { status: 400, code: 'BAD_INPUT' });

  if (title && title.trim()) body.title = title.trim().slice(0, 4096);
  if (Array.isArray(regions) && regions.length > 0) {
    body.regions = [...new Set(regions.map((r) => String(r).trim().toUpperCase()).filter((r) => /^[A-Z]{2}$/.test(r)))];
  }

  const { json } = await callGateway('/ecDw/designSimilarSearch', apiKey, body);
  if (json?.data?.code && json.data.code !== 'OK') {
    throw new SifApiError(`外观专利检测失败：${json.data.message || json.data.code}`, {
      status: 400,
      code: json.data.code,
      details: json,
    });
  }

  const payload = json?.data?.data || {};
  const rawCandidates = Array.isArray(payload.candidates) ? payload.candidates : [];

  const candidates = rawCandidates.map((c) => {
    const images = Array.isArray(c.images) && c.images.length > 0 ? c.images : c.image_url ? [c.image_url] : [];
    const sim = typeof c.similarity === 'number' ? Number(c.similarity.toFixed(2)) : null;
    return {
      designRegistrationId: c.design_registration_id || '',
      primaryIdentifier: c.primary_identifier || c.registration_number || c.application_number || '',
      registrationNumber: c.registration_number || '',
      applicationNumber: c.application_number || '',
      jurisdictionIso2: c.jurisdiction_iso2 || '',
      jurisdictionCode: c.registration_jurisdiction_code || '',
      title: c.title_en || c.title || '',
      titleOriginal: c.title || '',
      holderNames: Array.isArray(c.holder_names) ? c.holder_names : [],
      designerNames: Array.isArray(c.designer_names) ? c.designer_names : [],
      locarnoClasses: Array.isArray(c.locarno_classes) ? c.locarno_classes : [],
      legalStatus: c.simple_legal_status || '',
      applicationDate: c.application_date || '',
      registrationDate: c.registration_date || '',
      publicationDate: c.publication_date || '',
      estimatedExpirationDate: c.estimated_expiration_date || '',
      similarity: sim,
      riskLevel: c.risk_level || '',
      imageUrl: c.image_url || images[0] || '',
      images: images.slice(0, 6),
      troCases: Array.isArray(c.tro_cases) ? c.tro_cases : [],
      protectedJurisdictions: Array.isArray(c.protected_jurisdictions) ? c.protected_jurisdictions : [],
    };
  });

  const sims = candidates.map((c) => c.similarity).filter((n) => typeof n === 'number');
  const troCount = candidates.reduce((acc, c) => acc + (c.troCases?.length || 0), 0);

  return {
    total: typeof payload.total === 'number' ? payload.total : candidates.length,
    maxSimilarity: sims.length > 0 ? Math.max(...sims) : 0,
    troCount,
    costCredit: json.costCredit ?? 0,
    fetchedAt: new Date().toISOString(),
    candidates,
  };
}

// 3. Design Patent Profile Detail (0 credits)
async function getDesignProfile(apiKey, { designRegistrationIds, primaryIdentifier, jurisdictionIso2 }) {
  const body = {};
  if (Array.isArray(designRegistrationIds) && designRegistrationIds.length > 0) {
    body.designRegistrationIds = designRegistrationIds;
  } else if (primaryIdentifier) {
    body.primaryIdentifier = String(primaryIdentifier).trim();
    if (jurisdictionIso2) body.jurisdictionIso2 = String(jurisdictionIso2).trim().toUpperCase();
  } else {
    throw new SifApiError('需要提供 designRegistrationIds 或 primaryIdentifier', { status: 400 });
  }

  const { json } = await callGateway('/ecDw/designProfile', apiKey, body);
  if (json?.data?.code && json.data.code !== 'OK') {
    throw new SifApiError(`获取专利详情失败：${json.data.message || json.data.code}`, { status: 400 });
  }
  return Array.isArray(json?.data?.data?.items) ? json.data.data.items : [];
}

// 4. Text Trademark Detection (currently 0 credits)
async function detectTextTrademark(apiKey, { productTitle, productText, regions, mode = 'smart', includeDead = false }) {
  const body = {
    mode,
    riskMode: 'balanced',
    limit: 50,
    nameLimit: 50,
    evidenceLimit: 50,
    includeDead: Boolean(includeDead),
    includeNumberDetails: false,
  };
  if (productTitle && productTitle.trim()) body.productTitle = productTitle.trim().slice(0, 5000);
  if (productText && productText.trim()) body.productText = productText.trim().slice(0, 50000);
  if (!body.productTitle && !body.productText) {
    throw new SifApiError('缺少商品标题或描述，无法检测文本商标', { status: 400, code: 'BAD_INPUT' });
  }
  if (Array.isArray(regions) && regions.length > 0) {
    body.regions = [...new Set(regions.map((r) => String(r).trim().toUpperCase()).filter((r) => /^[A-Z]{2}$/.test(r)))];
  }

  const { json } = await callGateway('/ecDw/trademarkTextDetect', apiKey, body);
  if (json?.data?.code && json.data.code !== 'OK') {
    throw new SifApiError(`文本商标检测失败：${json.data.message || json.data.code}`, {
      status: 400,
      code: json.data.code,
      details: json,
    });
  }

  const d = json?.data?.data || {};
  const riskCandidates = (Array.isArray(d.riskCandidates) ? d.riskCandidates : []).map((item) => ({
    trademarkName: item.trademarkName || '',
    holder: item.holder || '',
    riskLevel: item.riskLevel || 'low', // high | medium | low
    score: item.score ?? 0,
    matchTier: item.matchTier || '',
    matchedText: item.matchedText || '',
    region: item.region || '',
    statusSummary: item.statusSummary || item.trademarksStatus || '',
    niceClass: Array.isArray(item.niceClass) ? item.niceClass.join(', ') : item.niceClass || '',
    isFamous: Boolean(item.isFamous),
    isAmazonBrand: Boolean(item.isAmazonBrand),
    registrationNumber: item.registrationNumber || '',
  }));

  return {
    detectId: d.detectId || '',
    radar: typeof d.textTrademarkRadar === 'number' ? d.textTrademarkRadar : 0, // 0 low, 1 warn, 2 high
    total: d.total ?? riskCandidates.length,
    highCount: riskCandidates.filter((c) => c.riskLevel === 'high').length,
    mediumCount: riskCandidates.filter((c) => c.riskLevel === 'medium').length,
    fetchedAt: new Date().toISOString(),
    riskCandidates,
  };
}

// 5. Graphic Trademark Detection (currently 0 credits)
async function detectGraphicTrademark(apiKey, { imageUrl, imageBase64, productTitle, regions, topNumber = 10 }) {
  const body = {
    topNumber: Math.min(Math.max(Number(topNumber) || 10, 1), 50),
    enableLocalizing: false,
    enableRadar: true,
  };
  if (imageUrl) body.imageUrl = imageUrl;
  else if (imageBase64) body.imageBase64 = imageBase64;
  else throw new SifApiError('缺少商品图片，无法检测图形商标', { status: 400, code: 'BAD_INPUT' });

  if (productTitle && productTitle.trim()) body.productTitle = productTitle.trim().slice(0, 4096);
  if (Array.isArray(regions) && regions.length > 0) {
    body.regions = regions
      .map((r) => String(r).trim().toUpperCase())
      .filter((r) => /^[A-Z]{2}$/.test(r))
      .join(',');
  } else if (typeof regions === 'string' && regions.trim()) {
    body.regions = regions.trim().toUpperCase();
  } else {
    body.regions = 'US';
  }

  const { json } = await callGateway('/ecDw/trademarkGraphicDetect', apiKey, body);
  const rawList = Array.isArray(json.data) ? json.data : [];
  const items = rawList.map((g) => ({
    bid: g.bid || '',
    image: g.image || '',
    similarity: typeof g.similarity === 'number' ? Number(g.similarity.toFixed(2)) : null,
    subRadarResult: g.subRadarResult || 'unknown',
    trademarkName: g.trademarkName || '',
    applicantName: g.applicantName || '',
    officeCode: g.registrationOfficeCode || '',
    registrationNumber: g.registrationNumber || g.applicationNumber || '',
    status: g.tradeMarkStatus || '',
    niceClassName: g.niceClassName || '',
    applicationDate: g.applicationDate || '',
    registrationDate: g.registrationDate || '',
  }));

  return {
    detectId: json.detectId || '',
    radarResult: json.radarResult || 'unknown', // high_risk | medium_risk | low_risk | unknown
    total: json.total ?? items.length,
    fetchedAt: new Date().toISOString(),
    items,
  };
}

// 6. Local Image Upload via OSS Presigned PUT (0 credits)
async function uploadLocalImageToOss(apiKey, { base64Data, contentType, fileExtension }) {
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  const allowedExts = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
  const ct = String(contentType || 'image/jpeg').toLowerCase();
  const ext = String(fileExtension || 'jpg').toLowerCase().replace(/^\./, '');

  if (!allowedTypes.includes(ct) || !allowedExts.includes(ext)) {
    throw new SifApiError('仅支持 JPG / PNG / WebP / GIF 格式图片', { status: 400, code: 'BAD_IMAGE_TYPE' });
  }

  const rawBase64 = String(base64Data || '').replace(/^data:[^;]+;base64,/, '');
  const buffer = Buffer.from(rawBase64, 'base64');
  if (buffer.length === 0 || buffer.length > 20 * 1024 * 1024) {
    throw new SifApiError('图片大小必须大于 0 且不超过 20MB', { status: 413, code: 'BAD_IMAGE_SIZE' });
  }

  // Step 1: get presigned URL
  const { json } = await callGateway('/oss/file/presignedPut', apiKey, {
    contentType: ct,
    fileExtension: ext,
  });

  const presignedUrl = json?.url || json?.data?.url;
  if (!presignedUrl) {
    throw new SifApiError('未获取到 OSS 预签名上传地址', { status: 502, details: json });
  }

  // Step 2: PUT binary to OSS (must NOT include REQUEST_MODE header!)
  const putRes = await fetch(presignedUrl, {
    method: 'PUT',
    headers: { 'Content-Type': ct },
    body: buffer,
    signal: AbortSignal.timeout(120000),
  });
  if (!putRes.ok) {
    throw new SifApiError(`图片上传至 OSS 失败 (HTTP ${putRes.status})`, { status: 502 });
  }

  // Strip query string and fragment to get public URL valid for 24h
  const parsed = new URL(presignedUrl);
  return `${parsed.origin}${parsed.pathname}`;
}

module.exports = {
  SifApiError,
  getCapabilityMetadata,
  searchSimilarDesign,
  getDesignProfile,
  detectTextTrademark,
  detectGraphicTrademark,
  uploadLocalImageToOss,
};
