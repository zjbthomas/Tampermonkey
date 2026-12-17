// ==UserScript==
// @name         Steam Wishlist Language Highlighter
// @version      2.1
// @description  Highlight Steam wishlist games if they do not support Chinese
// @author       deXaint
// @match        https://store.steampowered.com/wishlist/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=store.steampowered.com
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      api.steampowered.com
// @license      MIT
// ==/UserScript==

(function() {
  'use strict';

  const GAME_SELECTOR = '.PE-3oq-yIvg-';
  const CACHE_KEY = 'languageCache';
  const COOLDOWN_KEY = 'languageCooldownUntil';
  const LAST_REQUEST_KEY = 'languageLastRequest';
  const CACHE_TTL = 28 * 24 * 60 * 60 * 1000;
  const RETRY_DELAY = 60 * 60 * 1000;
  const NETWORK_RETRY_DELAY = 60 * 1000;
  const MAX_FALLBACK_REQUESTS = 30;
  const REQUEST_INTERVAL = 5000;
  const BATCH_SIZE = 25;
  const BATCH_COLLECTION_DELAY = 1000;
  const MAX_QUEUE_WAIT = 10000;
  const CHINESE_LANGUAGES = [6, 7]; // Simplified and Traditional Chinese
  const API_URL = 'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/';
  const HIGHLIGHT_CLASS = 'wishlist-language-no-chinese';

  let triggerLimit = false;
  let languagesMap = {};
  let processing = false;
  let wakeTimer = null;
  let wakeAt = 0;
  let generation = 0;
  const pending = new Set();
  let firstQueuedAt = null;
  let lastQueuedAt = 0;
  let lastScrollAt = 0;
  let batchTimer = null;
  const inFlight = new Set();
  const visibleGames = new Set();
  const observedGames = new Set();
  let visibilityObserver;
  let preferredRoute = 'protobuf';
  let fallbackRequests = 0;
  let batchUnavailable = false;
  let cachedCountry = "";
  let progressPanel;

  // Capture SSR configuration before React can remove it from the DOM.
  const countryObserver = new MutationObserver(() => {
    if (readCountryConfig(document)) countryObserver.disconnect();
  });
  if (!readCountryConfig(document)) countryObserver.observe(document, { childList: true, subtree: true });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }

  function main() {
    readCountryConfig(document);
    countryObserver.disconnect();
    console.log('[Wishlist Language Highlighter] Script started');

    languagesMap = GM_getValue(CACHE_KEY, {});

    // A separate CSS class avoids removing Steam's own inline background styles.
    const style = document.createElement('style');
    style.textContent = `.${HIGHLIGHT_CLASS} { background: rgba(255, 0, 0, 0.2) !important; }`;
    document.head.appendChild(style);

    GM_registerMenuCommand('Refresh visible games', refreshVisibleGames);
    GM_registerMenuCommand('Clear language cache', clearLanguageCache);
    GM_registerMenuCommand('Language cache statistics', showCacheStatistics);
    GM_registerMenuCommand('Reset cooldown', resetCooldown);
    createProgressPanel();
    runWatcher();
    setInterval(updateProgress, 1000);
  }

  function runWatcher() {
    visibilityObserver = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        const game = entry.target;
        if (entry.isIntersecting && game.isConnected) {
          visibleGames.add(game);
          queueGame(game);
        } else {
          visibleGames.delete(game);
        }
      });
      updateProgress();
      scheduleBatch();
    }, { rootMargin: '400px 0px' });

    // Observe immediately, including when Steam has not loaded the first row yet.
    const observer = new MutationObserver(() => limitFunction(filterWishlistList));
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['href']
    });
    // Scrolling postpones a partial batch, but never beyond MAX_QUEUE_WAIT.
    window.addEventListener('scroll', () => {
      lastScrollAt = Date.now();
      scheduleBatch();
    }, { passive: true, capture: true });
    filterWishlistList();
  }

  function getAppId(game) {
    const appLink = game.querySelector('a[href*="store.steampowered.com/app/"]');
    return appLink?.href.match(/\/app\/(\d+)/)?.[1] || null;
  }

  function filterWishlistList() {
    try {
      const games = new Set(document.querySelectorAll(GAME_SELECTOR));
      // Steam may remove or reuse rows while scrolling or changing filters.
      for (const game of observedGames) {
        if (!games.has(game)) {
          visibilityObserver.unobserve(game);
          observedGames.delete(game);
          visibleGames.delete(game);
          removeLangInfo(game);
        }
      }

      games.forEach(game => {
        const appId = getAppId(game);
        if (!appId) {
          removeLangInfo(game);
          return;
        }
        game.dataset.id = appId;
        if (languagesMap[appId]?.supportChinese === false) {
          addLangInfo(game);
        } else {
          removeLangInfo(game);
        }

        if (!observedGames.has(game)) {
          observedGames.add(game);
          visibilityObserver.observe(game);
        }
        // Prefetch every row Steam has already rendered, not just nearby rows.
        queueGame(game);
      });
    } finally {
      triggerLimit = false;
    }
    updateProgress();
    scheduleBatch();
  }

  function queueGame(game, force = false) {
    const appId = getAppId(game);
    if (!appId || inFlight.has(appId)) return;
    const cached = languagesMap[appId];
    const now = Date.now();
    if (force || (!(cached?.retryAt > now) &&
        !(cached?.checkedAt && now - cached.checkedAt < CACHE_TTL))) {
      if (!pending.has(appId)) {
        if (!pending.size) firstQueuedAt = now;
        pending.add(appId);
        lastQueuedAt = now;
      }
    } else if (cached?.retryAt > now &&
        !(cached?.checkedAt && now - cached.checkedAt < CACHE_TTL)) {
      scheduleQueue(cached.retryAt - now);
    }
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function scheduleQueue(delay) {
    const target = Date.now() + Math.max(0, delay);
    if (wakeTimer !== null && wakeAt <= target) return;
    if (wakeTimer !== null) clearTimeout(wakeTimer);
    wakeAt = target;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      wakeAt = 0;
      filterWishlistList();
    }, Math.max(0, Math.min(delay, 2147483647)));
  }

  // Keep discovered IDs queued even when Steam recycles their DOM rows.
  // A full batch is ready immediately; partial batches wait for scroll/row activity
  // to settle, with a bounded wait. Rate limiting always takes precedence.
  function batchDelay() {
    if (!pending.size || pending.size >= BATCH_SIZE) return 0;
    const now = Date.now();
    return Math.max(0, Math.min(
      Math.max(lastQueuedAt, lastScrollAt) + BATCH_COLLECTION_DELAY,
      (firstQueuedAt ?? now) + MAX_QUEUE_WAIT
    ) - now);
  }

  function scheduleBatch() {
    if (batchTimer !== null) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    if (processing || !pending.size) return;
    const now = Date.now();
    const delay = Math.max(batchDelay(),
      GM_getValue(COOLDOWN_KEY, 0) - now,
      GM_getValue(LAST_REQUEST_KEY, 0) + REQUEST_INTERVAL - now);
    batchTimer = setTimeout(() => {
      batchTimer = null;
      // Re-evaluate because the queue or another tab's cooldown may have changed.
      if (batchDelay() > 0 || GM_getValue(COOLDOWN_KEY, 0) > Date.now() ||
          GM_getValue(LAST_REQUEST_KEY, 0) + REQUEST_INTERVAL > Date.now()) {
        scheduleBatch();
      } else {
        void processQueue();
      }
    }, Math.min(delay, 2147483647));
  }

  async function processQueue() {
    if (processing || !pending.size) return;

    processing = true;
    try {
      while (pending.size) {
        const now = Date.now();
        // Re-evaluate before each batch, including after a slow fallback request.
        if (batchDelay() > 0 || GM_getValue(COOLDOWN_KEY, 0) > now ||
            GM_getValue(LAST_REQUEST_KEY, 0) + REQUEST_INTERVAL > now) break;

        const batch = [...pending].slice(0, BATCH_SIZE);
        batch.forEach(id => { pending.delete(id); inFlight.add(id); });
        if (!pending.size) firstQueuedAt = null;
        updateProgress();
        const currentGeneration = generation;
        const resolved = new Set();
        try {
          const onResult = (id, supportChinese) => {
            if (generation !== currentGeneration || typeof supportChinese !== 'boolean') return;
            languagesMap[id] = { supportChinese, checkedAt: Date.now() };
            resolved.add(id);
            saveCache([id]);
            filterWishlistList();
          };
          const results = await withRequestLock(() => fetchLanguages(batch, onResult));
          if (generation !== currentGeneration) continue;
          const now = Date.now();
          for (const id of batch) {
            if (resolved.has(id)) continue;
            const supportChinese = results.get(id);
            if (typeof supportChinese === 'boolean') {
              languagesMap[id] = { supportChinese, checkedAt: now };
            } else {
              // Unknown is not equivalent to unsupported. Keep the last valid result.
              languagesMap[id] = { ...languagesMap[id], retryAt: now + RETRY_DELAY };
            }
          }
          saveCache(batch.filter(id => !resolved.has(id)));
        } catch (error) {
          console.warn('[Wishlist Language Highlighter]', error);
          if (generation === currentGeneration) {
            for (const id of batch) {
              if (resolved.has(id)) continue;
              languagesMap[id] = { ...languagesMap[id], retryAt: Math.max(Date.now() + NETWORK_RETRY_DELAY, error.retryAt || 0) };
            }
            saveCache(batch.filter(id => !resolved.has(id)));
          }
          // Stop the whole scan on a failed batch rather than hammering Steam.
          const until = Math.max(error.cooldownActive ? 0 : Date.now() + (error.rateLimited ? RETRY_DELAY : NETWORK_RETRY_DELAY), error.retryAt || 0,
            GM_getValue(COOLDOWN_KEY, 0));
          GM_setValue(COOLDOWN_KEY, until);
          scheduleQueue(until - Date.now());
          break;
        } finally {
          batch.forEach(id => inFlight.delete(id));
          filterWishlistList();
        }
      }
    } finally {
      processing = false;
      updateProgress();
      scheduleBatch();
    }
  }

  function saveCache(ids) {
    // Merge changed entries so separate wishlist tabs do not normally overwrite one another.
    const stored = GM_getValue(CACHE_KEY, {});
    for (const id of ids) stored[id] = languagesMap[id];
    languagesMap = { ...languagesMap, ...stored };
    GM_setValue(CACHE_KEY, stored);
  }

  async function withRequestLock(fn) {
    const run = async () => {
      const cooldown = GM_getValue(COOLDOWN_KEY, 0);
      if (cooldown > Date.now()) {
        const error = new Error('Steam cooldown is active');
        error.retryAt = cooldown;
        error.cooldownActive = true;
        throw error;
      }
      const wait = GM_getValue(LAST_REQUEST_KEY, 0) + REQUEST_INTERVAL - Date.now();
      if (wait > 0) await sleep(wait);
      return fn();
    };
    // Coordinate request timing between wishlist tabs when Web Locks is available.
    return navigator.locks ? navigator.locks.request('wishlist-language-steam-api', run) : run();
  }

  function readCountryConfig(doc) {
    try {
      const config = JSON.parse(doc.getElementById('valve-ssr-data')?.textContent || '{}');
      const country = config.UserConfig?.country_code || config.Config?.COUNTRY;
      if (typeof country === 'string' && /^[A-Z]{2}$/.test(country)) {
        cachedCountry = country;
        return country;
      }
    } catch { /* The SSR script may still be loading. */ }
    return '';
  }

  function countryCode() {
    if (cachedCountry || readCountryConfig(document)) return cachedCountry;
    const page = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const candidates = [page.g_strCountryCode, page.g_rgAppContextData?.country_code];
    try {
      const cookie = document.cookie.match(/(?:^|;\s*)steamCountry=([^;]+)/)?.[1];
      if (cookie) candidates.push(decodeURIComponent(cookie).split('|')[0]);
    } catch { /* The country is optional if Steam does not expose it. */ }
    for (const el of document.querySelectorAll('[data-country-code], [data-config]')) {
      candidates.push(el.getAttribute('data-country-code'));
      try {
        const config = JSON.parse(el.getAttribute('data-config') || '{}');
        candidates.push(config.COUNTRY, config.country_code, config.countryCode, config.COUNTRY_CODE);
      } catch { /* Ignore unrelated configuration elements. */ }
    }
    return candidates.map(value => String(value || '').trim().toUpperCase())
      .find(value => /^[A-Z]{2}$/.test(value)) || '';
  }

  // React may remove SSR data before a userscript can read it. Retrieve the
  // original document once in that case, using the current store session.
  let countryLookup;
  async function resolveCountry() {
    if (countryCode()) return countryCode();
    if (!countryLookup) countryLookup = (async () => {
      await beforeRequest();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25000);
      try {
        const response = await fetch(location.href, {
          credentials: 'same-origin', cache: 'no-store', signal: controller.signal
        });
        checkResponse(response.status, response.headers.get('x-eresult'), response.headers.get('retry-after'));
        return readCountryConfig(new DOMParser().parseFromString(await response.text(), 'text/html'));
      } finally { clearTimeout(timer); }
    })();
    try { return await countryLookup; }
    catch (error) {
      countryLookup = null;
      if (error.rateLimited || error.cooldownActive) throw error;
      console.warn('[Wishlist Language Highlighter] Country lookup:', error.message);
      return '';
    }
  }

  function browsePayload(appIds) {
    const country = countryCode();
    // Match the store context and request flags used by Localization Finder.
    return {
      ids: appIds.map(id => ({ appid: Number(id) })),
      context: { language: 'schinese', elanguage: 6, ...(country ? { country_code: country } : {}), steam_realm: 1 },
      data_request: {
        include_assets: true, include_release: true, include_platforms: true,
        include_tag_count: 20, include_reviews: true, include_basic_info: true,
        include_supported_languages: true, include_extra_details: true,
        include_best_purchase_option: false
      }
    };
  }

  // Minimal protobuf wire codec for StoreBrowse. Protocol reference:
  // https://github.com/SteamTracking/Protobufs
  // Query approach: https://github.com/newbility/Steam_Library_Localization_Finder
  function varint(value) {
    let n = BigInt(value);
    const bytes = [];
    while (n > 127n) {
      bytes.push(Number(n & 127n) | 128);
      n >>= 7n;
    }
    bytes.push(Number(n));
    return bytes;
  }

  function integerField(field, value) {
    return [...varint(field * 8), ...varint(value)];
  }

  function messageField(field, value) {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    return [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
  }

  function encodeBrowse(payload) {
    const context = payload.context;
    return [
      ...payload.ids.flatMap(({ appid }) => messageField(1, integerField(1, appid))),
      ...messageField(2, [
        ...messageField(1, context.language), ...integerField(2, context.elanguage),
        ...(context.country_code ? messageField(3, context.country_code) : []),
        ...integerField(4, context.steam_realm)
      ]),
      ...messageField(3, [1, 2, 3, 9, 10, 11, 18].flatMap(field => integerField(field, 1))
        .concat(integerField(8, 20), integerField(19, 0)))
    ];
  }

  function decodeFields(bytes) {
    let offset = 0;
    const fields = new Map();
    function readVarint() {
      let value = 0n;
      for (let shift = 0n; shift < 70n; shift += 7n) {
        if (offset >= bytes.length) throw new Error('Truncated protobuf varint');
        const byte = bytes[offset++];
        value |= BigInt(byte & 127) << shift;
        if (!(byte & 128)) return value;
      }
      throw new Error('Invalid protobuf varint');
    }
    while (offset < bytes.length) {
      const tag = Number(readVarint());
      const field = tag >>> 3;
      const wire = tag & 7;
      if (!field) throw new Error('Invalid protobuf field');
      let value;
      if (wire === 0) {
        value = Number(readVarint());
      } else if (wire === 2 || wire === 1 || wire === 5) {
        const length = wire === 2 ? Number(readVarint()) : wire === 1 ? 8 : 4;
        if (!Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length) {
          throw new Error('Truncated protobuf field');
        }
        value = bytes.subarray(offset, offset + length);
        offset += length;
      } else {
        throw new Error(`Unsupported protobuf wire type: ${wire}`);
      }
      if (!fields.has(field)) fields.set(field, []);
      fields.get(field).push(value);
    }
    return fields;
  }

  function decodeBrowse(bytes) {
    const number = (fields, field, fallback) => {
      const value = fields.get(field)?.[0];
      return typeof value === 'number' ? value : fallback;
    };
    const messages = (fields, field) => (fields.get(field) || [])
      .filter(value => value instanceof Uint8Array).map(decodeFields);
    return messages(decodeFields(bytes), 1).map(item => ({
      id: number(item, 2), appid: number(item, 9), success: number(item, 3),
      unvailable_for_country_restriction: Boolean(number(item, 5, 0)),
      supported_languages: messages(item, 52).map(lang => ({
        elanguage: number(lang, 1, 0), supported: Boolean(number(lang, 2, 0)),
        full_audio: Boolean(number(lang, 3, 0)), subtitles: Boolean(number(lang, 4, 0))
      }))
    }));
  }

  function checkResponse(status, result, retryAfter, message) {
    const limited = status === 429 || status === 503 || Number(result) === 84;
    if (limited || status !== 200 || (result && Number(result) !== 1)) {
      const error = new Error(`Steam HTTP ${status}${result ? ` / EResult ${result}` : ''}${message ? `: ${message.slice(0, 300)}` : ''}`);
      error.result = Number(result);
      error.rateLimited = limited;
      if (retryAfter) error.retryAt = /^\d+$/.test(retryAfter.trim())
        ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter) || 0;
      if (limited) {
        error.retryAt = Math.max(Date.now() + RETRY_DELAY, error.retryAt || 0);
        GM_setValue(COOLDOWN_KEY, Math.max(error.retryAt, GM_getValue(COOLDOWN_KEY, 0)));
      }
      throw error;
    }
  }

  // All routes share the same request interval, including fallback requests.
  async function beforeRequest() {
    const wait = GM_getValue(LAST_REQUEST_KEY, 0) + REQUEST_INTERVAL - Date.now();
    if (wait > 0) await sleep(wait);
    const cooldown = GM_getValue(COOLDOWN_KEY, 0);
    if (cooldown > Date.now()) {
      const error = new Error('Steam cooldown is active');
      error.cooldownActive = true;
      error.retryAt = cooldown;
      throw error;
    }
    GM_setValue(LAST_REQUEST_KEY, Date.now());
    updateProgress();
  }

  async function storeRequest(path, binary = false) {
    await beforeRequest();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch(location.origin + path, {
        credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        headers: { Accept: binary ? 'application/octet-stream' : 'application/json' }
      });
      checkResponse(response.status, response.headers.get('x-eresult'), response.headers.get('retry-after'), response.headers.get('x-error_message'));
      if (!binary) return await response.json();
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (/html|json/i.test(response.headers.get('content-type') || '') || bytes[0] === 60) {
        throw new Error('StoreBrowse returned non-protobuf data');
      }
      return decodeBrowse(bytes);
    } finally {
      clearTimeout(timer);
    }
  }

  async function browse(appIds, route) {
    const payload = browsePayload(appIds);
    let items;
    if (route === 'protobuf') {
      const input = btoa(String.fromCharCode(...encodeBrowse(payload)));
      items = await storeRequest('/um/StoreBrowse/GetItems/?' +
        new URLSearchParams({ input_protobuf_encoded: input }), true);
    } else {
      const response = await request(API_URL + '?' +
        new URLSearchParams({ input_json: JSON.stringify(payload) }));
      items = (response?.response || response)?.store_items;
    }
    if (!Array.isArray(items) || !items.length) throw new Error(`Empty StoreBrowse ${route} response`);
    return items;
  }

  function parseStoreLanguages(html) {
    if (typeof html !== 'string' || !html.trim()) return null;
    const doc = new DOMParser().parseFromString(html.replace(/<br\s*\/?\s*>/gi, '\n'), 'text/html');
    const names = doc.body.textContent.split('\n')[0].split(',')
      .map(name => name.replace(/\*/g, '').trim().toLowerCase()).filter(Boolean);
    const known = new Set(['english', 'german', 'french', 'italian', 'korean', 'spanish - spain',
      'simplified chinese', 'traditional chinese', 'russian', 'thai', 'japanese', 'portuguese - portugal',
      'polish', 'danish', 'dutch', 'finnish', 'norwegian', 'swedish', 'romanian', 'turkish', 'hungarian',
      'czech', 'portuguese - brazil', 'bulgarian', 'greek', 'arabic', 'ukrainian', 'spanish - latin america',
      'vietnamese', 'indonesian', 'spanish', 'portuguese', 'brazilian portuguese']);
    if (names.some(name => name === 'simplified chinese' || name === 'traditional chinese')) return true;
    return names.length && names.every(name => known.has(name)) ? false : null;
  }

  async function fetchLanguages(appIds, onResult) {
    await resolveCountry();
    const results = new Map();
    const restricted = new Set();
    let batchError;
    const routes = batchUnavailable || !countryCode() ? [] : [preferredRoute, preferredRoute === 'protobuf' ? 'json' : 'protobuf'];
    let invalidRoutes = 0;
    console.info(`[Wishlist Language Highlighter] Checking ${appIds.length} games; store country: ${countryCode() || 'unknown'}`);
    for (const route of routes) {
      try {
        const items = await browse(appIds, route);
        for (const item of items.filter(Boolean)) {
          const id = String(item.appid || item.id);
          if (item.unvailable_for_country_restriction || item.unavailable_for_country_restriction) restricted.add(id);
          if (!appIds.includes(id)) continue;
          const supported = parseLanguages(item);
          results.set(id, supported);
          onResult(id, supported);
        }
        preferredRoute = route;
        console.info(`[Wishlist Language Highlighter] ${route}: ${items.length} store items`);
        break;
      } catch (error) {
        if (error.rateLimited || error.cooldownActive) throw error;
        batchError = error;
        if (error.result === 8) invalidRoutes++;
        console.warn(`[Wishlist Language Highlighter] ${route}: ${error.message}`);
      }
    }
    if (invalidRoutes === 2) batchUnavailable = true;
    // Single-app fallback is deliberately bounded and never bypasses region restrictions.
    let successfulFallback = false;
    for (const id of appIds) {
      if (typeof results.get(id) === 'boolean' || restricted.has(id)) continue;
      if (fallbackRequests >= MAX_FALLBACK_REQUESTS) break;
      fallbackRequests++;
      try {
        const data = await storeRequest('/api/appdetails?' + new URLSearchParams({ appids: id, l: 'english',
          ...(countryCode() ? { cc: countryCode() } : {}) }));
        const app = data?.[id];
        successfulFallback = successfulFallback || Boolean(app?.success);
        const supported = app?.success ? parseStoreLanguages(app.data?.supported_languages) : null;
        results.set(id, supported);
        onResult(id, supported);
        console.info(`[Wishlist Language Highlighter] appdetails ${id}: ${supported === null ? 'unknown' : supported ? 'Chinese supported' : 'no Chinese'}`);
      } catch (error) {
        if (error.rateLimited || error.cooldownActive) {
          if (!results.size) throw error;
          break; // Keep already retrieved results; shared cooldown stops the next batch.
        }
        console.warn(`[Wishlist Language Highlighter] appdetails ${id}: ${error.message}`);
        if (!results.size && !successfulFallback) throw error;
        break;
      }
    }
    if (!results.size && !successfulFallback && batchError && fallbackRequests < MAX_FALLBACK_REQUESTS) throw batchError;
    console.info(`[Wishlist Language Highlighter] Resolved ${[...results.values()].filter(value => typeof value === 'boolean').length}/${appIds.length} games`);
    return results;
  }

  function parseLanguages(item) {
    if (!item || Number(item.success) !== 1 || item.unvailable_for_country_restriction ||
        item.unavailable_for_country_restriction) return null;
    const languages = item.supported_languages;
    const supported = lang => lang.supported === true || lang.full_audio === true || lang.subtitles === true ||
      lang.supported === 1 || lang.full_audio === 1 || lang.subtitles === 1;
    if (!Array.isArray(languages) || !languages.length ||
        !languages.every(lang => lang && Number.isInteger(lang.elanguage) && lang.elanguage >= 0) ||
        !languages.some(supported)) return null;
    return languages.some(lang => CHINESE_LANGUAGES.includes(lang.elanguage) && supported(lang));
  }

  async function request(url) {
    await beforeRequest();
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, anonymous: true, timeout: 25000,
        onload: response => {
          try {
            const headers = response.responseHeaders || '';
            const header = name => headers.match(new RegExp(`^${name}:\\s*([^\\r\\n]+)`, 'im'))?.[1]?.trim();
            checkResponse(response.status, header('x-eresult'), header('retry-after'), header('x-error_message'));
            const data = JSON.parse(response.responseText);
            if (Number(data.eresult) === 84 || Number(data.response?.eresult) === 84) {
              checkResponse(200, 84, header('retry-after'), header('x-error_message'));
            }
            resolve(data);
          } catch (error) { reject(error); }
        },
        onerror: response => reject(new Error(`Steam request failed: ${response.error || response.statusText || 'Network error'}`)),
        ontimeout: () => reject(new Error('Steam request timed out')),
        onabort: () => reject(new Error('Steam request aborted'))
      });
    });
  }

  function refreshVisibleGames() {
    fallbackRequests = 0;
    batchUnavailable = false;
    for (const game of visibleGames) queueGame(game, true);
    scheduleBatch();
  }

  function clearLanguageCache() {
    if (!confirm('Clear cached language data and check visible games again?')) return;
    generation++; // Ignore results from a request started before clearing the cache.
    pending.clear();
    firstQueuedAt = null;
    languagesMap = {};
    GM_setValue(CACHE_KEY, {});
    filterWishlistList();
  }

  function createProgressPanel() {
    // Keep the progress UI outside Steam's React root and isolate its DOM.
    const host = document.createElement('div');
    host.id = 'wishlist-language-progress';
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:10000;pointer-events:none;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        .panel { width: 220px; padding: 10px 12px; background: #172331f2;
          color: #dce6ef; border: 1px solid #45596b; border-radius: 6px;
          font: 12px/1.5 Arial, sans-serif; box-shadow: 0 2px 10px #0005; }
        .header { display: flex; justify-content: space-between; font-weight: bold; }
        progress { display: block; width: 100%; height: 6px; margin: 7px 0;
          appearance: none; border: none; background: #334454; border-radius: 3px; }
        progress::-webkit-progress-bar { background: #334454; border-radius: 3px; }
        progress::-webkit-progress-value { background: #72a9cd; border-radius: 3px; }
        .status { color: #aebfce; }
        .unsupported { color: #f3a2a2; }
      </style>
      <div class="panel" role="status" aria-live="off">
        <div class="header"><span>Wishlist languages</span><span id="count">0/0</span></div>
        <progress max="1" value="0" aria-label="Nearby games resolved"></progress>
        <div id="status" class="status">Waiting for games...</div>
        <div id="summary" class="unsupported"></div>
      </div>`;
    document.body.appendChild(host);
    progressPanel = root;
    updateProgress();
  }

  function updateProgress() {
    if (!progressPanel) return;
    // Count unique nearby games, including the observer's prefetch margin.
    const ids = [...new Set([...visibleGames].filter(game => game.isConnected).map(getAppId).filter(Boolean))];
    const known = ids.filter(id => typeof languagesMap[id]?.supportChinese === 'boolean');
    const noChinese = known.filter(id => languagesMap[id].supportChinese === false).length;
    const queued = pending.size;
    const active = [...inFlight].filter(id => typeof languagesMap[id]?.supportChinese !== 'boolean').length;
    const cooldown = Math.max(0, Math.ceil((GM_getValue(COOLDOWN_KEY, 0) - Date.now()) / 1000));
    const remaining = ids.length - known.length;
    const bar = progressPanel.querySelector('progress');
    bar.max = ids.length || 1;
    bar.value = known.length;
    progressPanel.getElementById('count').textContent = `${known.length}/${ids.length}`;
    progressPanel.getElementById('summary').textContent = `${noChinese} no Chinese · ${remaining} unknown`;
    let status;
    if (cooldown) {
      status = `Cooldown: ${Math.floor(cooldown / 60)}m ${cooldown % 60}s`;
    } else if (processing || active) {
      status = `${batchUnavailable ? 'Single-app' : 'Checking'} · ${queued} queued · ${active} unresolved in flight`;
    } else if (queued) {
      status = `Collecting batch · ${queued} queued`;
    } else if (!ids.length) {
      status = 'Waiting for games...';
    } else if (!remaining) {
      status = 'Complete for nearby games';
    } else if (fallbackRequests >= MAX_FALLBACK_REQUESTS) {
      status = 'Fallback limit reached; refresh via menu';
    } else {
      status = 'Unknown results; waiting for retry';
    }
    progressPanel.getElementById('status').textContent = status;
  }

  function showCacheStatistics() {
    const entries = Object.values(GM_getValue(CACHE_KEY, {}));
    const known = entries.filter(entry => typeof entry.supportChinese === 'boolean');
    const noChinese = known.filter(entry => !entry.supportChinese).length;
    const expired = known.filter(entry => Date.now() - entry.checkedAt >= CACHE_TTL).length;
    const cooldown = GM_getValue(COOLDOWN_KEY, 0);
    const visibleIds = new Set([...visibleGames].map(getAppId).filter(Boolean));
    const visibleKnown = [...visibleIds].filter(id => typeof languagesMap[id]?.supportChinese === 'boolean').length;
    alert(`Visible games resolved: ${visibleKnown}/${visibleIds.size}\nPending: ${pending.size}\nIn flight: ${inFlight.size}\nCached games: ${known.length}\nTotal records: ${entries.length}\nNo Chinese: ${noChinese}\nChinese supported: ${known.length - noChinese}\nUnknown: ${entries.length - known.length}\nExpired: ${expired}\nCooldown: ${cooldown > Date.now() ? new Date(cooldown).toLocaleString() : 'None'}`);
  }

  function resetCooldown() {
    if (!confirm('Reset the request cooldown? Do not use this if Steam is rate limiting requests.')) return;
  
    GM_setValue(COOLDOWN_KEY, 0);
  
    console.info('[Wishlist Language Highlighter] Cooldown reset');
  
    refreshVisibleGames();
  }

  function limitFunction(f) {
    if (!triggerLimit) {
      triggerLimit = true;
      setTimeout(f, 50);
    }
  }

  function addLangInfo(g) {
    if (g) g.classList.add(HIGHLIGHT_CLASS);
  }

  function removeLangInfo(g) {
    if (g) g.classList.remove(HIGHLIGHT_CLASS);
  }

})();
