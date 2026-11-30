/* ========================================================
 *  个人形象参考图库：按联系人稳定匹配 + 网络搜图入库
 * ======================================================== */

const LIBRARY_STORAGE_KEY = 'phone_personal_image_library';
const LIBRARY_SETTINGS_KEY = 'phone_personal_image_library_settings';

const PLATFORM_LABELS = Object.freeze({
    pexels: 'Pexels',
    unsplash: 'Unsplash',
    xiaohongshu: '小红书',
    instagram: 'Instagram',
    pinterest: 'Pinterest',
    web: '网络',
    local: '本地',
    album: '相册'
});

function hashText(text = '') {
    const raw = String(text || '');
    let hash = 2166136261;
    for (let i = 0; i < raw.length; i++) {
        hash ^= raw.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

function tokenizeKeywords(text = '') {
    return String(text || '')
        .toLowerCase()
        .split(/[\s,，、;；|/\\+]+/)
        .map(item => item.trim())
        .filter(Boolean);
}

function normalizeLibraryItem(item = {}) {
    const path = String(item?.path || '').trim();
    if (!path) return null;
    const id = String(item?.id || '').trim() || `plib_${hashText(path)}`;
    const keywords = Array.isArray(item?.keywords)
        ? item.keywords.map(k => String(k || '').trim()).filter(Boolean)
        : tokenizeKeywords(item?.keywords);
    return {
        id,
        path,
        keywords,
        platform: String(item?.platform || 'local').trim() || 'local',
        title: String(item?.title || '').trim(),
        createdAt: Number(item?.createdAt || 0) || Date.now()
    };
}

export class PersonalImageLibraryManager {
    constructor(storage) {
        this.storage = storage;
    }

    getSettings() {
        let settings = {};
        try {
            const raw = this.storage?.get?.(LIBRARY_SETTINGS_KEY, '{}');
            settings = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {});
        } catch (e) {
            settings = {};
        }
        if (!settings || typeof settings !== 'object') settings = {};
        return {
            autoMatchFromLibrary: settings.autoMatchFromLibrary !== false && settings.autoMatchFromLibrary !== 'false',
            pexelsApiKey: String(settings.pexelsApiKey || '').trim(),
            unsplashAccessKey: String(settings.unsplashAccessKey || '').trim(),
            webSearchProxyUrl: String(settings.webSearchProxyUrl || '').trim().replace(/\/+$/, ''),
            defaultMatchStrength: Math.max(0, Math.min(1, Number(settings.defaultMatchStrength ?? 0.72) || 0.72))
        };
    }

    async saveSettings(patch = {}) {
        const next = { ...this.getSettings(), ...patch };
        await this.storage?.set?.(LIBRARY_SETTINGS_KEY, JSON.stringify(next));
        return next;
    }

    getItems() {
        let list = [];
        try {
            const raw = this.storage?.get?.(LIBRARY_STORAGE_KEY, '[]');
            list = typeof raw === 'string' ? JSON.parse(raw || '[]') : raw;
        } catch (e) {
            list = [];
        }
        if (!Array.isArray(list)) return [];
        return list.map(normalizeLibraryItem).filter(Boolean);
    }

    async saveItems(items = []) {
        const normalized = (Array.isArray(items) ? items : [])
            .map(normalizeLibraryItem)
            .filter(Boolean);
        await this.storage?.set?.(LIBRARY_STORAGE_KEY, JSON.stringify(normalized));
        window.dispatchEvent(new CustomEvent('phone:personalImageLibraryChanged'));
        return normalized;
    }

    async addItem(item = {}) {
        const normalized = normalizeLibraryItem(item);
        if (!normalized) throw new Error('图库条目缺少有效图片路径');
        const items = this.getItems();
        if (items.some(entry => entry.path === normalized.path || entry.id === normalized.id)) {
            return items.find(entry => entry.path === normalized.path || entry.id === normalized.id);
        }
        const next = [normalized, ...items];
        await this.saveItems(next);
        return normalized;
    }

    async removeItem(itemIdOrPath = '') {
        const key = String(itemIdOrPath || '').trim();
        if (!key) return this.getItems();
        const next = this.getItems().filter(item => item.id !== key && item.path !== key);
        await this.saveItems(next);
        return next;
    }

    _scoreItemForContact(item, contact = {}, promptText = '') {
        const seeds = new Set();
        tokenizeKeywords(contact?.name).forEach(v => seeds.add(v));
        tokenizeKeywords(contact?.remark).forEach(v => seeds.add(v));
        tokenizeKeywords(contact?.naiPromptTags || contact?.imageTags).forEach(v => seeds.add(v));
        tokenizeKeywords(promptText).forEach(v => seeds.add(v));
        if (!seeds.size) return 1;
        const haystack = [
            item?.title,
            ...(item?.keywords || []),
            item?.platform,
            PLATFORM_LABELS[item?.platform] || ''
        ].join(' ').toLowerCase();
        let score = 0;
        seeds.forEach(token => {
            if (!token) return;
            if (haystack.includes(token)) score += 3;
        });
        return score;
    }

    _getContactMapKey(contact = {}, wechatData = null) {
        const contactId = String(contact?.id || '').trim();
        if (contactId) return contactId;
        const name = String(contact?.name || '').trim();
        if (!name) return '';
        const found = wechatData?.findContactByNameLoose?.(name, { includeChats: false })
            || wechatData?.getContactByName?.(name);
        return String(found?.id || name).trim();
    }

    getContactAssignment(contact = {}, wechatData = null) {
        const mapKey = this._getContactMapKey(contact, wechatData);
        if (!mapKey) return null;
        const map = wechatData?.getContactPersonalImageMap?.() || {};
        const entry = map[mapKey];
        if (!entry || typeof entry !== 'object') return null;
        const path = String(entry.path || '').trim();
        if (!path) return null;
        return { mapKey, ...entry, path };
    }

    async resolveStableContactReferencePath(contact = {}, { wechatData = null, promptText = '' } = {}) {
        const settings = this.getSettings();
        if (!settings.autoMatchFromLibrary) return '';
        const items = this.getItems();
        if (!items.length || !contact) return '';

        const manual = String(contact.naiReferenceImage || contact.referenceImage || '').trim();
        if (manual) return '';

        const enabled = contact.naiReferenceEnabled !== false && contact.naiReferenceEnabled !== 'false';
        if (!enabled) return '';

        const existing = this.getContactAssignment(contact, wechatData);
        if (existing?.path) {
            const stillInLibrary = items.some(item => item.path === existing.path);
            if (stillInLibrary) return existing.path;
        }

        const scored = items
            .map(item => ({ item, score: this._scoreItemForContact(item, contact, promptText) }))
            .sort((a, b) => b.score - a.score || Number(b.item.createdAt || 0) - Number(a.item.createdAt || 0));
        const maxScore = scored[0]?.score ?? 0;
        const candidates = scored
            .filter(row => row.score === maxScore)
            .map(row => row.item);
        const pool = candidates.length ? candidates : items;
        const mapKey = this._getContactMapKey(contact, wechatData);
        const pickIndex = hashText(`${mapKey}|${contact?.name || ''}`) % pool.length;
        const picked = pool[pickIndex];
        if (!picked?.path) return '';

        wechatData?.setContactPersonalImageAssignment?.(mapKey, {
            itemId: picked.id,
            path: picked.path,
            assignedAt: Date.now()
        });
        return picked.path;
    }

    async importRemoteImage(remoteUrl, meta = {}) {
        const url = String(remoteUrl || '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('无效的图片 URL');
        const imageManager = window.VirtualPhone?.imageManager;
        if (!imageManager?.uploadBlob) throw new Error('图片上传管理器未初始化');

        const response = await fetch(url, { credentials: 'omit', cache: 'no-store' });
        if (!response.ok) throw new Error(`下载失败 (${response.status})`);
        const blob = await response.blob();
        if (!String(blob?.type || '').startsWith('image/')) throw new Error('链接不是可用图片');
        const uploadedUrl = await imageManager.uploadBlob(blob, 'personal_lib');
        if (!uploadedUrl) throw new Error('上传到图库失败');

        return this.addItem({
            id: `plib_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
            path: uploadedUrl,
            keywords: tokenizeKeywords(meta?.keywords || meta?.keyword || meta?.title),
            platform: String(meta?.platform || 'web').trim() || 'web',
            title: String(meta?.title || '').trim(),
            createdAt: Date.now()
        });
    }

    async searchWebImages(keyword, platforms = []) {
        const query = String(keyword || '').trim();
        if (!query) return [];
        const selected = Array.isArray(platforms) && platforms.length
            ? platforms.map(item => String(item || '').trim().toLowerCase()).filter(Boolean)
            : ['pexels', 'unsplash', 'xiaohongshu', 'instagram', 'pinterest'];
        const settings = this.getSettings();
        const tasks = [];

        if (selected.includes('pexels') && settings.pexelsApiKey) {
            tasks.push(this._searchPexels(query, settings.pexelsApiKey));
        }
        if (selected.includes('unsplash') && settings.unsplashAccessKey) {
            tasks.push(this._searchUnsplash(query, settings.unsplashAccessKey));
        }

        const proxyPlatforms = selected.filter(p => ['xiaohongshu', 'instagram', 'pinterest', 'web'].includes(p));
        if (settings.webSearchProxyUrl && proxyPlatforms.length) {
            tasks.push(this._searchViaProxy(query, proxyPlatforms, settings.webSearchProxyUrl));
        }

        const settled = await Promise.allSettled(tasks);
        const results = [];
        settled.forEach(item => {
            if (item.status === 'fulfilled' && Array.isArray(item.value)) {
                results.push(...item.value);
            }
        });
        const dedup = new Map();
        results.forEach(result => {
            const url = String(result?.url || '').trim();
            if (!url || dedup.has(url)) return;
            dedup.set(url, {
                url,
                thumbnail: String(result?.thumbnail || result?.thumb || url).trim(),
                title: String(result?.title || query).trim(),
                platform: String(result?.platform || 'web').trim() || 'web'
            });
        });
        return Array.from(dedup.values()).slice(0, 36);
    }

    async _searchPexels(query, apiKey) {
        const response = await fetch(`https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=12&orientation=portrait`, {
            headers: { Authorization: apiKey }
        });
        if (!response.ok) throw new Error(`Pexels 搜索失败 (${response.status})`);
        const payload = await response.json();
        const photos = Array.isArray(payload?.photos) ? payload.photos : [];
        return photos.map(photo => ({
            url: photo?.src?.large2x || photo?.src?.large || photo?.src?.medium,
            thumbnail: photo?.src?.medium || photo?.src?.small,
            title: photo?.alt || query,
            platform: 'pexels'
        })).filter(item => item.url);
    }

    async _searchUnsplash(query, accessKey) {
        const response = await fetch(`https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&per_page=12&orientation=portrait`, {
            headers: { Authorization: `Client-ID ${accessKey}` }
        });
        if (!response.ok) throw new Error(`Unsplash 搜索失败 (${response.status})`);
        const payload = await response.json();
        const results = Array.isArray(payload?.results) ? payload.results : [];
        return results.map(item => ({
            url: item?.urls?.regular || item?.urls?.small,
            thumbnail: item?.urls?.small || item?.urls?.thumb,
            title: item?.description || item?.alt_description || query,
            platform: 'unsplash'
        })).filter(row => row.url);
    }

    async _searchViaProxy(query, platforms, proxyUrl) {
        const response = await fetch(`${proxyUrl}/search?${new URLSearchParams({
            q: query,
            platforms: platforms.join(','),
            limit: '16'
        })}`);
        if (!response.ok) throw new Error(`搜图代理失败 (${response.status})`);
        const payload = await response.json();
        const list = Array.isArray(payload?.results) ? payload.results : (Array.isArray(payload) ? payload : []);
        return list.map(item => ({
            url: item?.url || item?.imageUrl,
            thumbnail: item?.thumbnail || item?.thumb || item?.url,
            title: item?.title || query,
            platform: String(item?.platform || platforms[0] || 'web').trim()
        })).filter(row => row.url);
    }
}

export function renderPersonalImageLibrarySettings(escapeHtml, storage, manager) {
    const settings = manager.getSettings();
    const items = manager.getItems();
    const preview = items.slice(0, 8).map((item, index) => {
        const label = PLATFORM_LABELS[item.platform] || item.platform || '图库';
        return `<div style="display:flex; gap:8px; align-items:center; margin-top:${index ? 6 : 0}px;">
            <img src="${escapeHtml(item.path)}" alt="" style="width:36px; height:36px; object-fit:cover; border-radius:6px; border:1px solid #eee;">
            <div style="font-size:11px; color:#666; line-height:1.35;">
                <div>${escapeHtml(item.title || item.path.split('/').pop() || '图片')}</div>
                <div>${escapeHtml(label)} · ${escapeHtml((item.keywords || []).slice(0, 4).join('、') || '无关键词')}</div>
            </div>
        </div>`;
    }).join('');

    return `
            <div class="setting-section" id="phone-personal-image-library-section">
                <div class="setting-section-title">👤 个人形象图库</div>
                <div class="setting-item setting-toggle">
                    <div>
                        <div class="setting-label">从图库为联系人稳定匹配参考图</div>
                        <div class="setting-desc">未手动上传形象时，按关键词从图库选定参考图；<b>首次匹配后对该联系人保持不变</b>，避免每次生图换脸。</div>
                    </div>
                    <label class="toggle-switch">
                        <input type="checkbox" id="phone-personal-image-auto-match" ${settings.autoMatchFromLibrary ? 'checked' : ''}>
                        <span class="toggle-slider"></span>
                    </label>
                </div>
                <div class="setting-item">
                    <div class="setting-label">图库条目（${items.length}）</div>
                    <div class="setting-desc">匹配不到关键词时，会在最高分候选里按联系人 ID 做稳定抽取，不会每次随机跳图。</div>
                    <div id="phone-personal-image-library-preview">${preview || '<div style="font-size:11px;color:#999;">暂无图库图片，可用下方搜图或从相册导入。</div>'}</div>
                </div>
                <div class="setting-item">
                    <div class="setting-label">网络搜图（小红书 / Ins / Pexels / Unsplash）</div>
                    <div class="setting-desc">Pexels / Unsplash 需填写 API Key。小红书、Instagram 需配置下方搜图代理 URL（见 workers/web-image-search-relay.cjs）。</div>
                    <input type="text" id="phone-personal-image-search-keyword" placeholder="输入关键词，例如：甜妹 街拍 短发"
                           style="width:100%; height:30px; padding:0 8px; border:1px solid #e0e0e0; border-radius:8px; font-size:12px; background:#fafafa; box-sizing:border-box; margin-top:6px;">
                    <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; font-size:11px;">
                        <label><input type="checkbox" class="phone-personal-image-search-platform" value="xiaohongshu" checked> 小红书</label>
                        <label><input type="checkbox" class="phone-personal-image-search-platform" value="instagram" checked> Instagram</label>
                        <label><input type="checkbox" class="phone-personal-image-search-platform" value="pinterest"> Pinterest</label>
                        <label><input type="checkbox" class="phone-personal-image-search-platform" value="pexels" checked> Pexels</label>
                        <label><input type="checkbox" class="phone-personal-image-search-platform" value="unsplash" checked> Unsplash</label>
                    </div>
                    <button type="button" id="phone-personal-image-search-btn" style="width:100%; height:32px; margin-top:8px; border:none; border-radius:8px; background:#7c3aed; color:#fff; font-size:12px; font-weight:600; cursor:pointer;">搜索并挑选图片</button>
                    <div id="phone-personal-image-search-results" style="margin-top:8px;"></div>
                </div>
                <div class="setting-item">
                    <div class="setting-label">Pexels API Key</div>
                    <input type="text" id="phone-personal-image-pexels-key" value="${escapeHtml(settings.pexelsApiKey)}" placeholder="可选"
                           style="width:100%; height:30px; padding:0 8px; border:1px solid #e0e0e0; border-radius:8px; font-size:12px; background:#fafafa; box-sizing:border-box; margin-top:6px;">
                </div>
                <div class="setting-item">
                    <div class="setting-label">Unsplash Access Key</div>
                    <input type="text" id="phone-personal-image-unsplash-key" value="${escapeHtml(settings.unsplashAccessKey)}" placeholder="可选"
                           style="width:100%; height:30px; padding:0 8px; border:1px solid #e0e0e0; border-radius:8px; font-size:12px; background:#fafafa; box-sizing:border-box; margin-top:6px;">
                </div>
                <div class="setting-item">
                    <div class="setting-label">小红书 / Ins 搜图代理 URL</div>
                    <input type="text" id="phone-personal-image-proxy-url" value="${escapeHtml(settings.webSearchProxyUrl)}" placeholder="http://127.0.0.1:8788"
                           style="width:100%; height:30px; padding:0 8px; border:1px solid #e0e0e0; border-radius:8px; font-size:12px; background:#fafafa; box-sizing:border-box; margin-top:6px;">
                </div>
                <button type="button" id="phone-personal-image-import-album" style="width:100%; height:32px; border:1px solid #d8d8d8; border-radius:8px; background:#fff; color:#222; font-size:12px; cursor:pointer;">从相册选取图片加入图库</button>
            </div>`;
}

export function bindPersonalImageLibrarySettings({ manager, storage, phoneShell, escapeHtml }) {
    if (!manager) return;

    const saveKeys = async () => {
        await manager.saveSettings({
            pexelsApiKey: document.getElementById('phone-personal-image-pexels-key')?.value,
            unsplashAccessKey: document.getElementById('phone-personal-image-unsplash-key')?.value,
            webSearchProxyUrl: document.getElementById('phone-personal-image-proxy-url')?.value,
            autoMatchFromLibrary: !!document.getElementById('phone-personal-image-auto-match')?.checked
        });
    };

    document.getElementById('phone-personal-image-auto-match')?.addEventListener('change', saveKeys);
    document.getElementById('phone-personal-image-pexels-key')?.addEventListener('change', saveKeys);
    document.getElementById('phone-personal-image-unsplash-key')?.addEventListener('change', saveKeys);
    document.getElementById('phone-personal-image-proxy-url')?.addEventListener('change', saveKeys);

    const resultsEl = document.getElementById('phone-personal-image-search-results');
    const renderResults = (results = []) => {
        if (!resultsEl) return;
        if (!results.length) {
            resultsEl.innerHTML = '<div style="font-size:11px;color:#999;">没有搜到结果。请检查 API Key 或搜图代理。</div>';
            return;
        }
        resultsEl.innerHTML = `<div style="display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px;">${results.map((item, index) => `
            <button type="button" class="phone-personal-image-search-pick" data-index="${index}" style="padding:0; border:1px solid #e8e8e8; border-radius:8px; overflow:hidden; cursor:pointer; background:#fff;">
                <img src="${escapeHtml(item.thumbnail || item.url)}" alt="" style="width:100%; aspect-ratio:1; object-fit:cover; display:block;">
                <div style="padding:4px 6px; font-size:10px; color:#666; text-align:left;">${escapeHtml((PLATFORM_LABELS[item.platform] || item.platform || '图')} · 加入图库)}</div>
            </button>`).join('')}</div>`;
        resultsEl.querySelectorAll('.phone-personal-image-search-pick').forEach(btn => {
            btn.addEventListener('click', async () => {
                const idx = Number(btn.dataset.index);
                const picked = results[idx];
                if (!picked?.url) return;
                try {
                    btn.disabled = true;
                    const keyword = document.getElementById('phone-personal-image-search-keyword')?.value || picked.title;
                    await manager.importRemoteImage(picked.url, {
                        keywords: keyword,
                        platform: picked.platform,
                        title: picked.title
                    });
                    phoneShell?.showNotification?.('图库', '已加入个人形象图库', '✅');
                    document.getElementById('tab-image')?.dispatchEvent(new CustomEvent('phone:refreshImageSettings', { bubbles: true }));
                } catch (err) {
                    phoneShell?.showNotification?.('图库', err?.message || '导入失败', '❌');
                } finally {
                    btn.disabled = false;
                }
            });
        });
    };

    document.getElementById('phone-personal-image-search-btn')?.addEventListener('click', async () => {
        const keyword = String(document.getElementById('phone-personal-image-search-keyword')?.value || '').trim();
        if (!keyword) {
            phoneShell?.showNotification?.('图库', '请输入搜图关键词', '⚠️');
            return;
        }
        await saveKeys();
        const platforms = Array.from(document.querySelectorAll('.phone-personal-image-search-platform:checked'))
            .map(input => input.value)
            .filter(Boolean);
        if (resultsEl) resultsEl.innerHTML = '<div style="font-size:11px;color:#666;">搜索中…</div>';
        try {
            const results = await manager.searchWebImages(keyword, platforms);
            window.__lastPersonalImageSearchResults = results;
            renderResults(results);
            if (!results.length) {
                phoneShell?.showNotification?.('图库', '未找到图片，请配置 API Key 或搜图代理', 'ℹ️');
            }
        } catch (err) {
            if (resultsEl) resultsEl.innerHTML = '';
            phoneShell?.showNotification?.('图库', err?.message || '搜索失败', '❌');
        }
    });

    document.getElementById('phone-personal-image-import-album')?.addEventListener('click', async () => {
        const albumData = window.VirtualPhone?.albumApp?.albumData;
        if (!albumData) {
            phoneShell?.showNotification?.('图库', '请先打开一次相册 App', '⚠️');
            return;
        }
        const { AlbumImagePicker } = await import('../apps/album/album-image-picker.js');
        const picker = new AlbumImagePicker(albumData);
        const image = await picker.chooseImage();
        if (!image?.path) return;
        const keywords = String(document.getElementById('phone-personal-image-search-keyword')?.value || '').trim();
        await manager.addItem({
            path: image.path,
            keywords,
            platform: 'album',
            title: image.filename || '相册图片'
        });
        phoneShell?.showNotification?.('图库', '已从相册加入图库', '✅');
        document.getElementById('tab-image')?.dispatchEvent(new CustomEvent('phone:refreshImageSettings', { bubbles: true }));
    });
}