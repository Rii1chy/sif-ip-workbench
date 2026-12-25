const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const sifClient = require('./sifClient');
const { fetchAmazonProductHttp } = require('./amazonFetcher');

const DEFAULT_SETTINGS = {
  apiKey: '',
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
};

const CAPABILITY_CACHE_TTL_MS = 30 * 60 * 1000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 28 * 1024 * 1024) {
        reject(new Error('Payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function csvEscape(val) {
  const str = String(val ?? '');
  if (/[",\r\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

function maskApiKey(key) {
  if (!key) return '';
  const k = String(key).trim();
  if (k.length <= 8) return '****';
  return `${k.slice(0, 4)}****${k.slice(-4)}`;
}

function normalizeRegionCode(code) {
  const s = String(code || '').trim().toUpperCase();
  if (s === 'EU') return 'EM';
  if (/^[A-Z]{2}$/.test(s)) return s;
  return '';
}

function normalizeRegionsList(input, fallback = ['DE', 'WO', 'EM', 'FR']) {
  let arr = [];
  if (Array.isArray(input)) arr = input;
  else if (typeof input === 'string' && input.trim()) arr = input.split(/[,，\s/|]+/);
  const normalized = [...new Set(arr.map(normalizeRegionCode).filter(Boolean))];
  return normalized.length > 0 ? normalized : fallback;
}

function computeCombinedSuggestion(designResult, textTmResult, graphicTmResult) {
  const alerts = [];
  let level = 'safe';

  if (designResult) {
    if ((designResult.troCount || 0) > 0) {
      alerts.push(`🚨 外观命中 ${designResult.troCount} 条 TRO 维权记录`);
      level = 'danger';
    } else if ((designResult.maxSimilarity || 0) >= 85) {
      alerts.push(`🚨 外观最高相似 ${designResult.maxSimilarity}%`);
      level = 'danger';
    } else if ((designResult.maxSimilarity || 0) >= 72) {
      alerts.push(`⚠️ 外观相似 ${designResult.maxSimilarity}% 建议比对`);
      if (level !== 'danger') level = 'warning';
    }
  }

  if (textTmResult) {
    if (textTmResult.radar === 2 || textTmResult.highCount > 0) {
      alerts.push(`🚨 文本商标高风险 (${textTmResult.highCount}个)`);
      level = 'danger';
    } else if (textTmResult.radar === 1 || textTmResult.mediumCount > 0) {
      alerts.push(`⚠️ 文本商标待核查 (${textTmResult.mediumCount}个)`);
      if (level !== 'danger') level = 'warning';
    }
  }

  if (graphicTmResult) {
    if (graphicTmResult.radarResult === 'high_risk') {
      alerts.push('🚨 图形商标高风险');
      level = 'danger';
    } else if (graphicTmResult.radarResult === 'medium_risk') {
      alerts.push('⚠️ 图形商标中风险');
      if (level !== 'danger') level = 'warning';
    }
  }

  if (alerts.length === 0) {
    return { level: 'safe', suggestion: '✅ 综合初判偏安全（未发现高危项）' };
  }
  return { level, suggestion: alerts.join(' · ') };
}

function createWorkbenchServer(options = {}) {
  const PUBLIC_DIR = options.publicDir || path.join(__dirname, 'public');
  const DATA_DIR = options.dataDir || path.join(__dirname, '..', 'data');
  const amazonFetcher = options.amazonFetcher || ((url) => fetchAmazonProductHttp(url));
  const RECORDS_FILE = path.join(DATA_DIR, 'records.json');
  const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
  const capabilityRegionsCache = new Map();

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(RECORDS_FILE)) fs.writeFileSync(RECORDS_FILE, '[]', 'utf8');
  if (!fs.existsSync(SETTINGS_FILE)) {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(DEFAULT_SETTINGS, null, 2), 'utf8');
  }

  async function getSupportedRegionSet(apiKey, capabilityCode) {
    const cacheKey = `${maskApiKey(apiKey)}:${capabilityCode}`;
    const cached = capabilityRegionsCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < CAPABILITY_CACHE_TTL_MS) {
      return cached.set;
    }
    try {
      const meta = await sifClient.getCapabilityMetadata(apiKey, capabilityCode);
      const set = new Set(
        (meta.regions || [])
          .map((r) => normalizeRegionCode(r.value || r.code || r))
          .filter(Boolean)
      );
      if (set.size > 0) {
        capabilityRegionsCache.set(cacheKey, { ts: Date.now(), set });
        return set;
      }
    } catch (err) {
      if (err.code === 'AUTH_INVALID' || err.code === 'AUTH_MISSING' || err.code === 'RATE_LIMIT') {
        throw err;
      }
    }
    return null;
  }

  async function filterRegionsForCapability(apiKey, requestedRegions, capabilityCode) {
    const supported = await getSupportedRegionSet(apiKey, capabilityCode);
    if (!supported || supported.size === 0) {
      return { validRegions: requestedRegions, skippedRegions: [] };
    }
    const validRegions = requestedRegions.filter((r) => supported.has(r));
    const skippedRegions = requestedRegions.filter((r) => !supported.has(r));
    return { validRegions, skippedRegions };
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      return res.end();
    }

    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    try {
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, version: '3.3.0', dataDir: DATA_DIR });
      }

      if (pathname === '/api/amazon/parse' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body.url) return sendJson(res, 400, { error: '请提供亚马逊商品链接' });
        const data = await amazonFetcher(body.url);
        return sendJson(res, 200, { ok: true, ...data });
      }

      if (pathname === '/api/settings' && req.method === 'GET') {
        const raw = readJson(SETTINGS_FILE, DEFAULT_SETTINGS);
        const s = { ...DEFAULT_SETTINGS, ...raw };
        s.defaultRegions = normalizeRegionsList(s.defaultRegions || s.defaultRegion, DEFAULT_SETTINGS.defaultRegions);
        return sendJson(res, 200, {
          ...s,
          hasApiKey: Boolean(s.apiKey && s.apiKey.trim()),
          apiKeyMasked: maskApiKey(s.apiKey),
          apiKey: '',
        });
      }

      if (pathname === '/api/settings' && req.method === 'PUT') {
        const body = await readBody(req);
        const current = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, DEFAULT_SETTINGS) };
        const updated = { ...current, ...body };
        if (body.defaultRegions !== undefined) {
          updated.defaultRegions = normalizeRegionsList(body.defaultRegions, DEFAULT_SETTINGS.defaultRegions);
        } else {
          updated.defaultRegions = normalizeRegionsList(
            updated.defaultRegions || updated.defaultRegion,
            DEFAULT_SETTINGS.defaultRegions
          );
        }
        delete updated.defaultRegion;

        if (body.apiKey === undefined || body.apiKey === '') {
          updated.apiKey = current.apiKey;
        }
        if (body.clearApiKey === true) {
          updated.apiKey = '';
        }
        delete updated.clearApiKey;
        delete updated.hasApiKey;
        delete updated.apiKeyMasked;
        writeJson(SETTINGS_FILE, updated);
        capabilityRegionsCache.clear();

        return sendJson(res, 200, {
          ...updated,
          hasApiKey: Boolean(updated.apiKey && updated.apiKey.trim()),
          apiKeyMasked: maskApiKey(updated.apiKey),
          apiKey: '',
        });
      }

      if (pathname === '/api/sif/test-key' && req.method === 'POST') {
        const body = await readBody(req);
        const current = readJson(SETTINGS_FILE, DEFAULT_SETTINGS);
        const keyToTest = (body.apiKey && body.apiKey.trim()) || current.apiKey;
        const meta = await sifClient.getCapabilityMetadata(keyToTest, 'search_similar_design');
        return sendJson(res, 200, {
          ok: true,
          regionsCount: meta.regions.length,
          regions: meta.regions,
        });
      }

      if (pathname === '/api/upload-image' && req.method === 'POST') {
        const body = await readBody(req);
        const settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, DEFAULT_SETTINGS) };
        const imageUrl = await sifClient.uploadLocalImageToOss(settings.apiKey, {
          base64Data: body.base64Data,
          contentType: body.contentType,
          fileExtension: body.fileExtension,
        });
        return sendJson(res, 200, { ok: true, imageUrl });
      }

      if (pathname === '/api/sif/design-profile' && req.method === 'POST') {
        const body = await readBody(req);
        const settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, DEFAULT_SETTINGS) };
        const items = await sifClient.getDesignProfile(settings.apiKey, body);
        return sendJson(res, 200, { ok: true, items });
      }

      if (pathname === '/api/records' && req.method === 'GET') {
        return sendJson(res, 200, readJson(RECORDS_FILE, []));
      }

      if (pathname === '/api/records' && req.method === 'POST') {
        const body = await readBody(req);
        const settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, DEFAULT_SETTINGS) };
        const defaultRegs = normalizeRegionsList(
          settings.defaultRegions || settings.defaultRegion,
          DEFAULT_SETTINGS.defaultRegions
        );
        const records = readJson(RECORDS_FILE, []);
        const items = Array.isArray(body) ? body : [body];
        const now = new Date().toISOString();
        const created = [];

        for (const item of items) {
          const regions = normalizeRegionsList(item.regions || item.site, defaultRegs);
          const record = {
            id: item.id || `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            sourceType: item.sourceType || (item.url ? 'amazon' : 'local'),
            url: item.url || '',
            asin: item.asin || '',
            site: regions[0] || 'DE',
            regions,
            title: item.title || '',
            keyword: item.keyword || '',
            brand: item.brand || '',
            imageUrl: item.imageUrl || '',
            parseStatus: item.parseStatus || 'pending',
            parseError: item.parseError || '',
            detectStatus: item.detectStatus || 'idle',
            detectError: item.detectError || '',
            designResult: item.designResult || null,
            textTmResult: item.textTmResult || null,
            graphicTmResult: item.graphicTmResult || null,
            autoRiskLevel: item.autoRiskLevel || '',
            autoRiskSuggestion: item.autoRiskSuggestion || '',
            riskStatus: item.riskStatus || 'unchecked',
            checkedCount: item.checkedCount || 0,
            lastCheckedAt: item.lastCheckedAt || '',
            note: item.note || '',
            createdAt: item.createdAt || now,
            updatedAt: now,
          };
          records.unshift(record);
          created.push(record);
        }

        writeJson(RECORDS_FILE, records);
        return sendJson(res, 201, Array.isArray(body) ? created : created[0]);
      }

      const detectMatch = pathname.match(/^\/api\/records\/([^/]+)\/detect$/);
      if (detectMatch && req.method === 'POST') {
        const id = decodeURIComponent(detectMatch[1]);
        const body = await readBody(req);
        const settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, DEFAULT_SETTINGS) };
        const defaultRegs = normalizeRegionsList(
          settings.defaultRegions || settings.defaultRegion,
          DEFAULT_SETTINGS.defaultRegions
        );

        const records = readJson(RECORDS_FILE, []);
        const idx = records.findIndex((r) => r.id === id);
        if (idx === -1) return sendJson(res, 404, { error: 'Record not found' });

        const rec = records[idx];
        const enableDesign = body.enableDesign ?? settings.enableDesign ?? true;
        const enableTextTm = body.enableTextTm ?? settings.enableTextTm ?? true;
        const enableGraphicTm = body.enableGraphicTm ?? settings.enableGraphicTm ?? true;
        const requestedRegions = normalizeRegionsList(
          body.regions || body.region || rec.regions || rec.site,
          defaultRegs
        );

        if (!enableDesign && !enableTextTm && !enableGraphicTm) {
          return sendJson(res, 400, { error: '请至少勾选一项检测类型（外观专利 / 文本商标 / 图形商标）' });
        }

        records[idx] = {
          ...rec,
          regions: requestedRegions,
          site: requestedRegions[0] || rec.site,
          detectStatus: 'running',
          detectError: '',
          updatedAt: new Date().toISOString(),
        };
        writeJson(RECORDS_FILE, records);

        let designResult = rec.designResult || null;
        let textTmResult = rec.textTmResult || null;
        let graphicTmResult = rec.graphicTmResult || null;
        const notes = [];

        try {
          if (enableDesign) {
            if (!rec.imageUrl) throw new sifClient.SifApiError('缺少商品主图，无法做外观专利检测', { status: 400 });
            const { validRegions, skippedRegions } = await filterRegionsForCapability(
              settings.apiKey,
              requestedRegions,
              'search_similar_design'
            );
            if (validRegions.length === 0) {
              notes.push(`外观专利不支持所选法域 (${requestedRegions.join('/')})`);
            } else {
              designResult = await sifClient.searchSimilarDesign(settings.apiKey, {
                imageUrl: rec.imageUrl,
                title: rec.keyword || rec.title,
                regions: validRegions,
                topK: settings.designTopK || 20,
                onlyValid: settings.onlyValidPatent !== false,
              });
              designResult.queriedRegions = validRegions;
              if (skippedRegions.length > 0) designResult.skippedRegions = skippedRegions;
            }
          }

          if (enableTextTm && (rec.title || rec.keyword)) {
            if (enableDesign) await sleep(450);
            try {
              const { validRegions, skippedRegions } = await filterRegionsForCapability(
                settings.apiKey,
                requestedRegions,
                'detect_trademark_text'
              );
              if (validRegions.length === 0) {
                notes.push(`文本商标不支持所选法域 (${requestedRegions.join('/')})`);
              } else {
                textTmResult = await sifClient.detectTextTrademark(settings.apiKey, {
                  productTitle: rec.title || rec.keyword,
                  regions: validRegions,
                  mode: 'smart',
                  includeDead: false,
                });
                textTmResult.queriedRegions = validRegions;
                if (skippedRegions.length > 0) textTmResult.skippedRegions = skippedRegions;
              }
            } catch (err) {
              if (err.code === 'RATE_LIMIT' || err.code === 'AUTH_INVALID' || err.code === 'AUTH_MISSING') throw err;
              notes.push(`文本商标: ${err.message}`);
            }
          }

          if (enableGraphicTm && rec.imageUrl) {
            if (enableDesign || enableTextTm) await sleep(450);
            try {
              const { validRegions, skippedRegions } = await filterRegionsForCapability(
                settings.apiKey,
                requestedRegions,
                'detect_trademark_graphic'
              );
              if (validRegions.length === 0) {
                notes.push(`图形商标不支持所选法域 (${requestedRegions.join('/')})`);
              } else {
                graphicTmResult = await sifClient.detectGraphicTrademark(settings.apiKey, {
                  imageUrl: rec.imageUrl,
                  productTitle: rec.title || rec.keyword,
                  regions: validRegions,
                  topNumber: 10,
                });
                graphicTmResult.queriedRegions = validRegions;
                if (skippedRegions.length > 0) graphicTmResult.skippedRegions = skippedRegions;
              }
            } catch (err) {
              if (err.code === 'RATE_LIMIT' || err.code === 'AUTH_INVALID' || err.code === 'AUTH_MISSING') throw err;
              notes.push(`图形商标: ${err.message}`);
            }
          }

          const combined = computeCombinedSuggestion(designResult, textTmResult, graphicTmResult);
          const latestRecords = readJson(RECORDS_FILE, []);
          const latestIdx = latestRecords.findIndex((r) => r.id === id);
          if (latestIdx !== -1) {
            latestRecords[latestIdx] = {
              ...latestRecords[latestIdx],
              regions: requestedRegions,
              site: requestedRegions[0] || latestRecords[latestIdx].site,
              detectStatus: 'done',
              detectError: notes.join('；'),
              designResult,
              textTmResult,
              graphicTmResult,
              autoRiskLevel: combined.level,
              autoRiskSuggestion: combined.suggestion,
              checkedCount: (latestRecords[latestIdx].checkedCount || 0) + 1,
              lastCheckedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            writeJson(RECORDS_FILE, latestRecords);
            return sendJson(res, 200, latestRecords[latestIdx]);
          }
          return sendJson(res, 200, records[idx]);
        } catch (err) {
          const latestRecords = readJson(RECORDS_FILE, []);
          const latestIdx = latestRecords.findIndex((r) => r.id === id);
          if (latestIdx !== -1) {
            latestRecords[latestIdx] = {
              ...latestRecords[latestIdx],
              detectStatus: 'error',
              detectError: err.message,
              updatedAt: new Date().toISOString(),
            };
            writeJson(RECORDS_FILE, latestRecords);
          }
          return sendJson(res, err.status || 500, {
            error: err.message,
            code: err.code || 'SIF_ERROR',
          });
        }
      }

      if (pathname.startsWith('/api/records/') && (req.method === 'PATCH' || req.method === 'PUT')) {
        const id = decodeURIComponent(pathname.replace('/api/records/', ''));
        const body = await readBody(req);
        const records = readJson(RECORDS_FILE, []);
        const idx = records.findIndex((r) => r.id === id);
        if (idx === -1) return sendJson(res, 404, { error: 'Record not found' });

        const next = { ...records[idx], ...body, id: records[idx].id, updatedAt: new Date().toISOString() };
        if (body.regions !== undefined) {
          next.regions = normalizeRegionsList(body.regions, records[idx].regions || ['DE', 'WO', 'EM', 'FR']);
          next.site = next.regions[0];
        }
        records[idx] = next;
        writeJson(RECORDS_FILE, records);
        return sendJson(res, 200, records[idx]);
      }

      if (pathname.startsWith('/api/records/') && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.replace('/api/records/', ''));
        const records = readJson(RECORDS_FILE, []);
        writeJson(RECORDS_FILE, records.filter((r) => r.id !== id));
        return sendJson(res, 200, { ok: true, deleted: id });
      }

      if (pathname === '/api/export/csv' && req.method === 'GET') {
        const records = readJson(RECORDS_FILE, []);
        const statusMap = { unchecked: '待排查', safe: '安全', warning: '疑似风险', danger: '高危侵权' };
        const textRadarMap = { 0: '低风险', 1: '待核查', 2: '高风险' };
        const graphicRadarMap = {
          low_risk: '低风险',
          medium_risk: '中风险',
          high_risk: '高风险',
          unknown: '未知',
        };

        const headers = [
          'ASIN/来源',
          '检测法域',
          '人工结论',
          '综合初判',
          '外观最高相似度',
          'TRO案件数',
          'Top1专利号',
          'Top1专利权利人',
          '文本商标雷达',
          '高危文本商标词',
          '图形商标雷达',
          '商品标题',
          '检索关键词',
          '商品链接',
          '最后检测时间',
          '备注',
        ];

        const rows = records.map((r) => {
          const top1 = r.designResult?.candidates?.[0] || {};
          const highTextTerms = (r.textTmResult?.riskCandidates || [])
            .filter((c) => c.riskLevel === 'high')
            .map((c) => c.trademarkName)
            .slice(0, 5)
            .join(' / ');
          const regionsStr = Array.isArray(r.regions) && r.regions.length > 0 ? r.regions.join('/') : r.site || '';

          return [
            r.asin || (r.sourceType === 'local' ? '本地图片' : ''),
            regionsStr,
            statusMap[r.riskStatus] || r.riskStatus,
            r.autoRiskSuggestion || '',
            r.designResult ? `${r.designResult.maxSimilarity ?? 0}%` : '',
            r.designResult?.troCount ?? '',
            top1.primaryIdentifier || '',
            (top1.holderNames || []).join(' / '),
            r.textTmResult ? textRadarMap[r.textTmResult.radar] ?? '' : '',
            highTextTerms,
            r.graphicTmResult ? graphicRadarMap[r.graphicTmResult.radarResult] ?? '' : '',
            r.title,
            r.keyword,
            r.url,
            r.lastCheckedAt || '',
            r.note || '',
          ];
        });

        const csv = '\uFEFF' + [headers, ...rows].map((row) => row.map(csvEscape).join(',')).join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="sif-ip-report-${new Date().toISOString().slice(0, 10)}.csv"`,
        });
        return res.end(csv);
      }

      let filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
      if (!filePath.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        return res.end('Forbidden');
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(PUBLIC_DIR, 'index.html');
      }

      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(fs.readFileSync(filePath));
    } catch (err) {
      console.error('[Server Error]', err);
      sendJson(res, err.status || 500, {
        error: err.message || 'Internal Server Error',
        code: err.code || 'INTERNAL_ERROR',
      });
    }
  });

  return server;
}

function startServer(options = {}) {
  const port = options.port ?? (process.env.PORT ? Number(process.env.PORT) : 3456);
  const server = createWorkbenchServer(options);
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

if (require.main === module) {
  startServer().then(({ port }) => {
    console.log(`\n================================================`);
    console.log(`  跨境侵权批量排查工作台已启动: http://127.0.0.1:${port}`);
    console.log(`================================================\n`);
  });
}

module.exports = { createWorkbenchServer, startServer };
