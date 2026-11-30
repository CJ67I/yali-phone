#!/usr/bin/env node
/**
 * 轻量搜图代理：供浏览器扩展调用小红书 / Instagram / Pinterest 等平台搜图。
 * 需要自行配置可抓取结果的数据源（例如 SERPAPI_KEY）。
 *
 * 启动: node workers/web-image-search-relay.cjs
 * 查询: GET /search?q=关键词&platforms=xiaohongshu,instagram&limit=12
 */

const http = require('http');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8788);
const SERPAPI_KEY = String(process.env.SERPAPI_KEY || '').trim();

const PLATFORM_ENGINE = {
    xiaohongshu: 'google',
    instagram: 'google',
    pinterest: 'google',
    web: 'google'
};

function sendJson(res, status, payload) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end(JSON.stringify(payload));
}

async function searchWithSerpApi(query, platform, limit) {
    if (!SERPAPI_KEY) {
        return [];
    }
    const engine = PLATFORM_ENGINE[platform] || 'google';
    const siteHint = platform === 'xiaohongshu'
        ? 'site:xiaohongshu.com'
        : (platform === 'instagram' ? 'site:instagram.com' : (platform === 'pinterest' ? 'site:pinterest.com' : ''));
    const q = siteHint ? `${query} ${siteHint}` : query;
    const url = new URL('https://serpapi.com/search.json');
    url.searchParams.set('engine', engine);
    url.searchParams.set('q', q);
    url.searchParams.set('ijn', '0');
    url.searchParams.set('api_key', SERPAPI_KEY);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`SerpAPI ${response.status}`);
    const payload = await response.json();
    const images = Array.isArray(payload?.images_results) ? payload.images_results : [];
    return images.slice(0, limit).map(item => ({
        url: item.original || item.thumbnail,
        thumbnail: item.thumbnail || item.original,
        title: item.title || query,
        platform
    })).filter(row => row.url);
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'OPTIONS') {
        return sendJson(res, 204, {});
    }
    if (url.pathname !== '/search') {
        return sendJson(res, 404, { error: 'Not Found' });
    }
    const query = String(url.searchParams.get('q') || '').trim();
    const limit = Math.max(1, Math.min(24, Number(url.searchParams.get('limit') || 12)));
    const platforms = String(url.searchParams.get('platforms') || 'web')
        .split(',')
        .map(item => item.trim().toLowerCase())
        .filter(Boolean);
    if (!query) {
        return sendJson(res, 400, { error: 'missing q' });
    }
    try {
        if (!SERPAPI_KEY) {
            return sendJson(res, 200, {
                results: [],
                notice: '请设置 SERPAPI_KEY 环境变量后重启代理'
            });
        }
        const buckets = await Promise.all(platforms.map(platform => searchWithSerpApi(query, platform, limit)));
        const results = buckets.flat().slice(0, limit);
        return sendJson(res, 200, { results });
    } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) });
    }
});

server.listen(PORT, () => {
    console.log(`[web-image-search-relay] listening on http://127.0.0.1:${PORT}`);
});