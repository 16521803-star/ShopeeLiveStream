import { createIcons, icons } from 'lucide';
import { 
  DINCOX_PRODUCTS, 
  PRESENTERS, 
  generateScriptForProduct, 
  addProductToCatalog, 
  updateProductInCatalog,
  toggleProductEnabled,
  clearAllProductsFromCatalog,
  moveProductInCatalog,
  getRandomTransitionPhrase, TRANSITION_PHRASES,
  importShopeeOfficialCatalog, 
  importWebDincoxCatalog,
  parseBatchProductsList,
  saveProductScript,
  resetProductScript,
  exportAllScriptsJSON,
  importAllScriptsJSON,
  exportAllProductsCatalogJSON,
  importAllProductsCatalogJSON,
  restoreProductsCatalogFromLocalStorage,
  DEFAULT_PRESENTER_AVATARS,
  restoreCustomPresenterAvatars,
  getStudioBrandName,
  setStudioBrandName,
  setStudioPlatformMode
} from './data/dincoxCatalog.js';
import { getVieNeuVoices, playVieNeu, prepareClips, prefetchClips, cancelUpcoming } from './engine/vieNeu.js';
import { speechEngine, audioCacheDB } from './engine/speechSynthesizer.js';
import { AIPresenterEngine } from './engine/aiPresenterEngine.js';
import { ShopeeCanvasRenderer } from './engine/canvasRenderer.js';
import { VideoExporter } from './engine/videoExporter.js';
import { ShopeeRtmpStreamer } from './engine/shopeeRtmpStreamer.js';
import { verifyBrandAccess, validateStoredSession, isCurrentSessionAdmin, isCurrentSessionTiktokMode, signCatalogProductsForBrand, verifySignedCatalogJSON, shouldEnforceSignatureForBrand } from './data/brandAccessConfig.js';
import { lipSyncClient, LipSyncClient } from './engine/lipSyncClient.js';

// Application State
let activeProduct = (DINCOX_PRODUCTS && DINCOX_PRODUCTS.length > 0) ? DINCOX_PRODUCTS[0] : null;
if (!activeProduct) {
  importWebDincoxCatalog();
  activeProduct = (DINCOX_PRODUCTS && DINCOX_PRODUCTS.length > 0) ? DINCOX_PRODUCTS[0] : null;
}
const savedPresenterId = typeof localStorage !== 'undefined' ? localStorage.getItem('dincox_selected_presenter_id') : null;
let activePresenter = (savedPresenterId && PRESENTERS.find(p => p.id === savedPresenterId)) || PRESENTERS[0];
let currentScriptStages = generateScriptForProduct(activeProduct);
let activeStageIdx = 0;
let isSequencePlaying = false;
let recordedBlob = null;
let recordTimerInterval = null;
let recordSeconds = 0;
let customUploadedImageDataUrl = null;

// Cross-Tab Broadcast Channel for Real-time Remote Control & OBS Sync
const studioSyncChannel = typeof BroadcastChannel !== 'undefined' 
  ? new BroadcastChannel('dincox_studio_remote_sync') 
  : null;

// --- Video IndexedDB Cache (shared across all tabs on same origin) ---
// Stores Blob objects by key — much faster than passing base64 through BroadcastChannel
const videoCacheDB = (() => {
  const DB_NAME = 'dincox_video_cache_db';
  const STORE = 'videos';
  let _db = null;
  const _init = () => {
    if (_db) return Promise.resolve(_db);
    return new Promise((res, rej) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = e => {
        if (!e.target.result.objectStoreNames.contains(STORE))
          e.target.result.createObjectStore(STORE);
      };
      req.onsuccess = e => { _db = e.target.result; res(_db); };
      req.onerror = e => rej(e);
    });
  };
  return {
    async set(key, blob) {
      const db = await _init();
      return new Promise(res => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(blob, key);
        tx.oncomplete = () => res(true);
        tx.onerror = () => res(false);
      });
    },
    async get(key) {
      const db = await _init();
      return new Promise(res => {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).get(key);
        req.onsuccess = () => res(req.result || null);
        req.onerror = () => res(null);
      });
    },
    async delete(key) {
      const db = await _init();
      return new Promise(res => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).delete(key);
        tx.oncomplete = () => res(true);
        tx.onerror = () => res(false);
      });
    }
  };
})();

// Helper: save a data-URL as Blob into videoCacheDB
async function saveVideoToCache(key, dataUrl) {
  try {
    const parts = dataUrl.split(',');
    const mime = parts[0].match(/:(.*?);/)[1];
    const byteStr = atob(parts[1]);
    const arr = new Uint8Array(byteStr.length);
    for (let i = 0; i < byteStr.length; i++) arr[i] = byteStr.charCodeAt(i);
    const blob = new Blob([arr], { type: mime });
    await videoCacheDB.set(key, blob);
    return true;
  } catch (e) {
    console.warn('saveVideoToCache failed:', e);
    return false;
  }
}

// Helper: get a Blob URL from IndexedDB cache (returns null if not found)
async function getBlobUrlFromCache(key) {
  const blob = await videoCacheDB.get(key);
  if (blob) {
    return URL.createObjectURL(blob);
  }
  return null;
}

// Helper: load video from IDB into given engine — engine is passed to avoid timing issues
async function loadVideoFromCache(key, engine) {
  const blobUrl = await getBlobUrlFromCache(key);
  if (blobUrl && engine) {
    engine.loadVideoSource(blobUrl);
    return true;
  }
  return false;
}

// Unified helper: resolve the correct default MC video and load it into an engine
// Handles both 'idb:' flag (new) and raw base64/URL (legacy)
async function loadDefaultMcVideo(engine) {
  const flag = localStorage.getItem('dincox_custom_mc_video');
  if (!flag) return false;
  if (flag.startsWith('idb:')) {
    return loadVideoFromCache('default_mc_video', engine);
  } else {
    // Legacy base64 — load directly, also migrate to IDB in background
    engine.loadVideoSource(flag);
    saveVideoToCache('default_mc_video', flag).then(ok => {
      if (ok) localStorage.setItem('dincox_custom_mc_video', 'idb:default_mc_video');
    });
    return true;
  }
}

// Unified helper: resolve reply video and load it
async function loadReplyMcVideo(engine) {
  const flag = localStorage.getItem('dincox_reply_mc_video');
  if (!flag) return false;
  if (flag === 'idb:reply_mc_video') {
    return loadVideoFromCache('reply_mc_video', engine);
  } else {
    engine.loadVideoSource(flag);
    return true;
  }
}

// Initialize Core Engines
const canvas = document.getElementById('shopee-canvas');
const canvasRenderer = new ShopeeCanvasRenderer(canvas);
const presenterEngine = new AIPresenterEngine(activePresenter);
const videoExporter = new VideoExporter(canvas);
const rtmpStreamer = new ShopeeRtmpStreamer(canvas, videoExporter.initAudioContext());

// Connect Speech Engine audio output to VideoExporter audio mixer
speechEngine.setAudioOutputHook((audioEl) => {
  videoExporter.attachMediaAudio(audioEl);
});

const nativeStreamVideo = document.getElementById('native-stream-video');
if (nativeStreamVideo) {
  presenterEngine.attachNativeVideo(nativeStreamVideo);
}

const lipsyncStreamVideo = document.getElementById('lipsync-stream-video');
if (lipsyncStreamVideo) {
  presenterEngine.attachLipSyncVideo(lipsyncStreamVideo);
}
lipSyncClient.setMetaStorageDriver(videoCacheDB);
lipSyncClient.initMetaFromIndexedDB().then(() => {
  if (typeof updateLipSyncCacheStatusUI === 'function') {
    updateLipSyncCacheStatusUI();
  }
});

canvasRenderer.setPresenterEngine(presenterEngine);
if (activeProduct) {
  canvasRenderer.setProduct(activeProduct);
}

// Multi-Brand / Branch Dynamic Branding Helper
export function applyStudioBrand(brand) {
  const brandName = (brand && brand.trim()) ? brand.trim() : 'DinCox';
  setStudioBrandName(brandName);

  const isObs = window.location.search.includes('obs=true') || window.location.search.includes('overlay=true');
  const isTiktok = canvasRenderer && typeof canvasRenderer.isTiktokMode === 'function' && canvasRenderer.isTiktokMode();

  // 1. Update Document Title
  document.title = isTiktok
    ? `${brandName}${isObs ? ' (OBS Overlay)' : ''} - TikTok LIVE AI Studio`
    : `${brandName}${isObs ? ' (OBS Overlay)' : ''} - Shopee Live Studio & AI Streamer Generator`;

  // 2. Update Header Brand Badge
  const brandBadge = document.getElementById('app-brand-badge');
  if (brandBadge) {
    brandBadge.textContent = brandName.toUpperCase();
  }

  // 3. Update Sub-tag
  const brandSubtag = document.getElementById('app-brand-subtag');
  if (brandSubtag) {
    if (brandName.toLowerCase() === 'dincox') {
      brandSubtag.textContent = 'Giày Chuẩn EU - Giá Ưu Việt';
    } else if (brandName.toLowerCase() === 'dincox2') {
      brandSubtag.textContent = 'Live AI của Dincox';
    } else {
      brandSubtag.textContent = `${brandName} • Official Live Stream`;
    }
  }

  // 4. Update Auth Modal Elements
  const authLogoBadge = document.getElementById('auth-logo-badge');
  if (authLogoBadge) {
    authLogoBadge.textContent = brandName.toUpperCase();
  }
  const authGateTitle = document.getElementById('auth-gate-title');
  if (authGateTitle) {
    authGateTitle.textContent = `🔒 ${brandName} Live Studio Gate`;
  }
  const authFooterText = document.getElementById('auth-footer-text');
  if (authFooterText) {
    if (brandName.toLowerCase() === 'dincox') {
      authFooterText.textContent = 'Giày Chuẩn EU - Giá Ưu Việt © DinCox Shoes';
    } else {
      authFooterText.textContent = `Shopee Live Stream & AI Presenter © ${brandName}`;
    }
  }

  // 5. Update catalog section & loop labels
  const brandCatalogTitle = document.getElementById('brand-catalog-title');
  if (brandCatalogTitle) {
    brandCatalogTitle.textContent = brandName;
  }
  const brandLoopTitle = document.getElementById('brand-loop-title');
  if (brandLoopTitle) {
    brandLoopTitle.textContent = brandName;
  }

  // 6. Update canvas renderer
  if (canvasRenderer && typeof canvasRenderer.setBranchName === 'function') {
    canvasRenderer.setBranchName(brandName);
    if (typeof canvasRenderer.setBrandWatermark === 'function') {
      canvasRenderer.setBrandWatermark(brandName.toLowerCase() === 'dincox2' ? 'Live AI của Dincox' : '');
    }
  }

  // 7. Show/hide Dincox2 draggable header controls (hidden in TikTok mode so Shopee Dincox2 layout stays separate)
  const isDincox2 = brandName.toLowerCase() === 'dincox2';
  const dincox2Controls = document.getElementById('dincox2-header-pos-controls');
  if (dincox2Controls) {
    const isTiktok = canvasRenderer && typeof canvasRenderer.isTiktokMode === 'function' && canvasRenderer.isTiktokMode();
    dincox2Controls.classList.toggle('hidden', isTiktok || !isDincox2);
  }

  // 8. Temporarily hide Video Recording & Export UI for Dincox2
  document.getElementById('btn-start-record')?.classList.toggle('hidden', isDincox2);
  document.querySelector('.record-audio-options')?.classList.toggle('hidden', isDincox2);
  document.querySelector('.export-status-box')?.classList.toggle('hidden', isDincox2);
}

function isObsOverlayPage() {
  return window.location.search.includes('obs=true') || window.location.search.includes('overlay=true');
}

// Platform Mode Switcher ('shopee' default | 'tiktok' exclusively via beanh2211tiktok)
export function applyPlatformMode(mode, broadcast = true, persist = true) {
  const finalMode = mode === 'tiktok' ? 'tiktok' : 'shopee';
  const isTiktok = finalMode === 'tiktok';

  setStudioPlatformMode(finalMode);

  if (persist) {
    try {
      localStorage.setItem('dincox_studio_platform', finalMode);
      sessionStorage.setItem('dincox_studio_platform', finalMode);
    } catch (e) {}
  }

  if (canvasRenderer && typeof canvasRenderer.setPlatformMode === 'function') {
    canvasRenderer.setPlatformMode(finalMode);
  }

  const platformBadge = document.getElementById('app-platform-badge');
  if (platformBadge) {
    platformBadge.classList.toggle('hidden', !isTiktok);
  }
  const tiktokNotice = document.getElementById('tiktok-compliance-notice');
  if (tiktokNotice) {
    tiktokNotice.classList.toggle('hidden', !isTiktok);
  }

  // Ensure Dincox2 Shopee draggable controls stay hidden in TikTok mode
  const dincox2Controls = document.getElementById('dincox2-header-pos-controls');
  if (dincox2Controls) {
    const currentBrand = getStudioBrandName();
    dincox2Controls.classList.toggle('hidden', isTiktok || currentBrand.toLowerCase() !== 'dincox2');
  }

  const brandName = getStudioBrandName();
  const isObs = isObsOverlayPage();
  document.title = isTiktok
    ? `${brandName}${isObs ? ' (OBS Overlay)' : ''} - TikTok LIVE AI Studio`
    : `${brandName}${isObs ? ' (OBS Overlay)' : ''} - Shopee Live Studio & AI Streamer Generator`;

  // Regenerate active product script stages so "Shopee Live" -> "TikTok Live" automatically in TikTok mode
  if (typeof activeProduct !== 'undefined' && activeProduct) {
    currentScriptStages = generateScriptForProduct(activeProduct);
    if (document.getElementById('script-tabs')) renderScriptTabs();
    if (document.getElementById('timeline-steps')) renderTimelineSteps();
    if (document.getElementById('stage-script-text')) loadCurrentStageText();
  }

  if (isObs && typeof renderObsRemoteUI === 'function') {
    renderObsRemoteUI();
  }

  if (broadcast && studioSyncChannel) {
    studioSyncChannel.postMessage({ type: 'UPDATE_PLATFORM_MODE', mode: finalMode });
  }
}

export function getStudioStateSnapshot() {
  const perfMode = localStorage.getItem('dincox_performance_mode') || canvasRenderer.performanceMode || 'standard';
  const chkLoop = document.getElementById('chk-loop-all-products');
  const chkFlash = document.getElementById('chk-show-flash-sale');
  const chkSub = document.getElementById('chk-show-subtitles');
  const chkCard = document.getElementById('chk-show-product-card');
  const chkAdv = document.getElementById('chk-advanced-mode');
  const chkLip = document.getElementById('chk-use-lipsync-video');
  const flashInput = document.getElementById('flash-sale-title-input');

  return {
    platformMode: canvasRenderer.isTiktokMode() ? 'tiktok' : 'shopee',
    branch: getStudioBrandName(),
    performanceMode: perfMode,
    productId: activeProduct ? activeProduct.id : null,
    presenterId: activePresenter ? activePresenter.id : null,
    stageIdx: activeStageIdx,
    speechText: canvasRenderer.speechText || '',
    speechStage: canvasRenderer.speechStage || '',
    loopAllProducts: chkLoop ? chkLoop.checked : (localStorage.getItem('dincox_loop_all_products') !== 'false'),
    showProductCard: chkCard ? chkCard.checked : canvasRenderer.showProductCard,
    showSubtitles: chkSub ? chkSub.checked : canvasRenderer.showSubtitles,
    showFlashSale: chkFlash ? chkFlash.checked : canvasRenderer.showFlashSaleBanner,
    flashSaleTitle: flashInput ? flashInput.value : canvasRenderer.flashSaleTitle,
    advancedMode: chkAdv ? chkAdv.checked : document.body.classList.contains('advanced-mode'),
    useLipSyncVideo: chkLip ? chkLip.checked : lipSyncClient.useLipSyncVideo,
    preferredVoice: speechEngine.preferredVoice || 'auto',
    productCardPos: canvasRenderer.productCardPos ? { ...canvasRenderer.productCardPos } : null,
    storeHeaderPos: canvasRenderer.storeHeaderPos ? { ...canvasRenderer.storeHeaderPos } : null,
    isSequencePlaying
  };
}

export function buildObsOverlayUrl() {
  const state = getStudioStateSnapshot();
  const params = new URLSearchParams();
  params.set('obs', 'true');
  params.set('platform', state.platformMode);

  if (state.branch && state.branch !== 'DinCox') {
    params.set('brand', state.branch);
  }
  if (state.performanceMode && state.performanceMode !== 'standard') {
    params.set('perf', state.performanceMode);
  }
  params.set('card', state.showProductCard ? '1' : '0');
  params.set('sub', state.showSubtitles ? '1' : '0');
  params.set('flash', state.showFlashSale ? '1' : '0');
  if (state.flashSaleTitle && state.flashSaleTitle !== '🔥 GIÁ LIVE ƯU ĐÃI') {
    params.set('flashTitle', state.flashSaleTitle);
  }
  if (state.advancedMode) {
    params.set('adv', '1');
  }
  if (state.useLipSyncVideo === false) {
    params.set('lipsync', '0');
  }
  if (state.loopAllProducts === false) {
    params.set('loop', '0');
  }
  if (state.productId) {
    params.set('prod', String(state.productId));
  }
  if (state.presenterId) {
    params.set('mc', String(state.presenterId));
  }
  if (state.preferredVoice && state.preferredVoice !== 'auto') {
    params.set('voice', state.preferredVoice);
  }
  if (state.productCardPos && typeof state.productCardPos.x === 'number' && typeof state.productCardPos.y === 'number') {
    params.set('cardPos', `${Math.round(state.productCardPos.x)},${Math.round(state.productCardPos.y)}`);
  }
  if (
    state.platformMode !== 'tiktok' &&
    state.branch &&
    state.branch.toLowerCase() === 'dincox2' &&
    state.storeHeaderPos &&
    typeof state.storeHeaderPos.x === 'number' &&
    typeof state.storeHeaderPos.y === 'number'
  ) {
    params.set('headerPos', `${Math.round(state.storeHeaderPos.x)},${Math.round(state.storeHeaderPos.y)}`);
  }

  return `${window.location.origin}${window.location.pathname}?${params.toString()}`;
}

function parseObsUrlSnapshot() {
  const params = new URLSearchParams(window.location.search);
  const snapshot = {};

  const platformParam = params.get('platform');
  if (platformParam === 'tiktok' || platformParam === 'shopee') {
    snapshot.platformMode = platformParam;
  }
  const brandParam = params.get('brand');
  if (brandParam && brandParam.trim()) {
    snapshot.branch = brandParam.trim();
  }
  const perfParam = params.get('perf');
  if (perfParam === 'standard' || perfParam === 'eco' || perfParam === 'audio_only') {
    snapshot.performanceMode = perfParam;
  }
  if (params.has('card')) {
    snapshot.showProductCard = params.get('card') !== '0' && params.get('card') !== 'false';
  }
  if (params.has('sub')) {
    snapshot.showSubtitles = params.get('sub') !== '0' && params.get('sub') !== 'false';
  }
  if (params.has('flash')) {
    snapshot.showFlashSale = params.get('flash') === '1' || params.get('flash') === 'true';
  }
  if (params.has('flashTitle')) {
    snapshot.flashSaleTitle = params.get('flashTitle');
  }
  if (params.has('adv')) {
    snapshot.advancedMode = params.get('adv') === '1' || params.get('adv') === 'true';
  }
  if (params.has('lipsync')) {
    snapshot.useLipSyncVideo = params.get('lipsync') !== '0' && params.get('lipsync') !== 'false';
  }
  if (params.has('loop')) {
    snapshot.loopAllProducts = params.get('loop') !== '0' && params.get('loop') !== 'false';
  }
  if (params.has('prod')) {
    snapshot.productId = params.get('prod');
  }
  if (params.has('mc')) {
    snapshot.presenterId = params.get('mc');
  }
  if (params.has('voice')) {
    snapshot.preferredVoice = params.get('voice');
  }
  const parsePos = (raw) => {
    if (!raw) return null;
    const parts = raw.split(',').map(Number);
    if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      return { x: parts[0], y: parts[1] };
    }
    return null;
  };
  const cardPos = parsePos(params.get('cardPos'));
  if (cardPos) snapshot.productCardPos = cardPos;
  const headerPos = parsePos(params.get('headerPos'));
  if (headerPos) snapshot.storeHeaderPos = headerPos;

  return snapshot;
}

export function applyStudioStateSnapshot(state, { persist = false } = {}) {
  if (!state || typeof state !== 'object') return;

  if (state.branch) {
    applyStudioBrand(state.branch);
    restoreProductsCatalogFromLocalStorage();
    renderProductList();
  }

  if (state.platformMode === 'tiktok' || state.platformMode === 'shopee') {
    applyPlatformMode(state.platformMode, false, persist);
  }

  if (state.performanceMode) {
    applyPerformanceMode(state.performanceMode, false, persist);
  }

  if (typeof state.showProductCard === 'boolean') {
    canvasRenderer.setShowProductCard(state.showProductCard);
    const el = document.getElementById('chk-show-product-card');
    if (el) el.checked = state.showProductCard;
  }

  if (typeof state.showSubtitles === 'boolean') {
    canvasRenderer.setShowSubtitles(state.showSubtitles);
    const el = document.getElementById('chk-show-subtitles');
    if (el) el.checked = state.showSubtitles;
  }

  if (typeof state.showFlashSale === 'boolean') {
    canvasRenderer.setShowFlashSaleBanner(state.showFlashSale);
    const el = document.getElementById('chk-show-flash-sale');
    if (el) el.checked = state.showFlashSale;
  }

  if (typeof state.flashSaleTitle === 'string') {
    canvasRenderer.setFlashSaleTitle(state.flashSaleTitle);
    const el = document.getElementById('flash-sale-title-input');
    if (el) el.value = state.flashSaleTitle;
  }

  if (typeof state.advancedMode === 'boolean') {
    document.body.classList.toggle('advanced-mode', state.advancedMode);
    const el = document.getElementById('chk-advanced-mode');
    if (el) el.checked = state.advancedMode;
  }

  if (typeof state.loopAllProducts === 'boolean') {
    const el = document.getElementById('chk-loop-all-products');
    if (el) el.checked = state.loopAllProducts;
  }

  if (typeof state.useLipSyncVideo === 'boolean') {
    lipSyncClient.setUseLipSyncFlag(state.useLipSyncVideo);
    const el = document.getElementById('chk-use-lipsync-video');
    if (el) el.checked = state.useLipSyncVideo;
  }

  if (typeof state.preferredVoice === 'string' && state.preferredVoice) {
    speechEngine.setPreferredVoice(state.preferredVoice);
    const sel = document.getElementById('native-voice-select');
    if (sel) sel.value = state.preferredVoice;
  }

  if (state.presenterId) {
    const targetP = PRESENTERS.find(p => p.id === state.presenterId);
    if (targetP && (!activePresenter || activePresenter.id !== targetP.id)) {
      selectPresenter(targetP, false);
    }
  }

  if (state.productId && (!activeProduct || String(activeProduct.id) !== String(state.productId))) {
    const targetProd = DINCOX_PRODUCTS.find(p => String(p.id) === String(state.productId));
    if (targetProd) {
      selectProduct(targetProd, false);
    }
  }

  if (typeof state.stageIdx === 'number' && currentScriptStages && currentScriptStages[state.stageIdx]) {
    activeStageIdx = state.stageIdx;
    renderScriptTabs();
    renderTimelineSteps();
    loadCurrentStageText();
  }

  if (state.speechText) {
    canvasRenderer.setSpeechState(state.speechText, state.speechStage || '');
  }

  if (state.productCardPos && typeof state.productCardPos.x === 'number' && typeof state.productCardPos.y === 'number') {
    canvasRenderer.setProductCardPosition(state.productCardPos.x, state.productCardPos.y, persist);
  }
  if (state.storeHeaderPos && typeof state.storeHeaderPos.x === 'number' && typeof state.storeHeaderPos.y === 'number') {
    canvasRenderer.setStoreHeaderPosition(state.storeHeaderPos.x, state.storeHeaderPos.y, persist);
  }

  if (state.elevenLabsConfig && typeof state.elevenLabsConfig === 'object') {
    speechEngine.setElevenLabsConfig(state.elevenLabsConfig);
  }

  if (isObsOverlayPage()) {
    renderObsRemoteUI();
  }
}

// Listen for Remote Control Commands from Main Studio Tab
if (studioSyncChannel) {
  studioSyncChannel.onmessage = (event) => {
    const data = event.data;
    if (!data || !data.type) return;

    switch (data.type) {
      case 'UPDATE_BRANCH':
        if (data.branch) {
          applyStudioBrand(data.branch);
        }
        break;
      case 'PLAY_SEQUENCE':
        if (!isSequencePlaying) {
          playScriptSequence(false);
        }
        if (isObsOverlayPage()) renderObsRemoteUI();
        break;
      case 'STOP_SEQUENCE':
        voicePreparation?.abort();
        if (isSequencePlaying) {
          playScriptSequence(false);
        }
        if (isObsOverlayPage()) renderObsRemoteUI();
        break;
      case 'RELOAD_CATALOG':
        restoreProductsCatalogFromLocalStorage();
        renderProductList();
        if (isObsOverlayPage()) renderObsRemoteUI();
        break;
      case 'SELECT_PRODUCT':
        if (data.productId) {
          // Always restore catalog from localStorage on OBS tab so product list is up to date
          restoreProductsCatalogFromLocalStorage();

          const isAdvancedObs = !!(data.isAdvanced || localStorage.getItem('dincox_advanced_mode') === 'true');
          const target = DINCOX_PRODUCTS.find(p => p.id === data.productId);
          if (target) {
            activeProduct = target;
            currentScriptStages = generateScriptForProduct(activeProduct);
            activeStageIdx = 0;
            canvasRenderer.setProduct(activeProduct);
            renderProductList();
            renderScriptTabs();
            renderTimelineSteps();
            loadCurrentStageText();
            if (isObsOverlayPage()) renderObsRemoteUI();
          }

          const videoUrlToUse = (target && target.videoUrl) ? target.videoUrl : data.productVideoUrl;

          if (videoUrlToUse) {
            if (videoUrlToUse.startsWith('idb:')) {
              const key = videoUrlToUse.replace('idb:', '');
              loadVideoFromCache(key, presenterEngine).then(loaded => {
                if (!loaded) {
                  loadDefaultMcVideo(presenterEngine).then(ok => {
                    if (!ok) presenterEngine.setPresenter(activePresenter);
                  });
                }
              });
            } else {
              presenterEngine.loadVideoSource(videoUrlToUse);
            }
          } else {
            loadDefaultMcVideo(presenterEngine).then(ok => {
              if (!ok) presenterEngine.setPresenter(activePresenter);
            });
          }
        }
        break;
      case 'SELECT_PRESENTER':
        if (data.presenterId) {
          const targetP = PRESENTERS.find(p => p.id === data.presenterId);
          if (targetP && (!activePresenter || activePresenter.id !== targetP.id)) {
            selectPresenter(targetP, false);
          }
        }
        break;
      case 'SET_VOICE':
        if (data.voice) {
          speechEngine.setPreferredVoice(data.voice);
          const sel = document.getElementById('native-voice-select');
          if (sel) sel.value = data.voice;
        }
        break;
      case 'TOGGLE_SETTING':
        if (data.key === 'showFlashSale') {
          canvasRenderer.setShowFlashSaleBanner(data.value);
          const el = document.getElementById('chk-show-flash-sale');
          if (el) el.checked = data.value;
        } else if (data.key === 'showSubtitles') {
          canvasRenderer.setShowSubtitles(data.value);
          const el = document.getElementById('chk-show-subtitles');
          if (el) el.checked = data.value;
        } else if (data.key === 'showProductCard') {
          canvasRenderer.setShowProductCard(data.value);
          const el = document.getElementById('chk-show-product-card');
          if (el) el.checked = data.value;
        } else if (data.key === 'flashSaleTitle') {
          canvasRenderer.setFlashSaleTitle(data.value);
          const el = document.getElementById('flash-sale-title-input');
          if (el) el.value = data.value;
        } else if (data.key === 'advancedMode') {
          const isEnabled = !!data.value;
          document.body.classList.toggle('advanced-mode', isEnabled);
          const el = document.getElementById('chk-advanced-mode');
          if (el) el.checked = isEnabled;
          if (activeProduct) selectProduct(activeProduct, false);
        } else if (data.key === 'useLipSyncVideo') {
          lipSyncClient.setUseLipSyncFlag(!!data.value);
          const el = document.getElementById('chk-use-lipsync-video');
          if (el) el.checked = !!data.value;
        } else if (data.key === 'loopAllProducts') {
          const el = document.getElementById('chk-loop-all-products');
          if (el) el.checked = !!data.value;
        }
        break;
      case 'UPDATE_SCRIPT_TEXT':
        if (data.productId && data.text !== undefined && currentScriptStages[data.stageIdx]) {
          currentScriptStages[data.stageIdx].text = data.text;
          const inputEl = document.getElementById('script-text-input');
          if (inputEl && activeStageIdx === data.stageIdx) {
            inputEl.value = data.text;
          }
          canvasRenderer.setSpeechState(data.text, currentScriptStages[data.stageIdx].stage);
        }
        break;
      case 'LOAD_CUSTOM_VIDEO':
        if (data.dataUrl) {
          presenterEngine.loadVideoSource(data.dataUrl);
        }
        break;
      case 'RELOAD_DEFAULT_VIDEO':
        // OBS tab reloads default video from shared IndexedDB (no large data transfer)
        loadDefaultMcVideo(presenterEngine).then(ok => {
          if (!ok) presenterEngine.setPresenter(activePresenter);
        });
        break;
      case 'SPEAK_LIVE_REPLY':
        if (data.text) {
          speakLiveReply(data.text, false);
        }
        break;
      case 'RELOAD_PRESENTERS':
        restoreCustomPresenterAvatars();
        renderPresenterList();
        if (data.presenterId && activePresenter && activePresenter.id === data.presenterId) {
          const updatedP = PRESENTERS.find(p => p.id === data.presenterId);
          if (updatedP) {
            activePresenter = updatedP;
            presenterEngine.setPresenter(activePresenter);
          }
        }
        break;
      case 'RELOAD_QUICK_REPLIES':
        renderQuickReplyChips();
        renderObsRemoteUI();
        break;
      case 'UPDATE_PERFORMANCE_MODE':
        if (data.mode) {
          applyPerformanceMode(data.mode, false);
        }
        break;
      case 'UPDATE_STORE_HEADER_POS':
        if (data.pos && typeof data.pos.x === 'number' && typeof data.pos.y === 'number') {
          canvasRenderer.setStoreHeaderPosition(data.pos.x, data.pos.y, false);
        } else {
          canvasRenderer.resetStoreHeaderPosition(false);
        }
        break;
      case 'UPDATE_PRODUCT_CARD_POS':
        if (data.pos && typeof data.pos.x === 'number' && typeof data.pos.y === 'number') {
          canvasRenderer.setProductCardPosition(data.pos.x, data.pos.y, false);
        } else {
          canvasRenderer.resetProductCardPosition(false);
        }
        break;
      case 'UPDATE_PLATFORM_MODE':
        if (data.mode) {
          applyPlatformMode(data.mode, false, !isObsOverlayPage());
        }
        break;
      case 'UPDATE_ELEVENLABS_CONFIG':
        if (data.config && typeof data.config === 'object') {
          speechEngine.setElevenLabsConfig(data.config);
        }
        break;
      case 'REQUEST_STUDIO_STATE':
        if (!isObsOverlayPage() && studioSyncChannel) {
          studioSyncChannel.postMessage({
            type: 'SYNC_STUDIO_STATE',
            state: getStudioStateSnapshot()
          });
        }
        break;
      case 'SYNC_STUDIO_STATE':
        if (isObsOverlayPage() && data.state) {
          applyStudioStateSnapshot(data.state, { persist: false });
        }
        break;
      case 'RELOAD_LIPSYNC_META':
        lipSyncClient.reloadMetaMap();
        updateLipSyncCacheStatusUI();
        break;
      case 'PLAY_LIPSYNC_STAGE':
        if (data.productId !== undefined && typeof data.stageIdx === 'number') {
          tryPlayStageLipSync(data.productId, data.stageIdx, data.text || '', data.stageName || '', null, false);
        }
        break;
      case 'STOP_LIPSYNC_STAGE':
        presenterEngine.stopLipSyncClip(false);
        break;
    }
  };
}

// Global Performance & CPU Optimizer Mode Handler (Standard 1080p vs Eco 720p vs Audio-Only)
export function applyPerformanceMode(mode, broadcast = true, persist = true) {
  const isAudioOnly = mode === 'audio_only';
  const isEco = mode === 'eco';
  const isStandard = !isEco && !isAudioOnly;
  const finalMode = isAudioOnly ? 'audio_only' : (isEco ? 'eco' : 'standard');

  if (persist) {
    try {
      localStorage.setItem('dincox_performance_mode', finalMode);
      localStorage.setItem('dincox_audio_only_mode', isAudioOnly ? 'true' : 'false');
    } catch (e) {}
  }

  // Update presenterEngine audio-only state
  if (presenterEngine && typeof presenterEngine.setAudioOnlyMode === 'function') {
    presenterEngine.setAudioOnlyMode(isAudioOnly);
  }

  // Toggle CSS class on html & body (disables heavy backdrop blur & intensive shadows on low-spec PCs)
  document.documentElement.classList.toggle('eco-mode', isEco);
  document.documentElement.classList.toggle('audio-only-mode', isAudioOnly);
  document.documentElement.classList.toggle('standard-mode', isStandard);
  document.body.classList.toggle('eco-mode', isEco);
  document.body.classList.toggle('audio-only-mode', isAudioOnly);
  document.body.classList.toggle('standard-mode', isStandard);

  // In Standard Mode: render video directly to canvas buffer (forceCanvasBlit = true)
  // so OBS Window Capture never turns black when Edge is covered by another window!
  // In Eco Mode: use Zero-Copy layering with transparent canvas for low CPU.
  canvasRenderer.forceCanvasBlit = isStandard;

  // Update canvas resolution in renderer (Standard: 1080p, Eco/AudioOnly: 720p)
  canvasRenderer.setPerformanceMode(finalMode);

  // Update Preview Panel checkboxes
  const chkEco = document.getElementById('chk-eco-mode');
  if (chkEco) chkEco.checked = isEco && !isAudioOnly;

  const chkAudioOnly = document.getElementById('chk-audio-only-mode');
  if (chkAudioOnly) chkAudioOnly.checked = isAudioOnly;

  // Update Login Modal select
  const selectAuthPerf = document.getElementById('auth-perf-mode-select');
  if (selectAuthPerf) selectAuthPerf.value = finalMode;

  // Update Resolution text in canvas header
  const resText = document.getElementById('canvas-resolution');
  if (resText) {
    if (isAudioOnly) {
      resText.innerText = '720 x 1280 (Audio Only • CPU ~0%)';
    } else if (isEco) {
      resText.innerText = '720 x 1280 (Eco 30FPS)';
    } else {
      resText.innerText = '1080 x 1920 (30FPS)';
    }
  }

  // Update Header Quick Button text & styling
  const btnPerfToggle = document.getElementById('btn-toggle-perf-mode');
  const badgeText = document.getElementById('app-perf-badge-text');
  if (badgeText) {
    if (isAudioOnly) {
      badgeText.innerHTML = '🎧 Audio Only (CPU ~0%)';
    } else if (isEco) {
      badgeText.innerHTML = '🌱 Eco Mode (720p 30fps)';
    } else {
      badgeText.innerHTML = '⚡ Standard (1080p)';
    }
  }
  if (btnPerfToggle) {
    if (isAudioOnly) {
      btnPerfToggle.style.borderColor = '#38bdf8';
      btnPerfToggle.style.color = '#38bdf8';
      btnPerfToggle.style.background = 'rgba(14, 165, 233, 0.15)';
    } else if (isEco) {
      btnPerfToggle.style.borderColor = '#10b981';
      btnPerfToggle.style.color = '#34d399';
      btnPerfToggle.style.background = 'rgba(16, 185, 129, 0.15)';
    } else {
      btnPerfToggle.style.borderColor = 'rgba(255,255,255,0.2)';
      btnPerfToggle.style.color = '#cbd5e1';
      btnPerfToggle.style.background = 'transparent';
    }
  }

  // Broadcast to other tabs (OBS overlay tab)
  if (broadcast && studioSyncChannel) {
    studioSyncChannel.postMessage({ type: 'UPDATE_PERFORMANCE_MODE', mode: finalMode });
  }
}

// Animation Loop (Standardized 30 FPS Live Broadcast to reduce CPU workload by 50%+)
let lastRenderTime = 0;
const TARGET_FPS = 30; // 30 FPS Shopee Live standard broadcasting rate
const FRAME_INTERVAL = 1000 / TARGET_FPS;
let bgRenderInterval = null;

function renderCanvasFrame(now) {
  const elapsed = now - lastRenderTime;
  if (elapsed < FRAME_INTERVAL) return;
  lastRenderTime = now - (elapsed % FRAME_INTERVAL);

  const delta = (elapsed || 33.3) / 1000;

  try {
    presenterEngine.update(speechEngine.simulatedVolume);
    canvasRenderer.update(delta);
    canvasRenderer.render(now);
  } catch (err) {
    console.error("Canvas render loop error:", err);
  }
}

function animate(time) {
  requestAnimationFrame(animate);
  renderCanvasFrame(time);
}

// Background Tab Keep-Alive: When the tab is in the background or minimized, browsers
// freeze or throttle requestAnimationFrame to 0-1 FPS. If recording or sequence playback is active,
// this fallback interval ensures the canvas keeps redrawing at 30 FPS so canvas.captureStream()
// continuously feeds frames to MediaRecorder without freezing or producing a truncated video.
function startBackgroundRenderLoop() {
  if (!bgRenderInterval) {
    bgRenderInterval = setInterval(() => {
      renderCanvasFrame(performance.now());
    }, FRAME_INTERVAL);
  }
}

function stopBackgroundRenderLoop() {
  if (bgRenderInterval) {
    clearInterval(bgRenderInterval);
    bgRenderInterval = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if ((videoExporter && videoExporter.isRecording) || isSequencePlaying) {
      startBackgroundRenderLoop();
    }
  } else {
    stopBackgroundRenderLoop();
  }
});

// UI Renderers
function renderProductList() {
  const container = document.getElementById('product-selector');
  const current = DINCOX_PRODUCTS.find(product => product.id === activeProduct?.id);
  document.getElementById('catalog-count').textContent = DINCOX_PRODUCTS.length;
  document.getElementById('catalog-current').hidden = !current;
  const name = document.getElementById('catalog-current-name');
  name.textContent = name.title = current?.name || '';
  // Skip building hundreds of cards while the catalog is closed.
  if (!document.getElementById('catalog-list').open) return;

  if (!DINCOX_PRODUCTS || DINCOX_PRODUCTS.length === 0) {
    container.innerHTML = `
      <div class="empty-product-box">
        <p>🧹 Danh sách sản phẩm hiện đang trống.</p>
        <span class="sub-hint">Bấm nút Import từ dincox.com / Shopee Mall hoặc bấm "+ Nhập / Thêm Danh Sách Giày Mới" bên dưới để thêm sản phẩm thủ công.</span>
      </div>
    `;
    return;
  }

  container.innerHTML = DINCOX_PRODUCTS.map((prod, idx) => {
    const hasSale = typeof prod.salePrice === 'number' && !isNaN(prod.salePrice) && prod.salePrice > 0;
    const hasOrig = typeof prod.originalPrice === 'number' && !isNaN(prod.originalPrice) && prod.originalPrice > 0;

    return `
    <div class="product-item-card ${activeProduct && prod.id === activeProduct.id ? 'active' : ''} ${prod.enabled === false ? 'disabled' : ''}" data-id="${prod.id}">
      <input type="checkbox" class="prod-checkbox" data-id="${prod.id}" ${prod.enabled !== false ? 'checked' : ''} title="Bật/Tắt mẫu này khi lặp kịch bản">
      ${prod.image && typeof prod.image === 'string' && prod.image.trim() 
        ? `<img src="${prod.image}" alt="${prod.name}" class="product-thumb">` 
        : `<div class="product-thumb no-img-thumb" style="display:flex; align-items:center; justify-content:center; background:rgba(255,255,255,0.08); border-radius:8px; font-size:22px;" title="Sản phẩm không hình ảnh">👟</div>`}
      <div class="product-info flex-1">
        <h3>${prod.name} ${prod.videoUrl ? `<span class="badge-video-tag" title="Sản phẩm đã gán Video MC MP4 riêng (Lưu vĩnh viễn trong máy)">🎥 Video MC</span>` : ''}</h3>
        <div class="product-prices">
          ${hasSale ? `<span class="sale-price">${new Intl.NumberFormat('vi-VN').format(prod.salePrice)}đ</span>` : ''}
          ${hasOrig ? `<span class="orig-price">${new Intl.NumberFormat('vi-VN').format(prod.originalPrice)}đ</span>` : ''}
        </div>
      </div>
      <button class="btn-edit-prod" data-id="${prod.id}" title="Chỉnh sửa giá & thông tin">✏️ Sửa</button>
      <div class="prod-reorder-btns">
        <button class="btn-move-prod" data-id="${prod.id}" data-dir="up" ${idx === 0 ? 'disabled' : ''} title="Di chuyển lên">▲</button>
        <button class="btn-move-prod" data-id="${prod.id}" data-dir="down" ${idx === DINCOX_PRODUCTS.length - 1 ? 'disabled' : ''} title="Di chuyển xuống">▼</button>
      </div>
    </div>
  `;
  }).join('');

  // Select Product click
  container.querySelectorAll('.product-item-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.classList.contains('prod-checkbox') || e.target.classList.contains('btn-edit-prod') || e.target.classList.contains('btn-move-prod')) return;
      const id = card.dataset.id;
      const found = DINCOX_PRODUCTS.find(p => p.id === id);
      if (found) {
        selectProduct(found);
      }
    });
  });

  // Enable/Disable Checkbox toggle
  container.querySelectorAll('.prod-checkbox').forEach(chk => {
    chk.addEventListener('change', (e) => {
      e.stopPropagation();
      const id = chk.dataset.id;
      toggleProductEnabled(id, chk.checked);
      renderProductList();
    });
  });

  // Edit Product button
  container.querySelectorAll('.btn-edit-prod').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      openEditModal(id);
    });
  });

  // Move Product Up/Down buttons
  container.querySelectorAll('.btn-move-prod').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      const dir = btn.dataset.dir;
      if (moveProductInCatalog(id, dir)) {
        renderProductList();
      }
    });
  });
}

function selectProduct(product, broadcast = true) {
  activeProduct = product;
  if (!isObsOverlayPage() && product && product.id && typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem('dincox_selected_product_id', String(product.id));
    } catch (e) {}
  }
  currentScriptStages = generateScriptForProduct(activeProduct);
  activeStageIdx = 0;

  // Unconditional Product Video Load: If product has a custom MC video assigned, load and play it!
  if (activeProduct && activeProduct.videoUrl) {
    if (activeProduct.videoUrl.startsWith('idb:')) {
      const key = activeProduct.videoUrl.replace('idb:', '');
      loadVideoFromCache(key, presenterEngine).then(loaded => {
        if (!loaded) {
          loadDefaultMcVideo(presenterEngine).then(ok => {
            if (!ok) presenterEngine.setPresenter(activePresenter);
          });
        }
      });
    } else {
      presenterEngine.loadVideoSource(activeProduct.videoUrl);
    }
  } else {
    // Fallback to default MC video via unified helper
    loadDefaultMcVideo(presenterEngine).then(ok => {
      if (!ok) presenterEngine.setPresenter(activePresenter);
    });
  }

  canvasRenderer.setProduct(activeProduct);
  scheduleVieNeuOpening?.();
  renderProductList();
  renderScriptTabs();
  renderTimelineSteps();
  loadCurrentStageText();
  updateLipSyncCacheStatusUI();

  if (broadcast && studioSyncChannel) {
    // Broadcast product selection and lightweight video reference key
    studioSyncChannel.postMessage({ 
      type: 'SELECT_PRODUCT', 
      productId: product.id,
      hasProductVideo: !!product.videoUrl,
      productVideoUrl: product.videoUrl || null,
      isAdvanced: true
    });
  }
}

function selectPresenter(presenter, broadcast = true) {
  activePresenter = presenter;
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('dincox_selected_presenter_id', presenter.id);
  }
  presenterEngine.setPresenter(activePresenter);
  renderPresenterList();
  if (typeof populateVoiceSelector === 'function') {
    populateVoiceSelector();
  }

  if (broadcast && studioSyncChannel) {
    studioSyncChannel.postMessage({ type: 'SELECT_PRESENTER', presenterId: presenter.id });
  }
}

function renderPresenterList() {
  const container = document.getElementById('presenter-selector');
  if (!container) return;
  container.innerHTML = PRESENTERS.map(p => {
    const isCustom = !!localStorage.getItem(`dincox_custom_avatar_${p.id}`);
    return `
    <div class="presenter-card ${p.id === activePresenter.id ? 'active' : ''}" data-id="${p.id}">
      <div class="presenter-avatar-wrapper">
        <img src="${p.avatar}" alt="${p.name}" class="presenter-avatar">
        ${isCustom ? `<span class="custom-avatar-badge" title="Ảnh tùy chỉnh">Custom</span>` : ''}
      </div>
      <div class="presenter-name">${p.name}</div>
      <div class="presenter-actions">
        <button class="btn-change-avatar" data-id="${p.id}" title="Đổi ảnh đại diện cho ${p.name}">📷 Đổi ảnh</button>
        ${isCustom ? `<button class="btn-reset-avatar" data-id="${p.id}" title="Khôi phục ảnh mặc định">🔄 Mặc định</button>` : ''}
      </div>
    </div>
  `;
  }).join('');

  container.querySelectorAll('.presenter-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.classList.contains('btn-change-avatar') || e.target.classList.contains('btn-reset-avatar')) return;
      const id = card.dataset.id;
      const found = PRESENTERS.find(p => p.id === id);
      if (found) {
        selectPresenter(found);
      }
    });
  });

  container.querySelectorAll('.btn-change-avatar').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      triggerPresenterAvatarUpload(id);
    });
  });

  container.querySelectorAll('.btn-reset-avatar').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      resetPresenterAvatar(id);
    });
  });
}

export function populateVoiceSelector() {
  const select = document.getElementById('native-voice-select');
  const badge = document.getElementById('voice-detection-badge');
  if (!select) return;

  const voices = speechEngine.getAvailableVoices();
  const savedVoice = (typeof localStorage !== 'undefined') ? (localStorage.getItem('dincox_preferred_voice') || 'auto') : 'auto';

  // Lọc các giọng Tiếng Việt
  const viVoices = voices.filter(v => {
    const l = (v.lang || '').toLowerCase();
    const n = (v.name || '').toLowerCase();
    return l.startsWith('vi') || l.includes('-vi') || l.includes('_vi') || 
           n.includes('vietnam') || n.includes('tiếng việt') || 
           n.includes('hoai') || n.includes('namminh');
  });

  const hasEdgeNatural = viVoices.some(v => v.name.toLowerCase().includes('natural') || v.name.toLowerCase().includes('online'));

  if (badge) {
    if (viVoices.length > 0) {
      badge.innerText = hasEdgeNatural ? '✨ Edge Natural AI' : `✅ ${viVoices.length} giọng VN`;
      badge.style.color = '#10b981';
    } else {
      badge.innerText = '⚠️ Chưa có giọng VN';
      badge.style.color = '#ef4444';
    }
  }

  const defaultGenderLabel = (activePresenter && activePresenter.gender === 'male') ? 'MC Nam ➔ Nam Minh' : 'MC Nữ ➔ Hoài My';
  let html = `<option value="auto" ${savedVoice === 'auto' ? 'selected' : ''}>🎯 Tự động theo MC (${defaultGenderLabel})</option>`;

  if (viVoices.length > 0) {
    html += `<optgroup label="🇻🇳 Giọng Đọc Tiếng Việt">`;
    viVoices.forEach(v => {
      const isSelected = savedVoice === v.name ? 'selected' : '';
      const isFemale = v.name.toLowerCase().includes('hoai') || v.name.toLowerCase().includes('my') || v.name.toLowerCase().includes('an');
      const icon = isFemale ? '👩 [Nữ]' : '👨 [Nam]';
      html += `<option value="${v.name}" ${isSelected}>${icon} ${v.name}</option>`;
    });
    html += `</optgroup>`;
  }

  // Các giọng khác của máy tính
  if (voices.length > viVoices.length) {
    html += `<optgroup label="🌐 Giọng Khác Của Hệ Thống / Tiếng Anh">`;
    voices.filter(v => !viVoices.includes(v)).slice(0, 15).forEach(v => {
      const isSelected = savedVoice === v.name ? 'selected' : '';
      html += `<option value="${v.name}" ${isSelected}>${v.name} (${v.lang})</option>`;
    });
    html += `</optgroup>`;
  }

  select.innerHTML = html;
}

function triggerPresenterAvatarUpload(presenterId) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.onchange = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      const dataUrl = evt.target.result;
      saveCustomPresenterAvatar(presenterId, dataUrl);
    };
    reader.readAsDataURL(file);
  };
  input.click();
}

function saveCustomPresenterAvatar(presenterId, dataUrl) {
  try {
    localStorage.setItem(`dincox_custom_avatar_${presenterId}`, dataUrl);
  } catch (e) {
    console.warn("Could not save custom presenter avatar to localStorage:", e);
  }
  const presenter = PRESENTERS.find(p => p.id === presenterId);
  if (presenter) {
    presenter.avatar = dataUrl;
    if (activePresenter && activePresenter.id === presenterId) {
      activePresenter = presenter;
      presenterEngine.setPresenter(presenter);
    }
  }
  renderPresenterList();

  if (studioSyncChannel) {
    studioSyncChannel.postMessage({
      type: 'RELOAD_PRESENTERS',
      presenterId: presenterId,
      dataUrl: dataUrl
    });
  }
}

function resetPresenterAvatar(presenterId) {
  try {
    localStorage.removeItem(`dincox_custom_avatar_${presenterId}`);
  } catch (e) {
    console.warn("Could not remove custom presenter avatar from localStorage:", e);
  }
  const presenter = PRESENTERS.find(p => p.id === presenterId);
  const defaultAvatar = DEFAULT_PRESENTER_AVATARS[presenterId];
  if (presenter && defaultAvatar) {
    presenter.avatar = defaultAvatar;
    if (activePresenter && activePresenter.id === presenterId) {
      activePresenter = presenter;
      presenterEngine.setPresenter(presenter);
    }
  }
  renderPresenterList();

  if (studioSyncChannel) {
    studioSyncChannel.postMessage({
      type: 'RELOAD_PRESENTERS',
      presenterId: presenterId,
      dataUrl: defaultAvatar
    });
  }
}

function renderScriptTabs() {
  const container = document.getElementById('script-stage-tabs');
  container.innerHTML = currentScriptStages.map((st, idx) => `
    <button class="stage-tab ${idx === activeStageIdx ? 'active' : ''}" data-idx="${idx}">
      ${idx + 1}. ${st.stage}
    </button>
  `).join('');

  container.querySelectorAll('.stage-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      activeStageIdx = parseInt(tab.dataset.idx, 10);
      renderScriptTabs();
      renderTimelineSteps();
      loadCurrentStageText();
    });
  });
}

function renderTimelineSteps() {
  const container = document.getElementById('timeline-stepper');
  container.innerHTML = currentScriptStages.map((st, idx) => `
    <div class="step-item ${idx === activeStageIdx ? 'active' : ''}">
      <div class="step-num">${idx + 1}</div>
      <div class="step-details">
        <strong>${st.stage}</strong>
        <p>${st.text.substring(0, 45)}...</p>
      </div>
    </div>
  `).join('');
}

function loadCurrentStageText() {
  const txtArea = document.getElementById('script-text-input');
  if (currentScriptStages[activeStageIdx]) {
    txtArea.value = currentScriptStages[activeStageIdx].text;
    canvasRenderer.setSpeechState(currentScriptStages[activeStageIdx].text, currentScriptStages[activeStageIdx].stage);
  }
}

// Edit Modal Functions
let currentEditProductVideoUrl = null;
let currentEditProductVideoBlob = null;  // Blob for IndexedDB storage

function openEditModal(productId) {
  const prod = DINCOX_PRODUCTS.find(p => p.id === productId);
  if (!prod) return;

  currentEditProductVideoUrl = null;
  const fileInput = document.getElementById('edit-prod-video-file');
  if (fileInput) fileInput.value = '';

  document.getElementById('edit-prod-id').value = prod.id;
  document.getElementById('edit-prod-name').value = prod.name;
  document.getElementById('edit-orig-price').value = (prod.originalPrice && !isNaN(prod.originalPrice) && prod.originalPrice > 0) ? prod.originalPrice : '';
  document.getElementById('edit-sale-price').value = (prod.salePrice && !isNaN(prod.salePrice) && prod.salePrice > 0) ? prod.salePrice : '';
  document.getElementById('edit-stock-count').value = prod.stockCount || 10;
  document.getElementById('edit-feature').value = (prod.features && prod.features[0]) ? prod.features[0] : '';

  const statusEl = document.getElementById('edit-prod-video-status');
  if (statusEl) {
    if (prod.videoUrl) {
      statusEl.innerText = '✅ Sản phẩm đã có Video MP4 MC riêng';
      statusEl.style.color = '#10b981';
    } else {
      statusEl.innerText = '⚪ Chưa nạp Video MC riêng (Dùng Video/Avatar mặc định)';
      statusEl.style.color = '#9ca3af';
    }
  }

  document.getElementById('edit-modal-backdrop').classList.remove('hidden');
}

function closeEditModal() {
  document.getElementById('edit-modal-backdrop').classList.add('hidden');
}

function saveEditModal() {
  const id = document.getElementById('edit-prod-id').value;
  const name = document.getElementById('edit-prod-name').value;
  const origVal = document.getElementById('edit-orig-price').value.trim();
  const saleVal = document.getElementById('edit-sale-price').value.trim();

  const origParsed = parseInt(origVal, 10);
  const saleParsed = parseInt(saleVal, 10);

  const orig = (!isNaN(origParsed) && origParsed > 0) ? origParsed : 0;
  const sale = (!isNaN(saleParsed) && saleParsed > 0) ? saleParsed : 0;
  const stock = parseInt(document.getElementById('edit-stock-count').value, 10) || 10;
  const feature = document.getElementById('edit-feature').value;

  const updateData = {
    name,
    originalPrice: orig,
    salePrice: sale,
    stockCount: stock,
    features: [feature, 'Công nghệ đế cao su lưu hóa (Vulcanized) chống trượt', 'Bảo hành 12 tháng chính hãng Shopee Mall']
  };

  if (currentEditProductVideoBlob) {
    const prodId = id;
    const key = `product_video_${prodId}`;
    updateData.videoUrl = `idb:${key}`;
    const blobToSave = currentEditProductVideoBlob;
    currentEditProductVideoBlob = null;
    currentEditProductVideoUrl = null;

    videoCacheDB.set(key, blobToSave).then(() => {
      studioSyncChannel?.postMessage({ type: 'RELOAD_CATALOG' });
    });
  } else if (currentEditProductVideoUrl) {
    updateData.videoUrl = currentEditProductVideoUrl;
    currentEditProductVideoUrl = null;
  }

  const updated = updateProductInCatalog(id, updateData);

  if (updated && activeProduct.id === id) {
    selectProduct(updated);
  } else {
    renderProductList();
  }

  closeEditModal();
}

// Default Quick Replies Data
const DEFAULT_QUICK_REPLIES = [
  { id: 'qr_1', label: '👟 Đủ size nha bạn', text: 'Dạ mẫu này bên em đang sẵn đủ size nha bạn ơi, bạn bấm giỏ hàng góc dưới chọn ngay nhé!' },
  { id: 'qr_2', label: '🔥 Mã giảm 50K', text: 'Dạ shop đang áp mã giảm 50K cực xịn trên live, bạn tranh thủ chốt đơn ngay kẻo hết mã ạ!' },
  { id: 'qr_3', label: '🛡️ Bảo hành 12T', text: 'Dạ sản phẩm chính hãng DinCox bảo hành 12 tháng, miễn phí đổi trả nếu không vừa size ạ!' },
  { id: 'qr_4', label: '🛒 Hướng dẫn giỏ hàng', text: 'Dạ bạn bấm vào biểu tượng giỏ hàng góc dưới bên trái màn hình để xem và chọn quà tặng nha!' }
];

function getQuickReplies() {
  try {
    const saved = localStorage.getItem('dincox_quick_replies');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (err) {
    console.warn("Could not parse saved quick replies", err);
  }
  return DEFAULT_QUICK_REPLIES;
}

function saveQuickReplies(list) {
  try {
    localStorage.setItem('dincox_quick_replies', JSON.stringify(list));
  } catch (err) {
    console.warn("Could not save quick replies to localStorage", err);
  }
  renderQuickReplyChips();
  renderObsRemoteUI();
  if (studioSyncChannel) {
    studioSyncChannel.postMessage({ type: 'RELOAD_QUICK_REPLIES' });
  }
}

function renderQuickReplyChips() {
  const container = document.getElementById('quick-chips-container');
  if (!container) return;

  const replies = getQuickReplies();
  container.innerHTML = replies.map(qr => `
    <button type="button" class="btn-quick-chip" data-id="${qr.id}" data-text="${qr.text.replace(/"/g, '&quot;')}">
      ${qr.label}
    </button>
  `).join('');

  container.querySelectorAll('.btn-quick-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const text = chip.dataset.text;
      const liveReplyInput = document.getElementById('live-reply-input');
      if (liveReplyInput) {
        liveReplyInput.value = text;
      }
      speakLiveReply(text);
    });
  });
}

let editingQuickReplies = [];

function openQuickReplyModal() {
  editingQuickReplies = JSON.parse(JSON.stringify(getQuickReplies()));
  renderQuickReplyEditList();
  document.getElementById('quick-reply-modal-backdrop')?.classList.remove('hidden');
}

function closeQuickReplyModal() {
  document.getElementById('quick-reply-modal-backdrop')?.classList.add('hidden');
}

function renderQuickReplyEditList() {
  const listEl = document.getElementById('quick-reply-edit-list');
  if (!listEl) return;

  listEl.innerHTML = editingQuickReplies.map((item, idx) => `
    <div class="qr-edit-card" style="background: rgba(0,0,0,0.35); border: 1px solid var(--border-color); border-radius: 8px; padding: 10px;" data-idx="${idx}">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
        <span style="font-size: 12px; font-weight: 700; color: #ff7a45;">Mẫu ${idx + 1}</span>
        ${editingQuickReplies.length > 1 ? `<button type="button" class="btn-remove-qr btn-icon" data-idx="${idx}" style="font-size: 16px; color: #ff4d4f; padding: 0 4px; line-height: 1;" title="Xóa mẫu này">&times;</button>` : ''}
      </div>
      <div class="form-group" style="margin-bottom: 6px;">
        <label style="font-size: 11px; color: var(--text-muted);">Tên nút bấm (Nút hiển thị ngắn)</label>
        <input type="text" class="input-field input-xs qr-edit-label" value="${item.label.replace(/"/g, '&quot;')}" placeholder="Ví dụ: 👟 Đủ size nha bạn">
      </div>
      <div class="form-group" style="margin-bottom: 0;">
        <label style="font-size: 11px; color: var(--text-muted);">Nội dung phát biểu chi tiết của MC AI</label>
        <textarea class="input-field input-xs qr-edit-text" rows="2" placeholder="Nội dung MC sẽ phát khi bấm nút...">${item.text}</textarea>
      </div>
    </div>
  `).join('');

  // Bind remove item buttons
  listEl.querySelectorAll('.btn-remove-qr').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.idx, 10);
      editingQuickReplies.splice(idx, 1);
      renderQuickReplyEditList();
    });
  });

  // Bind input listeners to update memory array
  listEl.querySelectorAll('.qr-edit-card').forEach(card => {
    const idx = parseInt(card.dataset.idx, 10);
    const labelInput = card.querySelector('.qr-edit-label');
    const textInput = card.querySelector('.qr-edit-text');

    labelInput?.addEventListener('input', (e) => {
      if (editingQuickReplies[idx]) editingQuickReplies[idx].label = e.target.value;
    });

    textInput?.addEventListener('input', (e) => {
      if (editingQuickReplies[idx]) editingQuickReplies[idx].text = e.target.value;
    });
  });
}

// Live Comment Quick Reply Interrupter
let isLiveReplying = false;

function speakLiveReply(replyText, broadcast = true) {
  if (!replyText || typeof replyText !== 'string' || !replyText.trim()) {
    alert("⚠️ Vui lòng nhập nội dung trả lời hoặc chọn một mẫu trả lời nhanh!");
    return;
  }

  const cleanText = replyText.trim();
  const wasSequencePlaying = isSequencePlaying;

  // Interrupt current speech & any active lip-sync clip
  speechEngine.stop();
  presenterEngine.stopLipSyncClip(false);
  if (wasSequencePlaying) {
    isSequencePlaying = false;
  }

  isLiveReplying = true;
  canvasRenderer.setSpeechState(cleanText, 'LIVE_REPLY');

  // Advanced Mode: Dedicated Reply Video MP4
  const isAdvanced = document.body.classList.contains('advanced-mode');
  const hasReplyVideo = !!(localStorage.getItem('dincox_reply_mc_video'));
  if (isAdvanced && hasReplyVideo) {
    loadReplyMcVideo(presenterEngine);
  }

  if (broadcast && studioSyncChannel) {
    studioSyncChannel.postMessage({ type: 'SPEAK_LIVE_REPLY', text: cleanText });
  }

  speechEngine.speak(cleanText, {
    pitch: activePresenter.voicePitch,
    rate: activePresenter.voiceRate,
    gender: activePresenter.gender,
    onEnd: () => {
      isLiveReplying = false;

      // Clear input field on completion if present
      const replyInput = document.getElementById('live-reply-input');
      if (replyInput) replyInput.value = '';

      // Advanced Mode: Restore product MC video or default avatar after reply finishes
      if (isAdvanced && hasReplyVideo) {
        if (activeProduct && activeProduct.videoUrl) {
          presenterEngine.loadVideoSource(activeProduct.videoUrl);
        } else {
          loadDefaultMcVideo(presenterEngine).then(ok => {
            if (!ok) presenterEngine.setPresenter(activePresenter);
          });
        }
      }

      // Resume script sequence seamlessly if it was playing before reply
      if (wasSequencePlaying) {
        isSequencePlaying = true;
        const btn = document.getElementById('btn-play-full-sequence');
        if (btn) btn.innerHTML = `<i data-lucide="square"></i> Dừng Kịch Bản`;
        createIcons({ icons });

        // Resume next stage gracefully
        setTimeout(() => playNextStageInSequence(), 800);
      } else {
        // Reset subtitle state if no longer speaking
        canvasRenderer.setSpeechState('', '');
      }
    }
  });
}

// --- AI Lip-Sync Stage Playback & Worker Generation Helpers ---
const _lipSyncBlobUrlCache = new Map();

async function getCachedLipSyncUrl(productId, stageIdx) {
  const key = LipSyncClient.getStageKey(productId, stageIdx);
  const blob = await videoCacheDB.get(key);
  if (!blob) return null;
  if (_lipSyncBlobUrlCache.has(key)) {
    const oldUrl = _lipSyncBlobUrlCache.get(key);
    if (oldUrl) return oldUrl;
  }
  const url = URL.createObjectURL(blob);
  _lipSyncBlobUrlCache.set(key, url);
  return url;
}

function invalidateLipSyncBlobUrl(key) {
  if (_lipSyncBlobUrlCache.has(key)) {
    try { URL.revokeObjectURL(_lipSyncBlobUrlCache.get(key)); } catch (e) {}
    _lipSyncBlobUrlCache.delete(key);
  }
}

async function tryPlayStageLipSync(productId, stageIdx, stageText, stageName, onEnd, broadcast = false) {
  if (speechEngine.vieNeuVoice || !lipSyncClient.useLipSyncVideo || !productId) return false;
  const blobUrl = await getCachedLipSyncUrl(productId, stageIdx);
  if (!blobUrl) return false;

  speechEngine.stop();
  canvasRenderer.setSpeechState(stageText, stageName || 'AI Lip-Sync');
  if (broadcast && studioSyncChannel) {
    studioSyncChannel.postMessage({
      type: 'PLAY_LIPSYNC_STAGE',
      productId,
      stageIdx,
      text: stageText,
      stageName: stageName || 'AI Lip-Sync'
    });
  }

  return presenterEngine.playLipSyncClip(blobUrl, {
    audioHook: (el) => videoExporter.attachMediaAudio(el),
    onEnd: () => {
      if (typeof onEnd === 'function') onEnd();
    },
    onError: () => {
      if (typeof onEnd === 'function') onEnd();
    }
  });
}

async function updateLipSyncCacheStatusUI() {
  const el = document.getElementById('lipsync-product-cache-status');
  if (!el || !activeProduct) return;
  const prodId = activeProduct.id;
  const total = currentScriptStages ? currentScriptStages.length : 0;
  let cached = 0;
  for (let i = 0; i < total; i++) {
    const key = LipSyncClient.getStageKey(prodId, i);
    const blob = await videoCacheDB.get(key);
    if (blob) cached++;
  }
  if (!activeProduct || activeProduct.id !== prodId) return;
  const color = cached > 0 && cached === total ? '#34d399' : (cached > 0 ? '#fbbf24' : '#cbd5e1');
  el.innerHTML = `📦 Cache Lip-Sync sản phẩm này: <strong style="color: ${color};">${cached}/${total} giai đoạn</strong>`;
}

async function resolveCurrentMcFaceBlob() {
  // 1. Product-specific MC MP4 video in IndexedDB
  if (activeProduct && activeProduct.videoUrl && activeProduct.videoUrl.startsWith('idb:')) {
    const key = activeProduct.videoUrl.replace('idb:', '');
    const prodBlob = await videoCacheDB.get(key);
    if (prodBlob) {
      return { blob: prodBlob, filename: `${key}.mp4`, sourceKey: key };
    }
  }
  // 2. Default uploaded MC MP4 video in IndexedDB
  const defaultBlob = await videoCacheDB.get('default_mc_video');
  if (defaultBlob) {
    return { blob: defaultBlob, filename: 'default_mc_video.mp4', sourceKey: 'default_mc_video' };
  }
  // 3. Static MC portrait avatar image (e.g. ./assets/presenter_female.png)
  if (activePresenter && activePresenter.avatar) {
    const cleanUrl = activePresenter.avatar.startsWith('/assets/') ? '.' + activePresenter.avatar : activePresenter.avatar;
    const res = await fetch(cleanUrl);
    if (res.ok) {
      const imgBlob = await res.blob();
      return { blob: imgBlob, filename: `${activePresenter.id || 'mc'}_avatar.png`, sourceKey: activePresenter.id || 'avatar' };
    }
  }
  return null;
}

let isGeneratingLipSync = false;

async function generateLipSyncForActiveProduct() {
  if (isGeneratingLipSync || !activeProduct) return;
  const progressEl = document.getElementById('lipsync-gen-progress');
  const btnGen = document.getElementById('btn-generate-lipsync-product');
  const voiceSelect = document.getElementById('lipsync-voice-select');
  const engineSelect = document.getElementById('lipsync-engine-select');

  const voice = voiceSelect ? voiceSelect.value : (activePresenter?.gender === 'male' ? 'vi-VN-NamMinhNeural' : 'vi-VN-HoaiMyNeural');
  const engine = engineSelect ? engineSelect.value : 'auto';
  const rate = activePresenter?.voiceRate || 1.05;

  isGeneratingLipSync = true;
  if (btnGen) btnGen.disabled = true;
  if (progressEl) {
    progressEl.classList.remove('hidden');
    progressEl.textContent = '⏳ Đang kiểm tra kết nối AI Worker & chuẩn bị video MC mẫu...';
  }

  try {
    const health = await lipSyncClient.checkHealth();
    if (!health.ok) {
      throw new Error(`Không kết nối được AI Worker (${lipSyncClient.workerUrl}): ${health.error}`);
    }

    const faceSource = await resolveCurrentMcFaceBlob();
    if (!faceSource || !faceSource.blob) {
      throw new Error('Không tìm thấy Video MC hoặc Ảnh chân dung đầu vào!');
    }

    const total = currentScriptStages.length;
    let generatedCount = 0;

    for (let i = 0; i < total; i++) {
      const st = currentScriptStages[i];
      const textHash = LipSyncClient.computeTextHash(st.text, voice, faceSource.sourceKey);
      const existingMeta = lipSyncClient.getStageMeta(activeProduct.id, i);
      const cacheKey = LipSyncClient.getStageKey(activeProduct.id, i);

      const existingBlob = await videoCacheDB.get(cacheKey);
      if (existingBlob && (!existingMeta || existingMeta.textHash === textHash)) {
        if (!existingMeta) {
          lipSyncClient.setStageMeta(activeProduct.id, i, {
            textHash,
            engine: 'musetalk',
            durationSec: 0,
            voice,
            updatedAt: Date.now()
          });
        }
        if (progressEl) {
          progressEl.textContent = `⏭️ Bỏ qua giai đoạn ${i + 1}/${total} (${st.stage}) — đã có cache khớp kịch bản.`;
        }
        continue;
      }

      if (progressEl) {
        progressEl.textContent = `🎬 Đang sinh Lip-Sync ${i + 1}/${total} (${st.stage}) qua ${health.default_engine}...`;
      }

      const { videoBlob, engineUsed, durationSec } = await lipSyncClient.generateStageLipSync({
        faceBlob: faceSource.blob,
        faceFilename: faceSource.filename,
        text: st.text,
        voice,
        rate,
        engine,
        onProgress: (msg) => {
          if (progressEl) {
            progressEl.textContent = `🎬 [${i + 1}/${total} - ${st.stage}] ${msg}`;
          }
        }
      });

      invalidateLipSyncBlobUrl(cacheKey);
      await videoCacheDB.set(cacheKey, videoBlob);
      lipSyncClient.setStageMeta(activeProduct.id, i, {
        textHash,
        engine: engineUsed,
        durationSec,
        voice,
        updatedAt: Date.now()
      });
      generatedCount++;
      updateLipSyncCacheStatusUI();
    }

    studioSyncChannel?.postMessage({ type: 'RELOAD_LIPSYNC_META' });
    if (progressEl) {
      progressEl.textContent = `✅ Hoàn tất! Đã tạo mới ${generatedCount} clip Lip-Sync và lưu vào IndexedDB.`;
    }
    alert(`🎉 Hoàn tất sinh Video Lip-Sync cho "${activeProduct.name}"!\nBấm "Phát Kịch Bản Tự Động" hoặc "Đọc Thử" để xem MC nhép môi khớp 100% kịch bản.`);
  } catch (err) {
    console.error('[LipSync] Generation error:', err);
    if (progressEl) {
      progressEl.textContent = `❌ Lỗi: ${err.message}`;
    }
    alert(`⚠️ Không thể sinh Video Lip-Sync:\n${err.message}`);
  } finally {
    isGeneratingLipSync = false;
    if (btnGen) btnGen.disabled = false;
    updateLipSyncCacheStatusUI();
  }
}

async function clearLipSyncForActiveProduct() {
  if (!activeProduct) return;
  const removedKeys = lipSyncClient.clearProductMeta(activeProduct.id);
  for (let i = 0; i < (currentScriptStages?.length || 6); i++) {
    const k = LipSyncClient.getStageKey(activeProduct.id, i);
    if (!removedKeys.includes(k)) removedKeys.push(k);
  }
  for (const key of removedKeys) {
    invalidateLipSyncBlobUrl(key);
    await videoCacheDB.delete(key);
  }
  updateLipSyncCacheStatusUI();
  studioSyncChannel?.postMessage({ type: 'RELOAD_LIPSYNC_META' });
}

let voicePreparation = null;
let scheduleVieNeuOpening;

// VieNeu gets one narration per product. Stage names belong to the editor only.
function* productNarrations() {
  const loop = document.getElementById('chk-loop-all-products').checked;
  const enabled = loop ? DINCOX_PRODUCTS.filter(p => p.enabled !== false) : [];
  const start = enabled.findIndex(p => p.id === activeProduct?.id);
  const count = enabled.length + (start < 0 ? 1 : 0);
  for (let offset = 0; offset < count; offset++) {
    const product = offset ? enabled[(start + offset) % enabled.length] : activeProduct;
    const stages = offset ? generateScriptForProduct(product) : currentScriptStages;
    const parts = stages.map((stage, index) => ({
      index, stage: stage.stage, text: stage.text?.trim()
    })).filter(part => part.text);
    if (!parts.length) continue;
    const nextIndex = (start + offset + 1) % enabled.length;
    const next = enabled[nextIndex];
    if (next && next.id !== product?.id) {
      const phrase = TRANSITION_PHRASES[nextIndex % TRANSITION_PHRASES.length];
      parts.push({ index: -1, stage: 'Transition', text: phrase(product, next) });
    }
    yield {
      product, parts, name: product?.name || 'Kịch bản',
      text: parts.map(part => part.text).join(' ')
    };
  }
}

function upcomingVoiceTexts() {
  const texts = [];
  for (const item of productNarrations()) {
    if (item.product === activeProduct) continue;
    texts.push(item.text);
    if (texts.length === 3) break;
  }
  return texts;
}

function voicePlaylist(fast) {
  const items = [];
  for (const { name, text } of productNarrations()) {
    items.push({ name, text });
    if (fast) break;
  }
  return { items, count: items.length };
}

// The server returns PCM without word timestamps. Move the visual tabs by
// estimated word position, never stopping or restarting the audio.
function playProductNarration(sequence) {
  const narration = productNarrations().next().value;
  if (!narration || (!sequence && narration.product !== activeProduct)) {
    if (sequence) playScriptSequence();
    document.getElementById('vieneu-status').textContent = 'Kịch bản trống. Hãy nhập lời đọc trước khi phát.';
    return;
  }
  if (narration.product !== activeProduct) selectProduct(narration.product);
  const { product, parts, text } = narration;
  let words = 0;
  for (const part of parts) {
    part.start = words;
    words += part.text.split(/\s+/).length;
  }
  let position = -1;
  function updateStage(elapsed, duration) {
    if (activeProduct !== product) return;
    const word = duration ? words * elapsed / duration : elapsed * 3.6;
    while (position + 1 < parts.length && parts[position + 1].start <= word) {
      const part = parts[++position];
      if (part.index < 0) {
        canvasRenderer.setSpeechState(part.text, part.stage);
      } else {
        activeStageIdx = part.index;
        renderScriptTabs();
        renderTimelineSteps();
        loadCurrentStageText();
      }
    }
  }
  updateStage(0);
  speechEngine.speak(text, {
    pitch: activePresenter.voicePitch, rate: activePresenter.voiceRate, gender: activePresenter.gender,
    onVieNeuProgress: updateStage,
    onEnd: () => {
      if (!sequence || !isSequencePlaying) return;
      const loop = document.getElementById('chk-loop-all-products').checked;
      const enabled = loop ? DINCOX_PRODUCTS.filter(p => p.enabled !== false) : [];
      if (!enabled.length) {
        isSequencePlaying = false;
        cancelUpcoming();
        document.getElementById('btn-play-full-sequence').innerHTML = '<i data-lucide="play"></i> Phát Kịch Bản Tự Động';
        createIcons({ icons });
        return;
      }
      const next = (enabled.findIndex(p => p.id === product?.id) + 1) % enabled.length;
      selectProduct(enabled[next]);
      playNextStageInSequence();
    }
  });
}

async function prepareVoiceBeforeStart() {
  if (voicePreparation) return false;
  const voice = speechEngine.vieNeuVoice;
  if (!voice || isSequencePlaying) return true;
  const fast = document.getElementById('vieneu-mode').value === 'fast';
  const controller = voicePreparation = new AbortController();
  const dialog = document.getElementById('vieneu-preparation');
  const progress = document.getElementById('vieneu-progress');
  const counter = document.getElementById('vieneu-count');
  const detail = document.getElementById('vieneu-detail');
  const hint = document.getElementById('vieneu-hint');
  const cancel = document.getElementById('vieneu-cancel');
  const abort = () => controller.abort();
  dialog.oncancel = abort;
  cancel.onclick = abort;
  cancel.textContent = 'Hủy chuẩn bị';
  hint.classList.remove('error');
  hint.textContent = fast ? 'MC sẽ đọc khi lời dẫn sản phẩm đầu tiên sẵn sàng.' : 'Phát tự động khi đủ âm thanh. Bạn có thể hủy và tiếp tục sau.';
  detail.textContent = counter.textContent = '';
  progress.value = 0;
  try {
    speechEngine.stop();
    presenterEngine.stopLipSyncClip(false);
    videoExporter.initAudioContext();
    const { items, count } = voicePlaylist(fast);
    document.getElementById('vieneu-scope').textContent = fast ? voice + ' · Chuẩn bị sản phẩm đầu tiên' : voice + ' · ' + count + ' sản phẩm';
    progress.max = items.length || 1;
    dialog.showModal();
    if (!items.length) throw Error('Kịch bản trống. Hãy nhập lời đọc trước khi phát.');
    await prepareClips(items, voice, controller.signal, (item, done, reused) => {
      progress.value = done;
      counter.textContent = Math.floor(100 * done / items.length) + '% · ' + done + '/' + items.length + ' sản phẩm · ' + reused + ' có sẵn';
      detail.textContent = item.name;
    });
    if (!fast) {
      detail.textContent = 'Đã chuẩn bị xong toàn bộ âm thanh.';
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    controller.signal.throwIfAborted();
    if (voice !== speechEngine.vieNeuVoice || JSON.stringify(items) !== JSON.stringify(voicePlaylist(fast).items)) {
      throw Error('Kịch bản hoặc giọng đã thay đổi. Hãy bấm phát lại.');
    }
    dialog.close();
    return true;
  } catch (error) {
    if (controller.signal.aborted) {
      dialog.close();
    } else {
      console.warn('VieNeu preparation failed', error);
      hint.classList.add('error');
      hint.textContent = 'Chưa bắt đầu phát. ' + error.message + ' Kiểm tra VieNeu rồi bấm phát lại để tiếp tục.';
      cancel.textContent = 'Đóng';
      cancel.onclick = () => dialog.close();
      dialog.oncancel = null;
    }
    return false;
  } finally {
    voicePreparation = null;
  }
}

// Play script sequence automatically stage by stage
async function playScriptSequence(broadcast = true, prepared = false) {
  if (isSequencePlaying) {
    cancelUpcoming();
    speechEngine.stop();
    presenterEngine.stopLipSyncClip(false);
    isSequencePlaying = false;
    const btn = document.getElementById('btn-play-full-sequence');
    if (btn) btn.innerHTML = `<i data-lucide="play"></i> Phát Kịch Bản Tự Động`;
    createIcons({ icons });
    if (broadcast && studioSyncChannel) {
      studioSyncChannel.postMessage({ type: 'STOP_SEQUENCE' });
    }
    return;
  }

  if (!prepared && speechEngine.vieNeuVoice) {
    if (voicePreparation) return;
    if (document.getElementById('vieneu-mode').value === 'fast') {
      speechEngine.stop();
      presenterEngine.stopLipSyncClip(false);
      videoExporter.initAudioContext();
    } else if (!await prepareVoiceBeforeStart()) return;
  }
  isSequencePlaying = true;
  const btn = document.getElementById('btn-play-full-sequence');
  if (btn) btn.innerHTML = `<i data-lucide="square"></i> Dừng Kịch Bản`;
  createIcons({ icons });
  if (broadcast && studioSyncChannel) {
    studioSyncChannel.postMessage({ type: 'PLAY_SEQUENCE' });
  }

  activeStageIdx = 0;
  playNextStageInSequence();
}

async function playNextStageInSequence() {
  const isLoopAll = document.getElementById('chk-loop-all-products').checked;

  if (!isSequencePlaying) {
    document.getElementById('btn-play-full-sequence').innerHTML = `<i data-lucide="play"></i> Phát Kịch Bản Tự Động`;
    createIcons({ icons });
    return;
  }

  if (speechEngine.vieNeuVoice) {
    playProductNarration(true);
    return;
  }

  if (activeStageIdx >= currentScriptStages.length) {
    const enabledProducts = DINCOX_PRODUCTS.filter(p => p.enabled !== false);
    if (isLoopAll && enabledProducts.length > 0) {
      // Loop to next enabled product with a natural transition phrase
      const previousProd = activeProduct;
      const currentProdIdx = enabledProducts.findIndex(p => p.id === activeProduct.id);
      const nextProdIdx = (currentProdIdx + 1) % enabledProducts.length;
      const nextProd = enabledProducts[nextProdIdx];

      const transitionText = getRandomTransitionPhrase(previousProd, nextProd);
      canvasRenderer.setSpeechState(transitionText, 'Transition');

      speechEngine.speak(transitionText, {
        pitch: activePresenter.voicePitch,
        rate: activePresenter.voiceRate,
        gender: activePresenter.gender,
        onEnd: () => {
          if (isSequencePlaying) {
            selectProduct(nextProd);
            activeStageIdx = 0;
            setTimeout(() => playNextStageInSequence(), 600);
          }
        }
      });
      return;
    } else {
      isSequencePlaying = false;
      document.getElementById('btn-play-full-sequence').innerHTML = `<i data-lucide="play"></i> Phát Kịch Bản Tự Động`;
      createIcons({ icons });
      return;
    }
  }

  renderScriptTabs();
  renderTimelineSteps();
  loadCurrentStageText();

  const currentStage = currentScriptStages[activeStageIdx];
  const onStageComplete = () => {
    if (isSequencePlaying) {
      activeStageIdx++;
      setTimeout(() => playNextStageInSequence(), 500);
    }
  };

  // Prefer cached AI Lip-Sync MP4 clip if enabled and available for this stage
  const playedLipSync = await tryPlayStageLipSync(
    activeProduct ? activeProduct.id : null,
    activeStageIdx,
    currentStage.text,
    currentStage.stage,
    onStageComplete,
    false
  );
  if (playedLipSync) return;

  speechEngine.speak(currentStage.text, {
    pitch: activePresenter.voicePitch,
    rate: activePresenter.voiceRate,
    gender: activePresenter.gender,
    onEnd: onStageComplete
  });
}

// Video Recording Controller
let audioMeterInterval = null;

async function toggleVideoRecording() {
  if (getStudioBrandName().toLowerCase() === 'dincox2' && !videoExporter.isRecording) {
    return;
  }
  const btn = document.getElementById('btn-start-record');
  const progressBox = document.getElementById('recording-progress');
  const recordText = document.getElementById('record-time-text');
  const downloadBtn = document.getElementById('btn-download-video');
  const meterWrap = document.getElementById('record-audio-meter-wrap');
  const meterBar = document.getElementById('record-audio-meter-bar');
  const meterPct = document.getElementById('record-audio-meter-pct');

  if (!videoExporter.isRecording) {
    if (speechEngine.vieNeuVoice && !isSequencePlaying && !await prepareVoiceBeforeStart()) return;
    const chkDesktop = document.getElementById('chk-record-desktop');
    const chkMic = document.getElementById('chk-record-mic');
    const hasDirectVoice = speechEngine.vieNeuVoice || speechEngine.elevenLabsConfig && speechEngine.elevenLabsConfig.enabled && !!speechEngine.elevenLabsConfig.apiKey;
    const hasLipSyncAudio = !!(
      lipSyncClient.useLipSyncVideo &&
      activeProduct &&
      lipSyncClient.countCachedStagesForProduct(activeProduct.id, currentScriptStages?.length || 0) > 0
    );

    let hasAudioSource = false;

    // 1. Pure Desktop/System Digital Audio Capture (No mic noise, captures WebSpeech Hoài My / Nam Minh)
    if (chkDesktop && chkDesktop.checked) {
      if (!hasDirectVoice && !hasLipSyncAudio) {
        const res = await videoExporter.attachSystemAudioStream({ requireSystemAudio: true });
        if (res && res.ok) {
          hasAudioSource = true;
        } else if (res && res.reason === 'NO_AUDIO_TRACK') {
          alert(
            `⚠️ CHƯA BẬT "CHIA SẺ ÂM THANH HỆ THỐNG"!\n\n` +
            `Để thu được giọng đọc MC AI (Hoài My / Nam Minh), khi bảng chọn hiện lên bạn hãy:\n` +
            `1️⃣ Chọn mục "Toàn màn hình" (Entire Screen)\n` +
            `2️⃣ Click chọn màn hình máy tính của bạn\n` +
            `3️⃣ Bật công tắc "Chia sẻ âm thanh hệ thống" (Also share system audio) ở góc dưới\n` +
            `4️⃣ Bấm nút "Chia sẻ" (Share)\n\n` +
            `💡 Mẹo: Bỏ tích ô "🔊 Thu Âm Thanh Hệ Thống" nếu bạn chỉ muốn quay hình không tiếng.`
          );
          return;
        } else if (res && res.reason === 'TAB_SELECTED_FOR_WEBSPEECH') {
          alert(
            `⚠️ BẠN VỪA CHỌN CHIA SẺ "THẺ TRÌNH DUYỆT (TAB)"!\n\n` +
            `Giọng đọc AI trình duyệt (Hoài My / Nam Minh) phát qua bộ tổng hợp Âm thanh Hệ thống của Windows, nên chế độ "Thẻ (Tab)" sẽ KHÔNG thu được tiếng.\n\n` +
            `👉 Vui lòng bấm Quay lại và chọn tab "Toàn màn hình" (Entire Screen) + bật công tắc "Chia sẻ âm thanh hệ thống" (Share system audio) ở góc dưới nhé!`
          );
          return;
        } else if (res && res.reason === 'CANCELLED') {
          return;
        }
      } else {
        hasAudioSource = true;
      }
    }

    // 2. Optional External Microphone Capture
    if (chkMic && chkMic.checked) {
      const micAttached = await videoExporter.attachMicrophoneStream();
      if (micAttached) hasAudioSource = true;
    }

    if (hasDirectVoice || hasLipSyncAudio) {
      hasAudioSource = true;
    }

    // includeAudio is true ONLY if user checked audio option AND attaching succeeded, or ElevenLabs is enabled.
    // If user unchecked audio options (No audio mode), includeAudio is false, recording pure video without stalling!
    const includeAudio = hasAudioSource;

    // Start Recording (force Canvas blit so canvas.captureStream records video layer)
    canvasRenderer.forceCanvasBlit = true;
    videoExporter.startRecording({ includeAudio });
    btn.innerHTML = `<i data-lucide="square"></i> Dừng Quay & Xuất Video`;
    btn.classList.replace('btn-danger', 'btn-secondary');
    progressBox.classList.remove('hidden');
    downloadBtn.classList.add('hidden');
    createIcons({ icons });

    recordSeconds = 0;
    const audioStatusLabel = includeAudio ? '🔊 Có âm thanh' : '🔇 Hình ảnh (Không tiếng)';
    recordText.innerText = `Đang quay video: 00:00 • [${audioStatusLabel}]`;

    if (includeAudio && meterWrap) {
      meterWrap.classList.remove('hidden');
      if (audioMeterInterval) clearInterval(audioMeterInterval);
      audioMeterInterval = setInterval(() => {
        const level = videoExporter.getAudioLevel();
        if (meterBar) meterBar.style.width = `${level}%`;
        if (meterPct) meterPct.innerText = `${level}%`;
      }, 100);
    } else if (meterWrap) {
      meterWrap.classList.add('hidden');
    }

    recordTimerInterval = setInterval(() => {
      recordSeconds++;
      const mins = String(Math.floor(recordSeconds / 60)).padStart(2, '0');
      const secs = String(recordSeconds % 60).padStart(2, '0');
      recordText.innerText = `Đang quay video: ${mins}:${secs} • [${audioStatusLabel}]`;
    }, 1000);

    // Keep render loop running if tab is in the background
    if (document.hidden) {
      startBackgroundRenderLoop();
    }

    if (!isSequencePlaying) {
      playScriptSequence(true, true);
    }
  } else {
    // Stop Recording (restore performance mode canvas blit setting)
    clearInterval(recordTimerInterval);
    if (audioMeterInterval) {
      clearInterval(audioMeterInterval);
      audioMeterInterval = null;
    }
    if (meterWrap) meterWrap.classList.add('hidden');
    if (bgRenderInterval && !isSequencePlaying) {
      stopBackgroundRenderLoop();
    }

    recordedBlob = await videoExporter.stopRecording();
    canvasRenderer.forceCanvasBlit = canvasRenderer.performanceMode === 'standard';
    btn.innerHTML = `<i data-lucide="disc"></i> Quay & Xuất Video`;
    btn.classList.replace('btn-secondary', 'btn-danger');
    progressBox.classList.add('hidden');

    if (recordedBlob && recordedBlob.size > 0) {
      downloadBtn.classList.remove('hidden');
      const totalSec = recordSeconds;
      const mins = String(Math.floor(totalSec / 60)).padStart(2, '0');
      const secs = String(totalSec % 60).padStart(2, '0');
      const sizeMb = (recordedBlob.size / (1024 * 1024)).toFixed(1);
      const isMp4 = (recordedBlob.type || '').includes('mp4');
      const ext = isMp4 ? 'mp4' : 'webm';
      downloadBtn.innerHTML = `<i data-lucide="download"></i> Tải Video Về Máy (.${ext} • ${mins}:${secs} • ${sizeMb} MB)`;
    }
    createIcons({ icons });
  }
}

// Bind Events
function bindEvents() {
  const catalog = document.getElementById('catalog-list');
  catalog.addEventListener('toggle', () => {
    if (catalog.open) renderProductList();
  });
  document.getElementById('catalog-edit-current').addEventListener('click', () => {
    if (activeProduct) openEditModal(activeProduct.id);
  });

  const isObsTab = isObsOverlayPage();

  const chkLoopAllProducts = document.getElementById('chk-loop-all-products');
  const savedLoopAll = localStorage.getItem('dincox_loop_all_products') === null ? true : (localStorage.getItem('dincox_loop_all_products') === 'true');
  if (chkLoopAllProducts) {
    chkLoopAllProducts.checked = savedLoopAll;
    chkLoopAllProducts.addEventListener('change', (e) => {
      const isChecked = e.target.checked;
      localStorage.setItem('dincox_loop_all_products', isChecked ? 'true' : 'false');
      scheduleVieNeuOpening?.();
      studioSyncChannel?.postMessage({ type: 'TOGGLE_SETTING', key: 'loopAllProducts', value: isChecked });
    });
  }

  const chkShowFlashSale = document.getElementById('chk-show-flash-sale');
  const savedShowFlashSale = localStorage.getItem('dincox_show_flash_sale') === 'true'; // Default false (hidden)
  if (chkShowFlashSale) {
    chkShowFlashSale.checked = savedShowFlashSale;
    canvasRenderer.setShowFlashSaleBanner(savedShowFlashSale);

    chkShowFlashSale.addEventListener('change', (e) => {
      const isChecked = e.target.checked;
      canvasRenderer.setShowFlashSaleBanner(isChecked);
      localStorage.setItem('dincox_show_flash_sale', isChecked ? 'true' : 'false');
      studioSyncChannel?.postMessage({ type: 'TOGGLE_SETTING', key: 'showFlashSale', value: isChecked });
    });
  }

  const flashSaleTitleInput = document.getElementById('flash-sale-title-input');
  const savedFlashSaleTitle = localStorage.getItem('dincox_flash_sale_title') || '🔥 GIÁ LIVE ƯU ĐÃI';
  if (flashSaleTitleInput) {
    flashSaleTitleInput.value = savedFlashSaleTitle;
    canvasRenderer.setFlashSaleTitle(savedFlashSaleTitle);

    flashSaleTitleInput.addEventListener('input', (e) => {
      const title = e.target.value;
      canvasRenderer.setFlashSaleTitle(title);
      localStorage.setItem('dincox_flash_sale_title', title);
      studioSyncChannel?.postMessage({ type: 'TOGGLE_SETTING', key: 'flashSaleTitle', value: title });
    });
  }

  const chkShowSubtitles = document.getElementById('chk-show-subtitles');
  const savedShowSubtitles = localStorage.getItem('dincox_show_subtitles') === null ? true : (localStorage.getItem('dincox_show_subtitles') === 'true'); // Default true
  if (chkShowSubtitles) {
    chkShowSubtitles.checked = savedShowSubtitles;
    canvasRenderer.setShowSubtitles(savedShowSubtitles);

    chkShowSubtitles.addEventListener('change', (e) => {
      const isChecked = e.target.checked;
      canvasRenderer.setShowSubtitles(isChecked);
      localStorage.setItem('dincox_show_subtitles', isChecked ? 'true' : 'false');
      studioSyncChannel?.postMessage({ type: 'TOGGLE_SETTING', key: 'showSubtitles', value: isChecked });
    });
  }

  const chkShowProductCard = document.getElementById('chk-show-product-card');
  const productCardPosControls = document.getElementById('product-card-pos-controls');
  const savedShowProductCard = localStorage.getItem('dincox_show_product_card') === null ? true : (localStorage.getItem('dincox_show_product_card') === 'true'); // Default true
  if (chkShowProductCard) {
    chkShowProductCard.checked = savedShowProductCard;
    canvasRenderer.setShowProductCard(savedShowProductCard);
    if (productCardPosControls) {
      productCardPosControls.classList.toggle('hidden', !savedShowProductCard);
    }

    chkShowProductCard.addEventListener('change', (e) => {
      const isChecked = e.target.checked;
      canvasRenderer.setShowProductCard(isChecked);
      if (productCardPosControls) {
        productCardPosControls.classList.toggle('hidden', !isChecked);
      }
      localStorage.setItem('dincox_show_product_card', isChecked ? 'true' : 'false');
      studioSyncChannel?.postMessage({ type: 'TOGGLE_SETTING', key: 'showProductCard', value: isChecked });
    });
  }

  // Advanced Studio Mode Toggle Handler
  const chkAdvancedMode = document.getElementById('chk-advanced-mode');
  const savedAdvancedMode = localStorage.getItem('dincox_advanced_mode') === 'true'; // Default false
  if (chkAdvancedMode) {
    chkAdvancedMode.checked = savedAdvancedMode;
    if (savedAdvancedMode) {
      document.body.classList.add('advanced-mode');
    } else {
      document.body.classList.remove('advanced-mode');
    }

    chkAdvancedMode.addEventListener('change', (e) => {
      const isChecked = e.target.checked;
      document.body.classList.toggle('advanced-mode', isChecked);
      localStorage.setItem('dincox_advanced_mode', isChecked ? 'true' : 'false');
      studioSyncChannel?.postMessage({ type: 'TOGGLE_SETTING', key: 'advancedMode', value: isChecked });
      if (activeProduct) {
        selectProduct(activeProduct, false);
      }
    });
  }

  // Eco / CPU Performance Optimizer Toggle Handler (720p 30fps for GPU-less / low-spec PCs)
  const chkEcoMode = document.getElementById('chk-eco-mode');
  if (chkEcoMode) {
    chkEcoMode.addEventListener('change', (e) => {
      applyPerformanceMode(e.target.checked ? 'eco' : 'standard');
    });
  }

  // Audio-Only Low-CPU Mode Toggle Handler (Turns off video, keeps audio & graphics, CPU ~0%)
  const chkAudioOnlyMode = document.getElementById('chk-audio-only-mode');
  if (chkAudioOnlyMode) {
    chkAudioOnlyMode.addEventListener('change', (e) => {
      applyPerformanceMode(e.target.checked ? 'audio_only' : 'standard');
    });
  }

  // Quick performance toggle on top header (Cycles: Standard -> Eco -> Audio-Only -> Standard)
  const btnTogglePerfMode = document.getElementById('btn-toggle-perf-mode');
  if (btnTogglePerfMode) {
    btnTogglePerfMode.addEventListener('click', () => {
      const currentMode = localStorage.getItem('dincox_performance_mode') || 'standard';
      let newMode = 'eco';
      if (currentMode === 'standard') {
        newMode = 'eco';
      } else if (currentMode === 'eco') {
        newMode = 'audio_only';
      } else {
        newMode = 'standard';
      }
      applyPerformanceMode(newMode);
    });
  }

  // Auth screen performance dropdown
  const authPerfSelect = document.getElementById('auth-perf-mode-select');
  if (authPerfSelect) {
    authPerfSelect.addEventListener('change', (e) => {
      applyPerformanceMode(e.target.value);
    });
  }

  // Dedicated Reply MP4 Video Upload Handler (Advanced Mode)
  const replyVideoInput = document.getElementById('reply-video-file');
  const replyVideoStatus = document.getElementById('reply-video-status');
  if (replyVideoStatus) {
    const savedReplyVideo = localStorage.getItem('dincox_reply_mc_video');
    if (savedReplyVideo) {
      replyVideoStatus.innerText = '✅ Đã nạp Video MP4 MC Trả Lời Riêng';
      replyVideoStatus.style.color = '#10b981';
    } else {
      replyVideoStatus.innerText = '⚪ Chưa nạp video reply riêng (Dùng video/avatar hiện tại)';
      replyVideoStatus.style.color = '#9ca3af';
    }
  }

  replyVideoInput?.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) {
      // Read as ArrayBuffer then save Blob to IndexedDB — no size limits like localStorage
      file.arrayBuffer().then(async (buffer) => {
        const blob = new Blob([buffer], { type: file.type });
        await videoCacheDB.set('reply_mc_video', blob);
        // Also try localStorage for backward compat (may fail for large files)
        try {
          const reader = new FileReader();
          reader.onload = evt => localStorage.setItem('dincox_reply_mc_video', 'idb:reply_mc_video');
          reader.readAsDataURL(file);
        } catch (e) {}
        if (replyVideoStatus) {
          replyVideoStatus.innerText = '✅ Đã nạp Video MP4 MC Trả Lời Riêng';
          replyVideoStatus.style.color = '#10b981';
        }
        alert("🎥 Đã nạp thành công Video MP4 MC Trả Lời Riêng cho Chế Độ Nâng Cao!");
      }).catch(err => {
        console.warn('Reply video save failed:', err);
        alert('⚠️ Không thể lưu video. Vui lòng thử lại với file MP4 ngắn hơn.');
      });
    }
  });

  // Per-Product Dedicated MC Video Input Handler in Edit Modal
  const editProdVideoInput = document.getElementById('edit-prod-video-file');
  const editProdVideoStatus = document.getElementById('edit-prod-video-status');
  editProdVideoInput?.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) {
      // Store blob directly — productId will be known when user saves the edit modal
      // We keep the data-URL in currentEditProductVideoUrl for backward compat with saveEditModal
      const reader = new FileReader();
      reader.onload = (evt) => {
        currentEditProductVideoUrl = evt.target.result;
        // Also pre-save to IndexedDB using a temp key; saveEditModal will move it to correct key
        currentEditProductVideoBlob = file;
        if (editProdVideoStatus) {
          editProdVideoStatus.innerText = '✅ Đã chọn Video MP4 MC mới cho mẫu này (Bấm "Lưu Thay Đổi" để lưu)';
          editProdVideoStatus.style.color = '#10b981';
        }
      };
      reader.readAsDataURL(file);
    }
  });

  document.getElementById('script-text-input')?.addEventListener('input', (e) => {
    if (currentScriptStages[activeStageIdx]) {
      currentScriptStages[activeStageIdx].text = e.target.value;
      canvasRenderer.setSpeechState(e.target.value, currentScriptStages[activeStageIdx].stage);
      // Auto-save script changes to localStorage immediately
      saveProductScript(activeProduct.id, currentScriptStages);
      scheduleVieNeuOpening?.(1400);
      studioSyncChannel?.postMessage({ 
        type: 'UPDATE_SCRIPT_TEXT', 
        productId: activeProduct.id, 
        stageIdx: activeStageIdx, 
        text: e.target.value 
      });
    }
  });

  // Live Comment Reply Interrupter Event Bindings
  const btnSendReply = document.getElementById('btn-send-live-reply');
  const liveReplyInput = document.getElementById('live-reply-input');

  btnSendReply?.addEventListener('click', () => {
    const text = liveReplyInput ? liveReplyInput.value : '';
    speakLiveReply(text);
  });

  liveReplyInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const text = liveReplyInput ? liveReplyInput.value : '';
      speakLiveReply(text);
    }
  });

  // Initial Render of Quick Reply Chips
  renderQuickReplyChips();

  // Quick Reply Manager Modal Listeners
  document.getElementById('btn-open-quick-reply-modal')?.addEventListener('click', openQuickReplyModal);
  document.getElementById('btn-close-quick-reply-modal')?.addEventListener('click', closeQuickReplyModal);
  document.getElementById('btn-cancel-quick-replies')?.addEventListener('click', closeQuickReplyModal);

  document.getElementById('btn-add-quick-reply-item')?.addEventListener('click', () => {
    editingQuickReplies.push({
      id: 'qr_' + Date.now(),
      label: '✨ Mẫu mới',
      text: 'Dạ shop xin chào bạn...'
    });
    renderQuickReplyEditList();
  });

  document.getElementById('btn-save-quick-replies')?.addEventListener('click', () => {
    // Basic validation
    const hasEmpty = editingQuickReplies.some(r => !r.label.trim() || !r.text.trim());
    if (hasEmpty) {
      alert("⚠️ Vui lòng điền đầy đủ Tên nút và Nội dung câu thoại cho tất cả mẫu!");
      return;
    }

    saveQuickReplies(editingQuickReplies);
    renderQuickReplyChips();
    closeQuickReplyModal();
    alert("🎉 Đã lưu thành công các mẫu trả lời nhanh mới!");
  });

  document.getElementById('btn-reset-quick-replies')?.addEventListener('click', () => {
    if (confirm("Khôi phục danh sách mẫu trả lời nhanh về mặc định ban đầu?")) {
      saveQuickReplies(DEFAULT_QUICK_REPLIES);
      renderQuickReplyChips();
      closeQuickReplyModal();
      alert("🧹 Đã khôi phục các mẫu mặc định!");
    }
  });

  // Sidebar Navigation Drawer & Tutorial Modal Event Listeners
  const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
  const btnCloseSidebar = document.getElementById('btn-close-sidebar');
  const sidebarBackdrop = document.getElementById('sidebar-drawer-backdrop');

  const openSidebar = () => {
    sidebarBackdrop?.classList.remove('hidden');
  };
  const closeSidebar = () => {
    sidebarBackdrop?.classList.add('hidden');
  };

  btnToggleSidebar?.addEventListener('click', openSidebar);
  btnCloseSidebar?.addEventListener('click', closeSidebar);

  sidebarBackdrop?.addEventListener('click', (e) => {
    if (e.target === sidebarBackdrop) closeSidebar();
  });

  // Drawer Tabs Switcher
  document.querySelectorAll('.drawer-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.tab;
      document.querySelectorAll('.drawer-tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');

      if (targetTab === 'guide') {
        document.getElementById('drawer-tab-guide')?.classList.remove('hidden');
        document.getElementById('drawer-tab-faq')?.classList.add('hidden');
      } else {
        document.getElementById('drawer-tab-faq')?.classList.remove('hidden');
        document.getElementById('drawer-tab-guide')?.classList.add('hidden');
      }
    });
  });

  document.getElementById('btn-quick-lock-drawer')?.addEventListener('click', () => {
    closeSidebar();
    document.getElementById('btn-lock-studio')?.click();
  });

  document.getElementById('btn-quick-obs-drawer')?.addEventListener('click', () => {
    closeSidebar();
    document.getElementById('btn-obs-mode')?.click();
  });

  const nativeVoiceSelect = document.getElementById('native-voice-select');
  if (nativeVoiceSelect) {
    nativeVoiceSelect.addEventListener('change', (e) => {
      const val = e.target.value;
      if (speechEngine.vieNeuVoice) selectVieNeu('');
      speechEngine.setPreferredVoice(val);
      if (studioSyncChannel) {
        studioSyncChannel.postMessage({ type: 'SET_VOICE', voice: val });
      }
    });
  }

  window.addEventListener('speech_voices_loaded', () => {
    populateVoiceSelector();
  });

  document.getElementById('btn-preview-speech')?.addEventListener('click', async () => {
    if (speechEngine.vieNeuVoice) {
      if (isSequencePlaying) playScriptSequence();
      presenterEngine.stopLipSyncClip(false);
      playProductNarration(false);
      return;
    }
    const text = document.getElementById('script-text-input')?.value || '';
    const apiKey = document.getElementById('elevenlabs-api-key')?.value?.trim();
    const isEnabled = document.getElementById('chk-use-elevenlabs')?.checked;

    const stageObj = currentScriptStages && currentScriptStages[activeStageIdx];
    if (activeProduct && stageObj) {
      const playedLipSync = await tryPlayStageLipSync(
        activeProduct.id,
        activeStageIdx,
        text || stageObj.text,
        stageObj.stage,
        null,
        true
      );
      if (playedLipSync) return;
    }

    if (!speechEngine.vieNeuVoice && !apiKey && isEnabled) {
      alert("⚠️ Lưu ý: Bạn chưa nhập API Key ElevenLabs!\n\nHệ thống sẽ tạm thời đọc thử bằng Giọng Mặc Định của Trình Duyệt. Để sử dụng giọng nữ siêu thực của ElevenLabs, vui lòng mở khung 'Giọng Đọc Siêu Thực ElevenLabs' bên dưới và dán API Key của bạn vào nhé.");
    }

    speechEngine.speak(text, {
      pitch: activePresenter.voicePitch,
      rate: activePresenter.voiceRate,
      gender: activePresenter.gender
    });
  });

  document.getElementById('btn-stop-speech')?.addEventListener('click', () => {
    if (speechEngine.vieNeuVoice && isSequencePlaying) {
      playScriptSequence();
      return;
    }
    speechEngine.stop();
    presenterEngine.stopLipSyncClip(false);
    studioSyncChannel?.postMessage({ type: 'STOP_LIPSYNC_STAGE' });
  });

  // Free AI Lip-Sync Worker Box Bindings
  const lipsyncForm = document.getElementById('lipsync-form');
  document.getElementById('toggle-lipsync-box')?.addEventListener('click', () => {
    lipsyncForm?.classList.toggle('hidden');
    updateLipSyncCacheStatusUI();
  });

  const lipsyncWorkerUrlInput = document.getElementById('lipsync-worker-url');
  if (lipsyncWorkerUrlInput) {
    lipsyncWorkerUrlInput.value = lipSyncClient.workerUrl;
    lipsyncWorkerUrlInput.addEventListener('change', (e) => {
      lipSyncClient.setWorkerUrl(e.target.value);
    });
  }

  document.getElementById('btn-check-lipsync-worker')?.addEventListener('click', async () => {
    const statusBadge = document.getElementById('lipsync-worker-status');
    const urlVal = lipsyncWorkerUrlInput ? lipsyncWorkerUrlInput.value : lipSyncClient.workerUrl;
    if (statusBadge) {
      statusBadge.className = 'elevenlabs-status-badge status-idle';
      statusBadge.textContent = '⏳ Đang kiểm tra kết nối Worker...';
    }
    const res = await lipSyncClient.checkHealth(urlVal);
    if (statusBadge) {
      if (res.ok) {
        statusBadge.className = 'elevenlabs-status-badge status-active';
        statusBadge.textContent = `🟢 Đã kết nối: ${res.default_engine.toUpperCase()} (${res.gpu || 'CPU'}${res.vram_gb ? ' • ' + res.vram_gb + 'GB VRAM' : ''})`;
      } else {
        statusBadge.className = 'elevenlabs-status-badge status-error';
        statusBadge.textContent = `🔴 Chưa kết nối được (${res.error})`;
      }
    }
  });

  document.getElementById('btn-generate-lipsync-product')?.addEventListener('click', generateLipSyncForActiveProduct);

  document.getElementById('btn-clear-lipsync-product')?.addEventListener('click', async () => {
    if (!activeProduct) return;
    if (confirm(`🗑️ Xóa toàn bộ video Lip-Sync đã cache của "${activeProduct.name}"?`)) {
      await clearLipSyncForActiveProduct();
    }
  });

  const chkUseLipSync = document.getElementById('chk-use-lipsync-video');
  if (chkUseLipSync) {
    chkUseLipSync.checked = lipSyncClient.useLipSyncVideo;
    chkUseLipSync.addEventListener('change', (e) => {
      const enabled = e.target.checked;
      if (enabled && speechEngine.vieNeuVoice) selectVieNeu('');
      lipSyncClient.setUseLipSyncFlag(enabled);
      studioSyncChannel?.postMessage({ type: 'TOGGLE_SETTING', key: 'useLipSyncVideo', value: enabled });
    });
  }

  updateLipSyncCacheStatusUI();

  // Export All Scripts to JSON
  document.getElementById('btn-export-script')?.addEventListener('click', () => {
    const jsonStr = exportAllScriptsJSON();
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dincox_shopee_scripts_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  // Import Scripts from JSON File
  const fileInput = document.getElementById('script-file-input');
  document.getElementById('btn-import-script')?.addEventListener('click', () => {
    fileInput?.click();
  });

  fileInput?.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (evt) => {
        const count = importAllScriptsJSON(evt.target.result);
        if (count > 0) {
          selectProduct(activeProduct);
          alert(`🎉 Đã nạp thành công kịch bản mới cho ${count} sản phẩm!`);
        }
      };
      reader.readAsText(file);
    }
  });

  // Reset current script to default
  document.getElementById('btn-regen-script')?.addEventListener('click', () => {
    if (confirm("Khôi phục kịch bản mặc định cho sản phẩm này? Các chỉnh sửa cá nhân sẽ bị xóa.")) {
      resetProductScript(activeProduct.id);
      currentScriptStages = generateScriptForProduct(activeProduct);
      renderScriptTabs();
      renderTimelineSteps();
      loadCurrentStageText();
    }
  });

  document.getElementById('btn-play-full-sequence')?.addEventListener('click', () => playScriptSequence());
  document.getElementById('btn-start-record')?.addEventListener('click', toggleVideoRecording);

  document.getElementById('btn-download-video')?.addEventListener('click', () => {
    if (recordedBlob) {
      const prodId = activeProduct ? (activeProduct.id || 'san_pham') : 'video';
      const prefix = canvasRenderer.isTiktokMode() ? 'DinCox_TikTokLive' : 'DinCox_ShopeeLive';
      videoExporter.downloadVideo(recordedBlob, `${prefix}_${prodId}`);
    }
  });

  // Overlay Drag-and-Drop / Randomize / Reset Position Controls (Store Header for Dincox2 + Floating Product Card for all layouts)
  const syncOverlayPos = (type, pos) => {
    if (studioSyncChannel) {
      studioSyncChannel.postMessage({ type, pos });
    }
  };

  document.getElementById('btn-randomize-store-header')?.addEventListener('click', () => {
    if (!canvasRenderer.isDincox2Branch() || canvasRenderer.isTiktokMode()) return;
    const pos = canvasRenderer.randomizeStoreHeaderPosition(true);
    syncOverlayPos('UPDATE_STORE_HEADER_POS', pos);
  });

  document.getElementById('btn-reset-store-header')?.addEventListener('click', () => {
    if (!canvasRenderer.isDincox2Branch() || canvasRenderer.isTiktokMode()) return;
    canvasRenderer.resetStoreHeaderPosition(true);
    syncOverlayPos('UPDATE_STORE_HEADER_POS', null);
  });

  document.getElementById('btn-randomize-product-card')?.addEventListener('click', () => {
    const pos = canvasRenderer.randomizeProductCardPosition(true);
    syncOverlayPos('UPDATE_PRODUCT_CARD_POS', pos);
  });

  document.getElementById('btn-reset-product-card')?.addEventListener('click', () => {
    canvasRenderer.resetProductCardPosition(true);
    syncOverlayPos('UPDATE_PRODUCT_CARD_POS', null);
  });

  const canvasContainerEl = document.querySelector('.canvas-container');
  if (canvasContainerEl && canvas && !isObsTab) {
    let activeDragTarget = null; // 'storeHeader' | 'productCard' | null
    let dragOffsetX = 0;
    let dragOffsetY = 0;

    const toCanvasCoords = (clientX, clientY) => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return { x: 0, y: 0 };
      return {
        x: ((clientX - rect.left) / rect.width) * canvasRenderer.width,
        y: ((clientY - rect.top) / rect.height) * canvasRenderer.height
      };
    };

    const getDraggableAtPoint = (x, y) => {
      if (canvasRenderer.isPointInStoreHeader(x, y)) {
        return { kind: 'storeHeader', bounds: canvasRenderer.storeHeaderBounds };
      }
      if (canvasRenderer.isPointInProductCard(x, y)) {
        return { kind: 'productCard', bounds: canvasRenderer.productCardBounds };
      }
      return null;
    };

    canvasContainerEl.addEventListener('pointerdown', (e) => {
      const pt = toCanvasCoords(e.clientX, e.clientY);
      const hit = getDraggableAtPoint(pt.x, pt.y);
      if (!hit || !hit.bounds) return;

      activeDragTarget = hit.kind;
      canvasRenderer.isDraggingStoreHeader = activeDragTarget === 'storeHeader';
      canvasRenderer.isDraggingProductCard = activeDragTarget === 'productCard';
      dragOffsetX = pt.x - hit.bounds.x;
      dragOffsetY = pt.y - hit.bounds.y;
      canvasContainerEl.style.cursor = 'grabbing';
      if (typeof canvasContainerEl.setPointerCapture === 'function') {
        try { canvasContainerEl.setPointerCapture(e.pointerId); } catch (err) {}
      }
      e.preventDefault();
    });

    canvasContainerEl.addEventListener('pointermove', (e) => {
      const pt = toCanvasCoords(e.clientX, e.clientY);
      if (activeDragTarget === 'storeHeader') {
        const pos = canvasRenderer.setStoreHeaderPosition(pt.x - dragOffsetX, pt.y - dragOffsetY, false);
        syncOverlayPos('UPDATE_STORE_HEADER_POS', pos);
        e.preventDefault();
      } else if (activeDragTarget === 'productCard') {
        const pos = canvasRenderer.setProductCardPosition(pt.x - dragOffsetX, pt.y - dragOffsetY, false);
        syncOverlayPos('UPDATE_PRODUCT_CARD_POS', pos);
        e.preventDefault();
      } else {
        canvasContainerEl.style.cursor = getDraggableAtPoint(pt.x, pt.y) ? 'grab' : '';
      }
    });

    const endOverlayDrag = (e) => {
      if (!activeDragTarget) return;
      const finishedTarget = activeDragTarget;
      activeDragTarget = null;
      canvasRenderer.isDraggingStoreHeader = false;
      canvasRenderer.isDraggingProductCard = false;
      canvasContainerEl.style.cursor = 'grab';

      if (finishedTarget === 'storeHeader' && canvasRenderer.storeHeaderPos) {
        const pos = canvasRenderer.setStoreHeaderPosition(
          canvasRenderer.storeHeaderPos.x,
          canvasRenderer.storeHeaderPos.y,
          true
        );
        syncOverlayPos('UPDATE_STORE_HEADER_POS', pos);
      } else if (finishedTarget === 'productCard' && canvasRenderer.productCardPos) {
        const pos = canvasRenderer.setProductCardPosition(
          canvasRenderer.productCardPos.x,
          canvasRenderer.productCardPos.y,
          true
        );
        syncOverlayPos('UPDATE_PRODUCT_CARD_POS', pos);
      }

      if (typeof canvasContainerEl.releasePointerCapture === 'function') {
        try { canvasContainerEl.releasePointerCapture(e.pointerId); } catch (err) {}
      }
    };

    canvasContainerEl.addEventListener('pointerup', endOverlayDrag);
    canvasContainerEl.addEventListener('pointercancel', endOverlayDrag);
  }

  document.getElementById('btn-obs-mode')?.addEventListener('click', () => {
    const obsUrl = buildObsOverlayUrl();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(obsUrl);
    }
    const modeLabel = canvasRenderer.isTiktokMode() ? '🎵 TIKTOK LIVE AI' : '🛒 SHOPEE LIVE';
    alert(`✅ ĐÃ SAO CHÉP LINK OBS OVERLAY (${modeLabel}) VÀO CLIPBOARD!\n\nLink OBS chuyên dụng (đã kèm toàn bộ cấu hình hiện tại):\n${obsUrl}\n\nHướng dẫn kết nối vào OBS:\n1. Mở phần mềm OBS ➔ Ô Sources ➔ Bấm dấu "+" ➔ Chọn "Browser".\n2. Dán đường link trên vào ô URL.\n3. Điền Width: 1080, Height: 1920 ➔ Bấm OK.\n\n💡 Lưu ý: Nếu bạn vừa đổi chế độ hoặc cài đặt mới cho OBS Browser Source, hãy bấm copy lại link OBS hoặc dùng nút "🖥️ Pop-out OBS" để đồng bộ real-time!`);
  });

  // Pop-out OBS Overlay in a dedicated separate browser window
  let obsPopupWindow = null;
  document.getElementById('btn-obs-popout')?.addEventListener('click', () => {
    const obsUrl = buildObsOverlayUrl();

    // If popup already open and not closed, just focus it and push live state
    if (obsPopupWindow && !obsPopupWindow.closed) {
      studioSyncChannel?.postMessage({ type: 'SYNC_STUDIO_STATE', state: getStudioStateSnapshot() });
      obsPopupWindow.focus();
      return;
    }

    // Calculate popup size — 9:16 ratio, half of 1080x1920 = 540x960
    // Position near top-right corner so it doesn't overlap the main studio
    const popW = 540;
    const popH = 960;
    const screenLeft = window.screenLeft ?? window.screenX;
    const screenTop = window.screenTop ?? window.screenY;
    const left = screenLeft + window.outerWidth + 20;
    const top = screenTop;

    obsPopupWindow = window.open(
      obsUrl,
      'DinCox_OBS_Overlay',
      `width=${popW},height=${popH},left=${left},top=${top},resizable=yes,scrollbars=no,toolbar=no,menubar=no,location=no,status=no`
    );

    if (!obsPopupWindow) {
      alert('⚠️ Popup bị chặn bởi trình duyệt!\n\nVui lòng bấm "Cho phép popup" ở thanh địa chỉ rồi thử lại.\nHoặc vào Settings > Privacy > Pop-ups and redirects > Thêm site này vào danh sách cho phép.');
      return;
    }

    // Notify user 
    const btn = document.getElementById('btn-obs-popout');
    if (btn) {
      const origHTML = btn.innerHTML;
      btn.innerHTML = `<i data-lucide="check-circle"></i> ✅ OBS Đang Mở`;
      btn.style.background = 'linear-gradient(135deg, #059669, #10b981)';
      createIcons({ icons });

      // Monitor popup close to reset button
      const pollTimer = setInterval(() => {
        if (obsPopupWindow.closed) {
          clearInterval(pollTimer);
          btn.innerHTML = origHTML;
          btn.style.background = 'linear-gradient(135deg, #7c3aed, #a855f7)';
          createIcons({ icons });
          obsPopupWindow = null;
        }
      }, 1000);
    }
  });


  // Custom Product Form Toggle & Tabs
  document.getElementById('toggle-custom-product')?.addEventListener('click', () => {
    document.getElementById('custom-product-form')?.classList.toggle('hidden');
  });

  const tabSingle = document.getElementById('tab-single-prod');
  const tabBatch = document.getElementById('tab-batch-prod');
  const singleContainer = document.getElementById('single-prod-container');
  const batchContainer = document.getElementById('batch-prod-container');

  tabSingle?.addEventListener('click', () => {
    tabSingle.classList.add('active');
    tabBatch?.classList.remove('active');
    singleContainer?.classList.remove('hidden');
    batchContainer?.classList.add('hidden');
  });

  tabBatch?.addEventListener('click', () => {
    tabBatch.classList.add('active');
    tabSingle?.classList.remove('active');
    batchContainer?.classList.remove('hidden');
    singleContainer?.classList.add('hidden');
  });

  // Custom MC Video MP4 Upload Reader
  document.getElementById('mc-video-file')?.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) {
      file.arrayBuffer().then(async (buffer) => {
        const blob = new Blob([buffer], { type: file.type });
        // Save to IndexedDB (no size limit, shared across tabs)
        await videoCacheDB.set('default_mc_video', blob);
        // Create blob URL for immediate local playback
        const blobUrl = URL.createObjectURL(blob);
        presenterEngine.loadVideoSource(blobUrl);
        // Mark in localStorage that IDB has the video (lightweight flag)
        localStorage.setItem('dincox_custom_mc_video', 'idb:default_mc_video');
        // Notify OBS tab to reload from IDB (no data transfer)
        studioSyncChannel?.postMessage({ type: 'RELOAD_DEFAULT_VIDEO' });
        alert("🎥 Đã nạp thành công Video MP4 MC Người Thật! Video sẽ tự động lặp trên khung Shopee Live 9:16 và đồng bộ trực tiếp sang OBS.");
      }).catch(err => {
        console.warn('MC video save failed:', err);
        alert('⚠️ Không thể lưu video. Vui lòng thử lại.');
      });
    }
  });
  document.getElementById('cust-img-file')?.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (evt) => {
        customUploadedImageDataUrl = evt.target.result;
        const previewBox = document.getElementById('cust-img-preview');
        if (previewBox) {
          previewBox.innerHTML = `<img src="${customUploadedImageDataUrl}" alt="Preview">`;
          previewBox.classList.remove('hidden');
        }
      };
      reader.readAsDataURL(file);
    }
  });

  // 1-Click Shopee Official Store Importer
  document.getElementById('btn-import-shopee')?.addEventListener('click', () => {
    const count = importShopeeOfficialCatalog();
    renderProductList();
    if (DINCOX_PRODUCTS.length > 0) {
      selectProduct(DINCOX_PRODUCTS[DINCOX_PRODUCTS.length - 1]);
    }
    alert(`⚡ Đã import thành công ${count} sản phẩm mới từ Shopee Mall DinCox Official Store!`);
  });

  // 1-Click dincox.com Web Importer
  document.getElementById('btn-import-web')?.addEventListener('click', () => {
    const count = importWebDincoxCatalog();
    renderProductList();
    if (DINCOX_PRODUCTS.length > 0) {
      selectProduct(DINCOX_PRODUCTS[DINCOX_PRODUCTS.length - 1]);
    }
    alert(`🌐 Đã load thành công ${count} sản phẩm trực tiếp từ trang web dincox.com!`);
  });

  // Export All Products Catalog to JSON (Master Brand unchanged)
  const btnExportProdJson = document.getElementById('btn-export-prod-json');
  if (btnExportProdJson) {
    btnExportProdJson.addEventListener('click', () => {
      const jsonStr = exportAllProductsCatalogJSON();
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `dincox_products_catalog_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  // Export Signed JSON Catalog (7-day expiry) - Only visible for Master Admin
  const btnExportSignedJson = document.getElementById('btn-export-signed-json');
  if (btnExportSignedJson) {
    btnExportSignedJson.addEventListener('click', async () => {
      const isAdmin = await isCurrentSessionAdmin();
      if (!isAdmin) {
        alert("🔒 Chỉ tài khoản Master Admin mới có quyền xuất tệp JSON đã ký!");
        return;
      }
      const targetBrand = prompt(
        "🔐 Nhập tên Brand phụ được phép nạp tệp JSON này (VD: Dincox2):\n(Mỗi tệp xuất ra sẽ có chữ ký bảo mật và tự động hết hạn sau 7 ngày)",
        "Dincox2"
      );
      if (!targetBrand || !targetBrand.trim()) return;

      const rawProducts = JSON.parse(exportAllProductsCatalogJSON());
      const signedObj = await signCatalogProductsForBrand(rawProducts, targetBrand.trim(), 7);
      const jsonStr = JSON.stringify(signedObj, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const safeBrand = targetBrand.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      a.download = `dincox_signed_${safeBrand}_7d_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);

      const expDateStr = new Date(signedObj.expiresAt).toLocaleString('vi-VN');
      alert(`✅ Đã xuất tệp JSON đã ký cho "${targetBrand.trim()}"!\n\n⏳ Thời hạn sử dụng: 7 ngày (Hết hạn lúc: ${expDateStr})`);
    });
  }

  // Import Products Catalog from JSON File
  const prodFileInput = document.getElementById('prod-json-file-input');
  const btnImportProdJson = document.getElementById('btn-import-prod-json');
  if (btnImportProdJson && prodFileInput) {
    btnImportProdJson.addEventListener('click', () => {
      prodFileInput.click();
    });

    prodFileInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) {
        const reader = new FileReader();
        reader.onload = async (evt) => {
          const rawContent = evt.target.result;
          const isAdmin = await isCurrentSessionAdmin();
          const currentBrand = getStudioBrandName();
          const enforceSignature = !isAdmin && shouldEnforceSignatureForBrand(currentBrand);

          let contentToImport = rawContent;
          let extraMsg = '';

          // Only enforce 7-day Signed JSON verification when required for the active sub-brand (Master DinCox unaffected;
          // Dincox2 is only checked on 7-day cycle dates starting 20/11/2026 -> 27/11, 04/12, 11/12...)
          if (enforceSignature) {
            const verifyRes = await verifySignedCatalogJSON(rawContent, currentBrand);
            if (!verifyRes.valid) {
              alert(verifyRes.message);
              return;
            }
            contentToImport = JSON.stringify(verifyRes.parsed.products);
            const expDateStr = new Date(verifyRes.parsed.expiresAt).toLocaleString('vi-VN');
            extraMsg = `\n⏳ Hạn sử dụng tệp: đến ${expDateStr}`;
          }

          const count = importAllProductsCatalogJSON(contentToImport);
          if (count > 0) {
            renderProductList();
            if (DINCOX_PRODUCTS.length > 0) {
              selectProduct(DINCOX_PRODUCTS[0]);
            }
            alert(`🎉 Đã nạp thành công ${count} sản phẩm mới từ tệp JSON!${extraMsg}`);
          }
        };
        reader.readAsText(file);
        e.target.value = '';
      }
    });
  }

  // Clear/Reset All Products Catalog
  const btnResetCatalog = document.getElementById('btn-reset-catalog');
  if (btnResetCatalog) {
    btnResetCatalog.addEventListener('click', () => {
      if (confirm("⚠️ Bạn có chắc chắn muốn xóa toàn bộ sản phẩm khỏi danh sách?")) {
        clearAllProductsFromCatalog();
        renderProductList();
        alert("🧹 Đã xóa toàn bộ sản phẩm! Bạn có thể thêm sản phẩm mới thủ công hoặc import lại.");
      }
    });
  }

  // Single Product Adder
  document.getElementById('btn-apply-custom')?.addEventListener('click', () => {
    const name = document.getElementById('cust-name')?.value || 'Giày DinCox Mới';
    const orig = parseInt(document.getElementById('cust-orig-price')?.value, 10) || 750000;
    const sale = parseInt(document.getElementById('cust-sale-price')?.value, 10) || 450000;
    const feat = document.getElementById('cust-feature')?.value || 'Lót Latex Memory Foam siêu êm';

    const customProd = {
      id: 'custom_' + Date.now(),
      enabled: true,
      name,
      code: 'DC-CUST-' + Math.floor(Math.random() * 90 + 10),
      category: 'Giày DinCox Tùy Chỉnh',
      originalPrice: orig,
      salePrice: sale,
      discountPercent: Math.round(((orig - sale) / orig) * 100),
      voucherCode: 'DINCOX50K',
      voucherValue: '50.000đ',
      image: customUploadedImageDataUrl || './assets/dincox_dc47.png',
      stockCount: 10,
      features: [feat, 'Công nghệ đế cao su lưu hóa (Vulcanized) 100% bám đường', 'Bảo hành 12 tháng chính hãng Shopee Mall']
    };

    addProductToCatalog(customProd);
    renderProductList();
    selectProduct(customProd);

    // Reset inputs
    if (document.getElementById('cust-name')) document.getElementById('cust-name').value = '';
    if (document.getElementById('cust-orig-price')) document.getElementById('cust-orig-price').value = '';
    if (document.getElementById('cust-sale-price')) document.getElementById('cust-sale-price').value = '';
    if (document.getElementById('cust-feature')) document.getElementById('cust-feature').value = '';
    if (document.getElementById('cust-img-file')) document.getElementById('cust-img-file').value = '';
    document.getElementById('cust-img-preview')?.classList.add('hidden');
    customUploadedImageDataUrl = null;
  });

  // Batch List Importer
  document.getElementById('btn-apply-batch')?.addEventListener('click', () => {
    const rawText = document.getElementById('batch-text-input')?.value || '';
    const parsed = parseBatchProductsList(rawText);
    if (parsed.length > 0) {
      renderProductList();
      selectProduct(parsed[0]);
      alert(`🎉 Đã import thành công danh sách ${parsed.length} mẫu giày mới vào hệ thống!`);
      if (document.getElementById('batch-text-input')) document.getElementById('batch-text-input').value = '';
    } else {
      alert("Vui lòng nhập đúng định dạng: Tên Giày | Giá Gốc | Giá Live | Tính Năng");
    }
  });

  // Edit Modal Controls
  document.getElementById('btn-close-modal')?.addEventListener('click', closeEditModal);
  document.getElementById('btn-save-edit-prod')?.addEventListener('click', saveEditModal);
  document.getElementById('edit-prod-video-file')?.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) {
      currentEditProductVideoBlob = file;
      currentEditProductVideoUrl = `idb:product_video_${document.getElementById('edit-prod-id')?.value}`;
      const statusEl = document.getElementById('edit-prod-video-status');
      if (statusEl) {
        statusEl.innerText = `✅ Đã chọn tệp: ${file.name} (${(file.size / (1024 * 1024)).toFixed(1)}MB). Bấm "Lưu Thay Đổi" để nạp!`;
        statusEl.style.color = '#ff7a45';
      }
    }
  });

  // Direct Shopee RTMP Broadcaster Controls
  const btnStartRtmp = document.getElementById('btn-start-rtmp');
  const btnStopRtmp = document.getElementById('btn-stop-rtmp');
  const statusBadge = document.getElementById('rtmp-status-badge');
  const keyInput = document.getElementById('rtmp-key-input');

  // Auto-restore saved Stream Key from localStorage
  const savedKey = localStorage.getItem('dincox_shopee_stream_key');
  if (savedKey && keyInput) {
    keyInput.value = savedKey;
  }

  if (btnStartRtmp && btnStopRtmp) {
    btnStartRtmp.addEventListener('click', async () => {
      const url = document.getElementById('rtmp-url-input').value;
      const key = keyInput.value.trim();

      if (!key) {
        alert("⚠️ Vui lòng nhập Mã Khóa Luồng (Stream Key) lấy từ Shopee Live Seller Center!");
        return;
      }

      if (speechEngine.vieNeuVoice && !isSequencePlaying && !await prepareVoiceBeforeStart()) return;
      // Save key for future sessions
      localStorage.setItem('dincox_shopee_stream_key', key);

      rtmpStreamer.setCredentials(url, key);
      canvasRenderer.forceCanvasBlit = true;
      const success = rtmpStreamer.startStream((status, msg) => {
        statusBadge.className = 'rtmp-status-badge';
        if (status === 'LIVE') {
          statusBadge.classList.add('status-live');
          statusBadge.innerText = '🔴 ĐANG PHÁT LIVE SHOPEE';
          btnStartRtmp.classList.add('hidden');
          btnStopRtmp.classList.remove('hidden');
        } else if (status === 'ERROR') {
          canvasRenderer.forceCanvasBlit = canvasRenderer.performanceMode === 'standard';
          statusBadge.classList.add('status-error');
          statusBadge.innerText = '⚠️ ' + msg;
        } else {
          canvasRenderer.forceCanvasBlit = canvasRenderer.performanceMode === 'standard';
          statusBadge.classList.add('status-idle');
          statusBadge.innerText = '● ' + msg;
          btnStartRtmp.classList.remove('hidden');
          btnStopRtmp.classList.add('hidden');
        }
      });

      if (success && !isSequencePlaying) {
        playScriptSequence(true, true);
      } else if (!success) {
        canvasRenderer.forceCanvasBlit = canvasRenderer.performanceMode === 'standard';
      }
    });

    btnStopRtmp.addEventListener('click', () => {
      canvasRenderer.forceCanvasBlit = canvasRenderer.performanceMode === 'standard';
      rtmpStreamer.stopStream();
      btnStartRtmp.classList.remove('hidden');
      btnStopRtmp.classList.add('hidden');
    });
  }

  // 1-Click BAT File Generator & Copy FFmpeg Command (CPU ~0% Streaming without OBS)
  const btnDownloadBat = document.getElementById('btn-download-bat');
  const btnCopyFfmpegCmd = document.getElementById('btn-copy-ffmpeg-cmd');

  if (btnDownloadBat) {
    btnDownloadBat.addEventListener('click', () => {
      const url = document.getElementById('rtmp-url-input')?.value.trim() || 'rtmp://live.shopee.vn/live/';
      const key = keyInput?.value.trim() || '';

      if (!key) {
        alert("⚠️ Vui lòng nhập Khóa Luồng (Stream Key) từ Shopee Live vào ô bên trên trước khi tải file .bat!");
        keyInput?.focus();
        return;
      }

      localStorage.setItem('dincox_shopee_stream_key', key);

      // Sanitize inputs
      const safeUrl = url.replace(/"/g, '');
      const safeKey = key.replace(/"/g, '');

      const batContent = `@echo off
setlocal enabledelayedexpansion
chcp 65001 >nul
title Shopee Live Streamer - DinCox Studio
color 0A

echo ======================================================================
echo    DINCOX SHOPEE LIVE STREAMER - CHE DO TOI UU CPU ~0%%
echo    Khong can OBS - Truyen luong truc tiep len Shopee Live
echo ======================================================================
echo.

set "RTMP_URL=${safeUrl}"
set "STREAM_KEY=${safeKey}"

:: 1. Kiem tra file ffmpeg.exe trong thu muc hoac he thong
set "FFMPEG_CMD=ffmpeg"
if exist "ffmpeg.exe" (
    set "FFMPEG_CMD=ffmpeg.exe"
    goto CHECK_VIDEO
)

where ffmpeg >nul 2>nul
if not errorlevel 1 goto CHECK_VIDEO

echo [CANH BAO] Khong tim thay ffmpeg tren may tinh!
echo Vui long bo file ffmpeg.exe vao chung thu muc nay hoac cai bang lenh:
echo winget install Gyan.FFmpeg
echo.
echo Link tai truc tiep: https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip
echo.
pause
exit /b

:CHECK_VIDEO
:: 2. Tu dong tim file video trong thu muc
set "VIDEO_FILE="
for %%f in (*.mp4 *.webm *.mkv *.mov) do (
    if not defined VIDEO_FILE set "VIDEO_FILE=%%f"
)

if defined VIDEO_FILE goto FOUND_VIDEO

echo [CANH BAO] Khong tim thay file video [.mp4 hoac .webm] nao trong thu muc!
echo Vui long bo file video da xuat tu DinCox Studio vao day.
echo.
pause
exit /b

:FOUND_VIDEO
echo [OK] Phat hien video: %VIDEO_FILE%
echo [OK] Server Shopee:   %RTMP_URL%
echo ======================================================================
echo.
echo CHON CHE DO HOAT DONG:
echo [1] Phat Video Co San [Video tu dong loop + Am thanh dong goi san]
echo [2] LIVE TUONG TAC REAL-TIME [Video loop + Thu am thanh Web Studio]
echo [3] Chuyen doi WebM sang MP4 chuan Shopee [Chi chay 1 lan - CPU = 0%%]
echo.
set "MODE_CHOICE=1"
set /p "MODE_CHOICE=Nhap lua chon cua ban (1, 2 hoac 3, mac dinh la 1): "

if "%MODE_CHOICE%"=="2" goto MODE_LIVE_INTERACTIVE
if "%MODE_CHOICE%"=="3" goto MODE_CONVERT_MP4

:MODE_VIDEO_PACKAGE
echo.
echo [CHE DO 1] Dang phat video len Shopee Live...
echo [INFO] Nhan Ctrl + C de dung phat live bat ky luc nao.
echo ======================================================================
echo.

for %%A in ("%VIDEO_FILE%") do set "EXT=%%~xA"
if /i "%EXT%"==".mp4" (
    echo [INFO] Phat hien file MP4 chuan - Kich hoat Stream Copy 0%% CPU...
    %FFMPEG_CMD% -thread_queue_size 1024 -stream_loop -1 -re -i "%VIDEO_FILE%" -c copy -flvflags no_duration_filesize -f flv "%RTMP_URL%%STREAM_KEY%"
) else (
    echo [INFO] Phat hien file WebM - Tu dong scale 720p H.264 de dam bao speed ^>= 1.0x...
    %FFMPEG_CMD% -thread_queue_size 1024 -stream_loop -1 -re -i "%VIDEO_FILE%" -vf "scale=720:1280" -c:v libx264 -preset ultrafast -tune zerolatency -threads 0 -pix_fmt yuv420p -g 60 -b:v 2000k -c:a aac -b:a 128k -ar 44100 -flvflags no_duration_filesize -f flv "%RTMP_URL%%STREAM_KEY%"
)
goto END_SCRIPT

:MODE_CONVERT_MP4
echo.
echo ======================================================================
echo DANG CHUYEN DOI VIDEO SANG MP4 CHUAN SHOPEE LIVE [H.264 + AAC]...
echo Qua trinh nay chi mat vai giay den 1 phut tuy do dai video.
echo ======================================================================
echo.
%FFMPEG_CMD% -i "%VIDEO_FILE%" -vf "scale=720:1280" -c:v libx264 -preset fast -threads 0 -pix_fmt yuv420p -g 60 -b:v 2500k -c:a aac -b:a 128k -ar 44100 -y "video_shopee_ready.mp4"
if errorlevel 1 (
    echo.
    echo [LOI] Chuyen doi that bai!
    pause
    exit /b
)
echo.
echo [THANH CONG!] Da tao xong file: "video_shopee_ready.mp4"
echo Tu bay gio ban co the mo lai file bat nay va chon 1 hoac 2 de Live voi CPU = 0%% tuyet doi!
echo.
pause
exit /b

:MODE_LIVE_INTERACTIVE
echo.
echo ======================================================================
echo [CHE DO 2] LIVE TUONG TAC REAL-TIME
echo Video se chay lap lai 0%% CPU, am thanh duoc thu truc tiep tu Web Studio!
echo.
echo Dang tu dong quet thiet bi am thanh tren may tinh cua ban...

del /f /q "%temp%\\dincox_audio_raw.txt" 2>nul
del /f /q "%temp%\\dincox_audio.txt" 2>nul
%FFMPEG_CMD% -list_devices true -f dshow -i dummy 2> "%temp%\\dincox_audio_raw.txt"
type "%temp%\\dincox_audio_raw.txt" | findstr /i "(audio)" > "%temp%\\dincox_audio.txt"

set COUNT=0
set "RECOMMENDED_IDX=1"

for /f "usebackq delims=" %%L in ("%temp%\\dincox_audio.txt") do (
    set "LINE=%%L"
    for /f tokens^=2^ delims^=^" %%A in ("!LINE!") do (
        set /a COUNT+=1
        set "DEV_!COUNT!=%%A"
        echo %%A | findstr /i "CABLE Stereo Mix Virtual" >nul
        if not errorlevel 1 (
            set "RECOMMENDED_IDX=!COUNT!"
        )
    )
)

if %COUNT% equ 0 (
    echo [CANH BAO] Khong tim thay thiet bi thu am DirectShow nao!
    echo He thong se thu qua: Stereo Mix
    set "AUDIO_DEVICE=Stereo Mix"
    goto START_STREAM
)

echo.
echo DANH SACH THIET BI AM THANH TIM THAY:
for /l %%i in (1,1,%COUNT%) do (
    if "%%i"=="!RECOMMENDED_IDX!" (
        echo   [%%i] !DEV_%%i!  ^<-- KHUYEN NGHI DUNG
    ) else (
        echo   [%%i] !DEV_%%i!
    )
)
echo ======================================================================
echo.
echo Ban chi can nhan ENTER de chon thiet bi so [!RECOMMENDED_IDX!].
set "DEV_CHOICE=!RECOMMENDED_IDX!"
set /p "DEV_CHOICE=Nhap so thu tu (Chon 1, 2... Nhan Enter chon !RECOMMENDED_IDX!): "

set "AUDIO_DEVICE=!DEV_%DEV_CHOICE%!"
if "!AUDIO_DEVICE!"=="" set "AUDIO_DEVICE=!DEV_%RECOMMENDED_IDX%!"

:START_STREAM
echo.
echo [BAT DAU] Thu am thanh tu: "!AUDIO_DEVICE!" gop voi video "%VIDEO_FILE%"...
echo [MEO] Mo Web Studio va bam Phat Kich Ban de MC doc truc tiep!
echo [INFO] Nhan Ctrl + C de dung phat live bat ky luc nao.
echo ======================================================================
echo.

for %%A in ("%VIDEO_FILE%") do set "EXT=%%~xA"
if /i "%EXT%"==".mp4" (
    echo [INFO] Phat hien file MP4 chuan - Kich hoat Stream Copy 0%% CPU...
    %FFMPEG_CMD% -thread_queue_size 1024 -stream_loop -1 -re -i "%VIDEO_FILE%" -thread_queue_size 1024 -rtbufsize 256M -f dshow -i audio="!AUDIO_DEVICE!" -map 0:v:0 -map 1:a:0 -c:v copy -c:a aac -b:a 128k -ar 44100 -af "aresample=async=1000" -flvflags no_duration_filesize -f flv "%RTMP_URL%%STREAM_KEY%"
) else (
    echo [INFO] Phat hien file WebM - Tu dong scale 720p H.264 de dam bao speed ^>= 1.0x...
    %FFMPEG_CMD% -thread_queue_size 1024 -stream_loop -1 -re -i "%VIDEO_FILE%" -thread_queue_size 1024 -rtbufsize 256M -f dshow -i audio="!AUDIO_DEVICE!" -map 0:v:0 -map 1:a:0 -vf "scale=720:1280" -c:v libx264 -preset ultrafast -tune zerolatency -threads 0 -pix_fmt yuv420p -g 60 -b:v 2000k -maxrate 2000k -bufsize 4000k -c:a aac -b:a 128k -ar 44100 -af "aresample=async=1000" -flvflags no_duration_filesize -f flv "%RTMP_URL%%STREAM_KEY%"
)

if errorlevel 1 goto AUDIO_ERROR
goto END_SCRIPT

:AUDIO_ERROR
echo.
echo [LOI] Khong the ket noi thiet bi am thanh "!AUDIO_DEVICE!"!
echo Huong dan bat Stereo Mix trong Windows:
echo 1. Nhan to hop phim Win + R, go: mmsys.cpl roi nhan Enter.
echo 2. Chuyen sang tab Recording [Thu am].
echo 3. Click chuot phai vao khoang trong, chon Show Disabled Devices.
echo 4. Click chuot phai vao Stereo Mix va chon Enable.
echo [Luu y]: Neu la VPS hoac may khong co Stereo Mix, hay cai phan mem mien phi VB-CABLE Audio.
echo.

:END_SCRIPT
echo.
echo [DA DUNG PHAT LIVE]
pause
`;

      // Enforce CRLF (\r\n) line endings so Windows cmd.exe never desynchronizes byte offsets
      const cleanBatContent = batContent.replace(/\r?\n/g, '\r\n');
      const blob = new Blob([cleanBatContent], { type: 'application/x-bat;charset=utf-8' });
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = dlUrl;
      a.download = 'Chay_Live_Shopee_CPU_0%.bat';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        document.body.removeChild(a);
        URL.revokeObjectURL(dlUrl);
      }, 500);
    });
  }

  if (btnCopyFfmpegCmd) {
    btnCopyFfmpegCmd.addEventListener('click', () => {
      const url = document.getElementById('rtmp-url-input')?.value.trim() || 'rtmp://live.shopee.vn/live/';
      const key = keyInput?.value.trim() || 'STREAM_KEY_SHOPEE';
      if (key && key !== 'STREAM_KEY_SHOPEE') {
        localStorage.setItem('dincox_shopee_stream_key', key);
      }

      const cmd = `ffmpeg -thread_queue_size 1024 -stream_loop -1 -re -i live.mp4 -c:v libx264 -preset ultrafast -tune zerolatency -pix_fmt yuv420p -g 60 -b:v 2500k -c:a aac -b:a 128k -ar 44100 -flvflags no_duration_filesize -f flv "${url}${key}"`;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(cmd);
        const origHtml = btnCopyFfmpegCmd.innerHTML;
        btnCopyFfmpegCmd.innerHTML = `<i data-lucide="check"></i> Đã Copy!`;
        createIcons({ icons });
        setTimeout(() => {
          btnCopyFfmpegCmd.innerHTML = origHtml;
          createIcons({ icons });
        }, 2000);
      } else {
        prompt("Sao chép câu lệnh FFmpeg dưới đây:", cmd);
      }
    });
  }

  // ElevenLabs High Quality Voice Integration Controls
  const toggleElevenLabsBtn = document.getElementById('toggle-elevenlabs');
  const elevenLabsForm = document.getElementById('elevenlabs-form');
  const elevenLabsApiKeyInput = document.getElementById('elevenlabs-api-key');
  const elevenLabsVoiceSelect = document.getElementById('elevenlabs-voice-select');
  const elevenLabsVoiceIdInput = document.getElementById('elevenlabs-voice-id');
  const customVoiceIdContainer = document.getElementById('custom-voice-id-container');
  const elevenLabsModelSelect = document.getElementById('elevenlabs-model');
  const btnFetchElevenVoices = document.getElementById('btn-fetch-eleven-voices');
  const chkUseElevenLabs = document.getElementById('chk-use-elevenlabs');
  const chkConfirmElevenLabs = document.getElementById('chk-confirm-elevenlabs');

  // Restore saved ElevenLabs settings from localStorage
  const savedElevenKey = localStorage.getItem('dincox_elevenlabs_key');
  const savedElevenVoice = localStorage.getItem('dincox_elevenlabs_voice');
  const savedElevenModel = localStorage.getItem('dincox_elevenlabs_model');
  // Force ElevenLabs to OFF (false) on main control page load to protect user credits (never reset from OBS tab)
  if (!isObsTab) {
    localStorage.setItem('dincox_elevenlabs_enabled', 'false');
  }
  const savedElevenEnabled = isObsTab ? (localStorage.getItem('dincox_elevenlabs_enabled') === 'true') : false;
  const savedElevenConfirmVal = localStorage.getItem('dincox_elevenlabs_confirm');
  const savedElevenConfirm = savedElevenConfirmVal === null ? true : (savedElevenConfirmVal === 'true');

  if (savedElevenKey && elevenLabsApiKeyInput) elevenLabsApiKeyInput.value = savedElevenKey;
  if (savedElevenModel && elevenLabsModelSelect) elevenLabsModelSelect.value = savedElevenModel;
  if (chkUseElevenLabs) chkUseElevenLabs.checked = savedElevenEnabled;
  if (chkConfirmElevenLabs) chkConfirmElevenLabs.checked = savedElevenConfirm;

  // Restore Voice Selection
  if (savedElevenVoice && elevenLabsVoiceSelect) {
    const matchingOption = Array.from(elevenLabsVoiceSelect.options).find(opt => opt.value === savedElevenVoice);
    if (matchingOption) {
      elevenLabsVoiceSelect.value = savedElevenVoice;
    } else {
      elevenLabsVoiceSelect.value = 'custom';
      if (customVoiceIdContainer) customVoiceIdContainer.classList.remove('hidden');
      if (elevenLabsVoiceIdInput) elevenLabsVoiceIdInput.value = savedElevenVoice;
    }
  }

  const getEffectiveVoiceId = () => {
    if (!elevenLabsVoiceSelect) return '21m00Tcm4TlvDq8ikWAM';
    if (elevenLabsVoiceSelect.value === 'custom') {
      return elevenLabsVoiceIdInput ? elevenLabsVoiceIdInput.value.trim() : '';
    }
    return elevenLabsVoiceSelect.value;
  };

  const updateElevenLabsSettings = (broadcast = !isObsTab) => {
    const apiKey = elevenLabsApiKeyInput ? elevenLabsApiKeyInput.value.trim() : '';
    const voiceId = getEffectiveVoiceId();
    const modelId = elevenLabsModelSelect ? elevenLabsModelSelect.value : 'eleven_multilingual_v2';
    const enabled = chkUseElevenLabs ? chkUseElevenLabs.checked : false;
    const confirmBeforeApiCall = chkConfirmElevenLabs ? chkConfirmElevenLabs.checked : true;

    if (!isObsTab) {
      localStorage.setItem('dincox_elevenlabs_key', apiKey);
      localStorage.setItem('dincox_elevenlabs_voice', voiceId);
      localStorage.setItem('dincox_elevenlabs_model', modelId);
      localStorage.setItem('dincox_elevenlabs_enabled', enabled ? 'true' : 'false');
      localStorage.setItem('dincox_elevenlabs_confirm', confirmBeforeApiCall ? 'true' : 'false');
    }

    const config = { apiKey, voiceId, modelId, enabled, confirmBeforeApiCall };
    speechEngine.setElevenLabsConfig(config);
    if (broadcast && studioSyncChannel && !isObsTab) {
      studioSyncChannel.postMessage({ type: 'UPDATE_ELEVENLABS_CONFIG', config });
    }

    const statusEl = document.getElementById('elevenlabs-live-status');
    if (statusEl) {
      if (enabled && apiKey) {
        let voiceName = voiceId;
        if (elevenLabsVoiceSelect && elevenLabsVoiceSelect.selectedOptions[0]) {
          voiceName = elevenLabsVoiceSelect.selectedOptions[0].text;
        }
        statusEl.className = 'elevenlabs-status-badge status-active';
        statusEl.style.color = '#10b981';
        statusEl.innerHTML = `🟢 Đang dùng ElevenLabs AI: <strong>${voiceName}</strong>`;
      } else if (enabled && !apiKey) {
        statusEl.className = 'elevenlabs-status-badge status-warning';
        statusEl.style.color = '#f59e0b';
        statusEl.innerHTML = `⚠️ Vui lòng nhập API Key ElevenLabs bên trên để kích hoạt giọng AI siêu thực`;
      } else {
        statusEl.className = 'elevenlabs-status-badge status-idle';
        statusEl.style.color = '#9ca3af';
        statusEl.innerHTML = `⚪ ElevenLabs đang tắt`;
      }
    }
  };

  // Bind Real-Time Cache / Credit Status Callback
  speechEngine.onStatusCallback = (info) => {
    const statusEl = document.getElementById('elevenlabs-live-status');
    if (!statusEl) return;

    if (info.isCache) {
      statusEl.className = 'elevenlabs-status-badge status-active';
      statusEl.style.color = '#10b981';
      statusEl.innerHTML = `⚡ <strong>[CACHE HIT - 0 CREDIT]</strong> Phát từ ${info.source}`;
    } else {
      statusEl.className = 'elevenlabs-status-badge status-warning';
      statusEl.style.color = '#f59e0b';
      statusEl.innerHTML = `📡 <strong>[API CALL - ~${info.costCredits} Credits]</strong> Gọi ElevenLabs API & Lưu Cache`;
    }
  };

  const connect = document.getElementById('vieneu-connect');
  const picker = document.getElementById('vieneu-voice');
  const status = document.getElementById('vieneu-status');
  const playbackState = document.getElementById('vieneu-playback-state');
  const voiceKey = 'dincox_vieneu_voice';
  const lastVoiceKey = 'dincox_vieneu_last_voice';
  const savedVieNeuVoice = () => localStorage.getItem(lastVoiceKey) || localStorage.getItem(voiceKey) || '';
  function showSavedVieNeuVoice() {
    const voice = savedVieNeuVoice();
    if (voice && !Array.from(picker.options).some(option => option.value === voice)) {
      picker.add(new Option('Dùng giọng VieNeu đã lưu · ' + voice, voice));
    }
  }
  const mode = document.getElementById('vieneu-mode');
  mode.value = localStorage.getItem('dincox_vieneu_mode') === 'all' ? 'all' : 'fast';
  mode.addEventListener('change', () => {
    localStorage.setItem('dincox_vieneu_mode', mode.value);
    cancelUpcoming();
    warmOpening();
  });
  function report(message, error = false) {
    status.textContent = message;
    status.classList.toggle('error', error);
    playbackState.hidden = !speechEngine.vieNeuVoice;
    playbackState.textContent = message;
    playbackState.classList.toggle('error', error);
  }
  let warmTimer;
  let warmId = 0;
  scheduleVieNeuOpening = (delay = 450) => {
    clearTimeout(warmTimer);
    if (!speechEngine.vieNeuVoice || isSequencePlaying || isObsTab || mode.value !== 'fast') return;
    warmTimer = setTimeout(() => {
      if (document.getElementById('auth-lock-overlay')?.classList.contains('hidden')) warmOpening();
    }, delay);
  };
  async function warmOpening() {
    clearTimeout(warmTimer);
    const voice = speechEngine.vieNeuVoice;
    if (!voice || mode.value !== 'fast' || isSequencePlaying || speechEngine.isSpeaking || isObsTab || voicePreparation) return;
    const first = productNarrations().next().value;
    if (!first) return;
    const id = ++warmId;
    report('Đang chuẩn bị lời đọc · ' + first.name);
    const clip = await prefetchClips([first.text, ...upcomingVoiceTexts()], voice);
    if (id !== warmId || voice !== speechEngine.vieNeuVoice || mode.value !== 'fast' || isSequencePlaying || speechEngine.isSpeaking || voicePreparation) return;
    report(clip ? 'Sẵn sàng phát · ' + first.name : 'Chưa tạo được lời đọc. Bấm phát để thử lại.', !clip);
  }
  function selectVieNeu(voice) {
    const previousVoice = speechEngine.vieNeuVoice;
    if (voice !== previousVoice) cancelUpcoming();
    if (!isObsTab) {
      const lastVoice = voice || previousVoice;
      if (lastVoice) localStorage.setItem(lastVoiceKey, lastVoice);
      localStorage.setItem(voiceKey, voice);
    }
    speechEngine.vieNeuVoice = voice;
    showSavedVieNeuVoice();
    picker.value = voice;
    if (voice && chkUseElevenLabs.checked) {
      chkUseElevenLabs.checked = false;
      updateElevenLabsSettings();
    }
    report(voice ? 'Đang dùng VieNeu · ' + voice : 'Đã tắt VieNeu');
  }
  async function connectVieNeu(restore = false) {
    connect.disabled = picker.disabled = chkUseElevenLabs.disabled = true;
    report('Đang kết nối…');
    try {
      const voices = await getVieNeuVoices();
      picker.length = 1;
      for (const [id, label] of voices) picker.add(new Option(label, id));
      showSavedVieNeuVoice();
      const activeVoice = speechEngine.vieNeuVoice;
      if (restore) {
        picker.value = activeVoice;
        if (activeVoice) scheduleVieNeuOpening();
        return;
      }
      const saved = activeVoice || savedVieNeuVoice();
      selectVieNeu(voices.find(([id]) => id === saved)?.[0]
        || voices.find(([id]) => id === 'Mai Anh')?.[0] || voices[0][0]);
      report('Đã kết nối · ' + voices.length + ' giọng · 48 kHz');
      connect.textContent = 'Kết nối lại';
      warmOpening();
    } catch {
      report('Chưa kết nối được. Kiểm tra máy chủ 127.0.0.1:8765 và quyền truy cập mạng cục bộ.', true);
    } finally {
      connect.disabled = picker.disabled = chkUseElevenLabs.disabled = false;
    }
  }
  speechEngine.playVieNeu = async options => {
    let started = false;
    const stopped = () => report('Đã dừng VieNeu');
    options.signal.addEventListener('abort', stopped, { once: true });
    const fast = mode.value === 'fast';
    ++warmId;
    clearTimeout(warmTimer);
    const waitingSince = performance.now();
    const waiting = setInterval(() => {
      if (!started && !options.signal.aborted) {
        const seconds = Math.floor((performance.now() - waitingSince) / 1000);
        report('Đang chờ VieNeu tạo lời đọc · ' + seconds + ' giây');
      }
    }, 1000);
    report('Đang chuẩn bị lời đọc · ' + options.voice);
    try {
      videoExporter.initAudioContext();
      await playVieNeu({
        ...options, context: videoExporter.audioContext, mix: videoExporter.masterMixGain,
        onState(state) {
          if (state === 'paused') {
            report('Âm thanh tạm ngưng. Nhấn vào trang để tiếp tục từ vị trí đang đọc.', true);
          } else {
            report('Đang phát · ' + options.voice);
          }
        },
        onBuffered() {
          if (isSequencePlaying && fast && mode.value === 'fast' && options.voice === speechEngine.vieNeuVoice) {
            try { prefetchClips(upcomingVoiceTexts(), options.voice); }
            catch (error) { console.warn('VieNeu prefetch failed', error); }
          }
        },
        onStart() {
          started = true;
          clearInterval(waiting);
          report('Đang phát · ' + options.voice);
          options.onStart();
        }
      });
      if (!options.signal.aborted) report('Đã đọc xong · ' + options.voice);
    } catch (error) {
      if (!options.signal.aborted) {
        const reason = 'VieNeu bận hoặc mất kết nối.';
        report(started ? 'VieNeu bị gián đoạn.' : reason + ' Dùng giọng trình duyệt, có thể thiếu tiếng khi ghi hình.', true);
      }
      throw error;
    } finally {
      clearInterval(waiting);
      options.signal.removeEventListener('abort', stopped);
    }
  };
  picker.addEventListener('change', () => {
    selectVieNeu(picker.value);
    warmOpening();
  });
  connect.addEventListener('click', () => connectVieNeu());
  chkUseElevenLabs.addEventListener('change', () => {
    if (chkUseElevenLabs.checked && speechEngine.vieNeuVoice) selectVieNeu('');
  });
  window.addEventListener('storage', event => {
    if (isObsTab && event.key === 'dincox_vieneu_mode') mode.value = event.newValue;
    if (isObsTab && event.key === voiceKey) speechEngine.vieNeuVoice = event.newValue;
  });
  speechEngine.vieNeuVoice = localStorage.getItem(voiceKey) || '';
  if (speechEngine.vieNeuVoice) {
    showSavedVieNeuVoice();
    picker.value = speechEngine.vieNeuVoice;
    connectVieNeu(true);
  } else {
    showSavedVieNeuVoice();
  }
  updateElevenLabsSettings();

  if (toggleElevenLabsBtn && elevenLabsForm) {
    toggleElevenLabsBtn.addEventListener('click', () => {
      elevenLabsForm.classList.toggle('hidden');
    });
  }

  if (elevenLabsApiKeyInput) {
    elevenLabsApiKeyInput.addEventListener('input', () => {
      updateElevenLabsSettings();
    });
  }

  if (chkUseElevenLabs) {
    chkUseElevenLabs.addEventListener('change', updateElevenLabsSettings);
  }

  if (chkConfirmElevenLabs) {
    chkConfirmElevenLabs.addEventListener('change', updateElevenLabsSettings);
  }

  if (elevenLabsModelSelect) {
    elevenLabsModelSelect.addEventListener('change', updateElevenLabsSettings);
  }

  if (elevenLabsVoiceIdInput) {
    elevenLabsVoiceIdInput.addEventListener('input', updateElevenLabsSettings);
  }

  if (elevenLabsVoiceSelect) {
    elevenLabsVoiceSelect.addEventListener('change', () => {
      if (elevenLabsVoiceSelect.value === 'custom') {
        customVoiceIdContainer.classList.remove('hidden');
      } else {
        customVoiceIdContainer.classList.add('hidden');
      }
      updateElevenLabsSettings();
    });
  }

  if (btnFetchElevenVoices) {
    btnFetchElevenVoices.addEventListener('click', async () => {
      const apiKey = elevenLabsApiKeyInput ? elevenLabsApiKeyInput.value.trim() : '';
      if (!apiKey) {
        alert("⚠️ Vui lòng nhập API Key ElevenLabs trước khi tải danh sách giọng!");
        return;
      }

      btnFetchElevenVoices.innerHTML = `<i data-lucide="refresh-cw" class="spin"></i> Đang tải...`;
      const accountVoices = await speechEngine.fetchElevenLabsUserVoices(apiKey, true);
      const sharedViVoices = await speechEngine.fetchElevenLabsVietnameseSharedVoices(apiKey);
      btnFetchElevenVoices.innerHTML = `<i data-lucide="refresh-cw"></i> 🔄 Tải Giọng Account`;
      createIcons({ icons });

      // Remove previous fetched groups if any
      elevenLabsVoiceSelect.querySelectorAll('.fetched-group').forEach(el => el.remove());

      const clonedVoices = accountVoices.filter(v => (v.category || '').toLowerCase().includes('cloned') || (v.category || '').toLowerCase().includes('generated') || (v.category || '').toLowerCase().includes('professional'));
      let totalCount = 0;

      if (clonedVoices.length > 0) {
        const clonedGroup = document.createElement('optgroup');
        clonedGroup.label = "🌟 Giọng Clone Tiếng Việt Trong Account (Voice Lab)";
        clonedGroup.className = "fetched-group";
        clonedGroup.innerHTML = clonedVoices.map(v => `
          <option value="${v.voice_id}">${v.name} (Giọng Clone Của Bạn)</option>
        `).join('');
        elevenLabsVoiceSelect.insertBefore(clonedGroup, elevenLabsVoiceSelect.firstChild);
        totalCount += clonedVoices.length;
      }

      if (sharedViVoices && sharedViVoices.length > 0) {
        const viGroup = document.createElement('optgroup');
        viGroup.label = "🇻🇳 Giọng Đọc Tiếng Việt Chuẩn (Cộng Đồng ElevenLabs)";
        viGroup.className = "fetched-group";
        viGroup.innerHTML = sharedViVoices.map(v => `
          <option value="${v.voice_id}">${v.name} (Tiếng Việt ${v.gender || 'Native'})</option>
        `).join('');
        elevenLabsVoiceSelect.insertBefore(viGroup, elevenLabsVoiceSelect.firstChild);
        totalCount += sharedViVoices.length;
      }

      if (totalCount > 0) {
        alert(`🎉 Đã nạp thành công ${totalCount} giọng đọc Tiếng Việt & Giọng Clone từ ElevenLabs!`);
        updateElevenLabsSettings();
      } else {
        alert("💡 Gợi ý: Bạn chưa tạo Giọng Clone Tiếng Việt trong tài khoản ElevenLabs!\n\nHướng dẫn: Hãy vào elevenlabs.io/app/voice-lab ➔ Bấm Add Voice ➔ Tải lên 1 đoạn ghi âm giọng bạn (30s) để có Giọng MC Tiếng Việt siêu mượt nhé!");
      }
    });
  }

  // Clear Audio Cache
  const btnClearAudioCache = document.getElementById('btn-clear-audio-cache');
  if (btnClearAudioCache) {
    btnClearAudioCache.addEventListener('click', async () => {
      if (confirm("⚠️ Bạn có chắc muốn xóa tất cả bộ nhớ đệm âm thanh đã lưu trên máy tính?")) {
        await audioCacheDB.clearAll();
        if (speechEngine.audioCache) speechEngine.audioCache.clear();
        alert("🧹 Đã xóa toàn bộ cache âm thanh! Các câu thoại tiếp theo sẽ được gọi lại API để tạo âm thanh mới.");
      }
    });
  }

  // Audio Cache Manager Modal Handlers
  const btnOpenCacheModal = document.getElementById('btn-open-cache-modal');
  const btnCloseCacheModal = document.getElementById('btn-close-cache-modal');
  const cacheModalBackdrop = document.getElementById('cache-modal-backdrop');
  const cacheItemsList = document.getElementById('cache-items-list');
  const btnClearAllCacheModal = document.getElementById('btn-clear-all-cache-modal');
  let activeCacheAudio = null;

  const knownVoiceNames = {
    '21m00Tcm4TlvDq8ikWAM': 'Rachel (Nữ - Truyền cảm)',
    'EXAVITQu4vr4xnSDxMaL': 'Bella (Nữ - Tươi trẻ)',
    'AZnzlk1XvdvUeBnXmlld': 'Domi (Nữ - Tự tin)',
    'MF3mGyEYCl7XYWbV9V6O': 'Elli (Nữ - Ngọt ngào)',
    'ErXwobaYiN019PkySvjV': 'Antoni (Nam - Trẻ trung)',
    'pNInz6ovD35MwNiWacM7': 'Adam (Nam - Trầm ổn)'
  };

  const renderCacheList = async () => {
    if (!cacheItemsList) return;
    cacheItemsList.innerHTML = `<div style="text-align:center; padding:20px;"><i data-lucide="refresh-cw" class="spin"></i> Đang đọc bộ nhớ cache...</div>`;
    createIcons({ icons });

    const items = await audioCacheDB.getAllKeysAndBlobs();

    if (!items || items.length === 0) {
      cacheItemsList.innerHTML = `
        <div style="text-align:center; padding:32px 16px; color:var(--text-muted);">
          <i data-lucide="inbox" style="width:36px; height:36px; stroke-width:1.5; margin-bottom:8px; opacity:0.6;"></i>
          <p>Chưa có file âm thanh nào được lưu trong bộ nhớ đệm Cache.</p>
          <span style="font-size:11px;">Khi bạn phát giọng ElevenLabs, các câu thoại sẽ tự động xuất hiện ở đây để tái sử dụng 0 Credit.</span>
        </div>
      `;
      createIcons({ icons });
      return;
    }

    cacheItemsList.innerHTML = items.map(item => {
      const parts = item.key.split('_');
      const vId = parts[0] || 'Unknown';
      const mId = parts[1] || 'eleven_multilingual_v2';
      const textSnippet = parts.slice(2).join('_');
      const sizeKB = item.blob ? (item.blob.size / 1024).toFixed(1) : '0';
      const voiceLabel = knownVoiceNames[vId] || `Voice ID: ${vId.slice(0, 10)}...`;

      return `
        <div class="cache-item-card" data-key="${item.key}" data-voice="${vId}" data-model="${mId}">
          <div class="cache-item-header">
            <span class="cache-voice-badge">
              <i data-lucide="mic"></i> 🎤 ${voiceLabel}
            </span>
            <span style="font-size:11px; color:var(--accent-green); font-weight:600;">💾 ${sizeKB} KB (0 Credit)</span>
          </div>
          <div class="cache-item-text">
            "${textSnippet}"
          </div>
          <div class="cache-item-actions">
            <button class="btn btn-xs btn-ghost btn-play-cache-item" title="Nghe thử âm thanh đã lưu">
              <i data-lucide="volume-2"></i> Nghe Thử
            </button>
            <button class="btn btn-xs btn-primary btn-restore-voice-item" title="Đổi ElevenLabs sang dùng lại giọng đọc này">
              <i data-lucide="check-circle"></i> ⚡ Khôi Phục Giọng Này
            </button>
            <button class="btn btn-xs btn-danger btn-delete-cache-item" title="Xóa file này">
              <i data-lucide="trash-2"></i> Xóa
            </button>
          </div>
        </div>
      `;
    }).join('');

    createIcons({ icons });

    // Bind item buttons
    cacheItemsList.querySelectorAll('.cache-item-card').forEach(card => {
      const key = card.dataset.key;
      const vId = card.dataset.voice;

      // Play Preview
      card.querySelector('.btn-play-cache-item').addEventListener('click', async () => {
        if (activeCacheAudio) {
          activeCacheAudio.pause();
          activeCacheAudio = null;
        }
        const blob = await audioCacheDB.getAudioBlob(key);
        if (blob) {
          const url = URL.createObjectURL(blob);
          activeCacheAudio = new Audio(url);
          activeCacheAudio.play();
        }
      });

      // Restore Voice
      card.querySelector('.btn-restore-voice-item').addEventListener('click', () => {
        if (elevenLabsVoiceSelect) {
          const opt = Array.from(elevenLabsVoiceSelect.options).find(o => o.value === vId);
          if (opt) {
            elevenLabsVoiceSelect.value = vId;
            if (customVoiceIdContainer) customVoiceIdContainer.classList.add('hidden');
          } else {
            elevenLabsVoiceSelect.value = 'custom';
            if (customVoiceIdContainer) customVoiceIdContainer.classList.remove('hidden');
            if (elevenLabsVoiceIdInput) elevenLabsVoiceIdInput.value = vId;
          }
        }
        updateElevenLabsSettings();
        if (cacheModalBackdrop) cacheModalBackdrop.classList.add('hidden');
        alert(`🎉 Đã khôi phục cài đặt sang Giọng đọc: ${knownVoiceNames[vId] || vId}!\n\nCác câu thoại đã từng phát bằng giọng này sẽ tự động chạy 0 Credit.`);
      });

      // Delete Item
      card.querySelector('.btn-delete-cache-item').addEventListener('click', async () => {
        await audioCacheDB.deleteKey(key);
        if (speechEngine.audioCache) speechEngine.audioCache.delete(key);
        card.remove();
        if (cacheItemsList.children.length === 0) {
          renderCacheList();
        }
      });
    });
  };

  if (btnOpenCacheModal && cacheModalBackdrop) {
    btnOpenCacheModal.addEventListener('click', () => {
      cacheModalBackdrop.classList.remove('hidden');
      renderCacheList();
    });
  }

  if (btnCloseCacheModal && cacheModalBackdrop) {
    btnCloseCacheModal.addEventListener('click', () => {
      cacheModalBackdrop.classList.add('hidden');
      if (activeCacheAudio) {
        activeCacheAudio.pause();
        activeCacheAudio = null;
      }
    });
  }

  if (btnClearAllCacheModal) {
    btnClearAllCacheModal.addEventListener('click', async () => {
      if (confirm("⚠️ Bạn có chắc muốn xóa tất cả cache trong máy?")) {
        await audioCacheDB.clearAll();
        if (speechEngine.audioCache) speechEngine.audioCache.clear();
        renderCacheList();
        alert("🧹 Đã xóa toàn bộ cache âm thanh!");
      }
    });
  }

  // Mobile Tab Navigation Switcher Logic
  const mobileTabBtns = document.querySelectorAll('.mobile-tab-btn');
  const panelMap = {
    'preview-panel': document.querySelector('.preview-panel'),
    'control-panel': document.querySelector('.control-panel'),
    'timeline-panel': document.querySelector('.timeline-panel')
  };

  const updateMobileTabs = (targetId) => {
    mobileTabBtns.forEach(btn => {
      if (btn.dataset.target === targetId) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });

    if (window.innerWidth <= 850) {
      Object.keys(panelMap).forEach(id => {
        if (panelMap[id]) {
          if (id === targetId) {
            panelMap[id].classList.remove('mobile-hidden');
          } else {
            panelMap[id].classList.add('mobile-hidden');
          }
        }
      });
    } else {
      // Restore all panels on desktop/laptop
      Object.values(panelMap).forEach(p => p && p.classList.remove('mobile-hidden'));
    }
  };

  mobileTabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      updateMobileTabs(btn.dataset.target);
    });
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth > 850) {
      Object.values(panelMap).forEach(p => p && p.classList.remove('mobile-hidden'));
    } else {
      const activeBtn = document.querySelector('.mobile-tab-btn.active');
      if (activeBtn) updateMobileTabs(activeBtn.dataset.target);
    }
  });

  // Perform initial check for mobile screen load
  if (window.innerWidth <= 850) {
    updateMobileTabs('preview-panel');
  }
}

// Studio Password Protection Gate Logic
function initAuthGate() {
  const authOverlay = document.getElementById('auth-lock-overlay');
  const authForm = document.getElementById('auth-form');
  const authBranchInput = document.getElementById('auth-branch-input');
  const authPasswordInput = document.getElementById('auth-password-input');
  const authErrorMsg = document.getElementById('auth-error-msg');
  const btnToggleAuthPwd = document.getElementById('btn-toggle-auth-pwd');
  const btnLockStudio = document.getElementById('btn-lock-studio');
  const btnSubmitAuth = document.getElementById('btn-submit-auth');
  const btnQuickEditBranch = document.getElementById('btn-quick-edit-branch');
  const appBrandBadge = document.getElementById('app-brand-badge');

  if (!authOverlay) return;

  const currentSavedBranch = localStorage.getItem('dincox_studio_branch') || 'DinCox';
  applyStudioBrand(currentSavedBranch);

  const refreshAdminOnlyControls = async () => {
    const btnSignedExport = document.getElementById('btn-export-signed-json');
    if (btnSignedExport) {
      const isAdmin = await isCurrentSessionAdmin();
      btnSignedExport.classList.toggle('hidden', !isAdmin);
    }
  };

  // Validate session cryptographically
  validateStoredSession().then(isValid => {
    if (!isValid) {
      applyPlatformMode('shopee', false, false);
      authOverlay.classList.remove('hidden');
      if (authBranchInput) authBranchInput.value = currentSavedBranch;
      setTimeout(() => {
        if (authPasswordInput) authPasswordInput.focus();
      }, 300);
    } else {
      authOverlay.classList.add('hidden');
      refreshAdminOnlyControls();
      isCurrentSessionTiktokMode().then(isTk => {
        applyPlatformMode(isTk ? 'tiktok' : 'shopee', true, true);
        if (studioSyncChannel) {
          studioSyncChannel.postMessage({ type: 'SYNC_STUDIO_STATE', state: getStudioStateSnapshot() });
        }
      });
    }
  });

  const checkAndAuthenticate = async () => {
    const branchVal = authBranchInput ? authBranchInput.value.trim() : '';
    const passVal = authPasswordInput ? authPasswordInput.value : '';

    if (!passVal) {
      if (authErrorMsg) {
        authErrorMsg.textContent = "⚠️ Vui lòng nhập mật khẩu truy cập!";
        authErrorMsg.classList.remove('hidden');
      }
      if (authPasswordInput) authPasswordInput.focus();
      return;
    }

    const result = await verifyBrandAccess(branchVal, passVal);
    if (result.success) {
      sessionStorage.setItem('dincox_studio_authenticated', 'true');
      localStorage.setItem('dincox_studio_branch', result.brand);
      if (result.sessionToken) {
        sessionStorage.setItem('dincox_studio_auth_token', result.sessionToken);
      }
      // Dọn sạch khỏi localStorage để phiên làm việc chỉ duy trì trong sessionStorage
      localStorage.removeItem('dincox_studio_authenticated');
      localStorage.removeItem('dincox_studio_auth_token');
      applyStudioBrand(result.brand);
      applyPlatformMode(result.platformMode || 'shopee', true);

      // Apply chosen performance version (Standard: 1080p, Eco: 720p 30fps)
      const selectAuthPerf = document.getElementById('auth-perf-mode-select');
      if (selectAuthPerf) {
        applyPerformanceMode(selectAuthPerf.value);
      }

      // Restore brand-isolated catalog & scripts
      restoreProductsCatalogFromLocalStorage();
      renderProductList();
      if (DINCOX_PRODUCTS && DINCOX_PRODUCTS.length > 0) {
        selectProduct(DINCOX_PRODUCTS[0], false);
      }

      if (studioSyncChannel) {
        studioSyncChannel.postMessage({ type: 'UPDATE_BRANCH', branch: result.brand });
        studioSyncChannel.postMessage({ type: 'RELOAD_CATALOG' });
        studioSyncChannel.postMessage({ type: 'SYNC_STUDIO_STATE', state: getStudioStateSnapshot() });
      }

      authOverlay.classList.add('hidden');
      scheduleVieNeuOpening?.();
      if (authErrorMsg) authErrorMsg.classList.add('hidden');
      refreshAdminOnlyControls();
    } else {
      if (authErrorMsg) {
        authErrorMsg.textContent = result.message || "⚠️ Mật khẩu hoặc Tên Thương Hiệu không chính xác!";
        authErrorMsg.classList.remove('hidden');
      }
      alert(result.message || "⚠️ Mật khẩu không chính xác! Vui lòng kiểm tra lại.");
      if (authPasswordInput) {
        authPasswordInput.value = '';
        authPasswordInput.focus();
      }
    }
  };

  const handleQuickBranchChange = () => {
    if (confirm("🔒 Bạn có muốn chuyển sang Thương Hiệu (Brand) khác? (Hệ thống sẽ mở khóa để nhập tên và mật khẩu của Brand mới)")) {
      sessionStorage.removeItem('dincox_studio_authenticated');
      sessionStorage.removeItem('dincox_studio_auth_token');
      localStorage.removeItem('dincox_studio_authenticated');
      localStorage.removeItem('dincox_studio_auth_token');
      authOverlay.classList.remove('hidden');
      if (authBranchInput) {
        authBranchInput.focus();
        authBranchInput.select();
      }
      if (authPasswordInput) {
        authPasswordInput.value = '';
      }
    }
  };

  if (btnQuickEditBranch && !btnQuickEditBranch._hasBranchListener) {
    btnQuickEditBranch._hasBranchListener = true;
    btnQuickEditBranch.addEventListener('click', handleQuickBranchChange);
  }

  if (appBrandBadge && !appBrandBadge._hasBranchListener) {
    appBrandBadge._hasBranchListener = true;
    appBrandBadge.style.cursor = 'pointer';
    appBrandBadge.addEventListener('click', handleQuickBranchChange);
  }

  if (btnSubmitAuth && !btnSubmitAuth._hasAuthListener) {
    btnSubmitAuth._hasAuthListener = true;
    btnSubmitAuth.addEventListener('click', (e) => {
      e.preventDefault();
      checkAndAuthenticate();
    });
  }

  if (authForm && !authForm._hasAuthListener) {
    authForm._hasAuthListener = true;
    authForm.addEventListener('submit', (e) => {
      e.preventDefault();
      checkAndAuthenticate();
    });
  }

  if (authBranchInput && !authBranchInput._hasBranchListener) {
    authBranchInput._hasBranchListener = true;
    authBranchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (authPasswordInput) authPasswordInput.focus();
      }
    });
  }

  if (authPasswordInput && !authPasswordInput._hasAuthListener) {
    authPasswordInput._hasAuthListener = true;
    authPasswordInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        checkAndAuthenticate();
      }
    });
  }

  if (btnToggleAuthPwd && authPasswordInput && !btnToggleAuthPwd._hasAuthListener) {
    btnToggleAuthPwd._hasAuthListener = true;
    btnToggleAuthPwd.addEventListener('click', () => {
      const type = authPasswordInput.getAttribute('type') === 'password' ? 'text' : 'password';
      authPasswordInput.setAttribute('type', type);
      btnToggleAuthPwd.innerHTML = type === 'password' ? `<i data-lucide="eye"></i>` : `<i data-lucide="eye-off"></i>`;
      createIcons({ icons });
    });
  }

  if (btnLockStudio && authOverlay && !btnLockStudio._hasAuthListener) {
    btnLockStudio._hasAuthListener = true;
    btnLockStudio.addEventListener('click', () => {
      if (confirm("🔒 Bạn có muốn khóa Studio lại? (Cần nhập lại mật khẩu truy cập để mở lại Studio)")) {
        sessionStorage.removeItem('dincox_studio_authenticated');
        sessionStorage.removeItem('dincox_studio_auth_token');
        localStorage.removeItem('dincox_studio_authenticated');
        localStorage.removeItem('dincox_studio_auth_token');
        if (authBranchInput) {
          authBranchInput.value = localStorage.getItem('dincox_studio_branch') || 'DinCox';
        }
        authOverlay.classList.remove('hidden');
        if (authPasswordInput) {
          authPasswordInput.value = '';
          authPasswordInput.focus();
        }
      }
    });
  }
}

// OBS Side Remote Control Dock & Global Keyboard Shortcuts System
function renderObsRemoteUI() {
  const container = document.getElementById('obs-remote-prod-list');
  if (container) {
    container.innerHTML = DINCOX_PRODUCTS.map((prod, idx) => {
      const isActive = activeProduct && activeProduct.id === prod.id;
      const formattedSale = (prod.salePrice && prod.salePrice > 0) ? (prod.salePrice / 1000) + 'k' : '';
      return `
        <div class="remote-prod-item ${isActive ? 'active' : ''}" data-id="${prod.id}" data-idx="${idx}">
          <span style="display: flex; gap: 6px; align-items: center;">
            <strong style="color: #ff7a45; font-size: 10px;">[${idx + 1}]</strong>
            <span style="max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${prod.name}</span>
            ${prod.videoUrl ? `<span style="font-size: 9px; background: rgba(16, 185, 129, 0.2); color: #34d399; padding: 1px 4px; border-radius: 4px; border: 1px solid rgba(16, 185, 129, 0.4);" title="Đã có Video MP4 riêng">🎥 MC</span>` : ''}
          </span>
          <span style="font-weight: 700; color: #10b981;">${formattedSale}</span>
        </div>
      `;
    }).join('');

    container.querySelectorAll('.remote-prod-item').forEach(item => {
      item.addEventListener('click', () => {
        const idx = parseInt(item.dataset.idx, 10);
        if (!isNaN(idx) && DINCOX_PRODUCTS[idx]) {
          selectProduct(DINCOX_PRODUCTS[idx]);
          renderObsRemoteUI();
        }
      });
    });

    // Auto-scroll to active product element so 10+ items are kept visible
    setTimeout(() => {
      const activeItem = container.querySelector('.remote-prod-item.active');
      if (activeItem) {
        activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }, 50);
  }

  const quickContainer = document.getElementById('obs-remote-quick-list');
  if (quickContainer) {
    const replies = getQuickReplies();
    quickContainer.innerHTML = replies.map((qr, idx) => {
      const badgeText = idx < 12 ? `[F${idx + 1}]` : `[#${idx + 1}]`;
      return `
        <button type="button" class="remote-quick-chip" data-text="${qr.text.replace(/"/g, '&quot;')}">
          <strong style="color: #34d399; font-size: 10px;">${badgeText}</strong> ${qr.label}
        </button>
      `;
    }).join('');

    quickContainer.querySelectorAll('.remote-quick-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        const text = chip.dataset.text;
        speakLiveReply(text);
      });
    });
  }

  const lblPlay = document.getElementById('lbl-obs-play');
  if (lblPlay) {
    lblPlay.innerText = isSequencePlaying ? 'Tạm Dừng Kịch Bản' : 'Phát Kịch Bản';
  }
}

function toggleObsSideRemote(show) {
  const remote = document.getElementById('obs-side-remote');
  const pill = document.getElementById('btn-show-obs-remote-pill');
  if (!remote) return;

  const isCurrentlyHidden = remote.classList.contains('hidden');
  const shouldHide = show !== undefined ? !show : !isCurrentlyHidden;

  if (shouldHide) {
    remote.classList.add('hidden');
    pill?.classList.remove('hidden');
  } else {
    remote.classList.remove('hidden');
    pill?.classList.add('hidden');
    renderObsRemoteUI();
  }
}

function switchProductByOffset(offset) {
  if (!DINCOX_PRODUCTS || DINCOX_PRODUCTS.length === 0) return;
  let currentIdx = DINCOX_PRODUCTS.findIndex(p => p.id === activeProduct?.id);
  if (currentIdx === -1) currentIdx = 0;
  let newIdx = currentIdx + offset;
  if (newIdx < 0) newIdx = DINCOX_PRODUCTS.length - 1;
  if (newIdx >= DINCOX_PRODUCTS.length) newIdx = 0;
  selectProduct(DINCOX_PRODUCTS[newIdx]);
  renderObsRemoteUI();
}

function initObsSideRemote() {
  const btnToggle = document.getElementById('btn-toggle-obs-remote');
  const btnPill = document.getElementById('btn-show-obs-remote-pill');
  const btnPlay = document.getElementById('btn-obs-play-toggle');
  const btnPrev = document.getElementById('btn-obs-prev-prod');
  const btnNext = document.getElementById('btn-obs-next-prod');

  btnToggle?.addEventListener('click', () => toggleObsSideRemote(false));
  btnPill?.addEventListener('click', () => toggleObsSideRemote(true));
  btnPlay?.addEventListener('click', () => {
    playScriptSequence();
    renderObsRemoteUI();
  });
  btnPrev?.addEventListener('click', () => switchProductByOffset(-1));
  btnNext?.addEventListener('click', () => switchProductByOffset(1));

  // Custom Live Reply Handler inside OBS Side Remote Dock
  const customInput = document.getElementById('obs-remote-custom-input');
  const btnSendCustom = document.getElementById('btn-obs-remote-send-custom');

  const handleSendCustomReply = () => {
    if (!customInput) return;
    const text = customInput.value.trim();
    if (text) {
      speakLiveReply(text);
      customInput.value = '';
      customInput.blur();
    }
  };

  btnSendCustom?.addEventListener('click', handleSendCustomReply);
  customInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSendCustomReply();
    }
  });

  // Default: Show side remote panel on OBS tab
  toggleObsSideRemote(true);

  // Multi-digit number keypress buffer (e.g. typing "10" or "14" within 450ms)
  let digitBuffer = '';
  let digitTimer = null;

  const handleDigitInput = (digitChar) => {
    digitBuffer += digitChar;
    if (digitTimer) clearTimeout(digitTimer);
    digitTimer = setTimeout(() => {
      const num = parseInt(digitBuffer, 10);
      digitBuffer = '';
      if (!isNaN(num) && num >= 1 && num <= DINCOX_PRODUCTS.length) {
        const targetProd = DINCOX_PRODUCTS[num - 1];
        if (targetProd) {
          selectProduct(targetProd);
          renderObsRemoteUI();
        }
      }
    }, 450);
  };

  // Bind Global Keyboard Shortcuts (Space, Arrows, 0-9, F1-F4, H)
  window.addEventListener('keydown', (e) => {
    if (document.getElementById('vieneu-preparation').open) return;
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)) {
      return;
    }

    const key = e.key;

    if (key === 'h' || key === 'H') {
      e.preventDefault();
      toggleObsSideRemote();
      return;
    }

    if (key === ' ' || key === 'Spacebar') {
      e.preventDefault();
      playScriptSequence();
      renderObsRemoteUI();
      return;
    }

    if (key === 'ArrowDown' || key === 'PageDown') {
      e.preventDefault();
      switchProductByOffset(1);
      return;
    }

    if (key === 'ArrowUp' || key === 'PageUp') {
      e.preventDefault();
      switchProductByOffset(-1);
      return;
    }

    // Number keys 0-9 (Supports typing 1-digit or 2-digit product numbers like 1, 10, 14)
    if (key >= '0' && key <= '9') {
      e.preventDefault();
      handleDigitInput(key);
      return;
    }

    if (key.startsWith('F') && key.length >= 2) {
      const num = parseInt(key.slice(1), 10);
      if (!isNaN(num) && num >= 1) {
        const replies = getQuickReplies();
        if (replies[num - 1]) {
          e.preventDefault();
          speakLiveReply(replies[num - 1].text);
        }
      }
    }
  });
}

// Warm up and cache Blob URLs for all per-product videos stored in IndexedDB
async function preloadProductVideos() {
  if (!DINCOX_PRODUCTS || DINCOX_PRODUCTS.length === 0) return;
  for (const prod of DINCOX_PRODUCTS) {
    if (prod.videoUrl && prod.videoUrl.startsWith('idb:')) {
      const key = prod.videoUrl.replace('idb:', '');
      getBlobUrlFromCache(key).catch(() => {});
    }
  }
}

// Initialize Application
function init() {
  restoreCustomPresenterAvatars();

  const isObsMode = isObsOverlayPage();
  const obsUrlSnapshot = isObsMode ? parseObsUrlSnapshot() : {};

  const savedBranch = obsUrlSnapshot.branch || localStorage.getItem('dincox_studio_branch') || 'DinCox';
  applyStudioBrand(savedBranch);
  if (isObsMode && obsUrlSnapshot.branch) {
    restoreProductsCatalogFromLocalStorage();
  }

  // Restore saved Performance & CPU Optimizer Mode (Standard: 1080p vs Eco: 720p 30fps)
  const savedPerfMode = obsUrlSnapshot.performanceMode || localStorage.getItem('dincox_performance_mode') || 'standard';
  applyPerformanceMode(savedPerfMode, false, !isObsMode);

  if (isObsMode) {
    document.body.classList.add('obs-mode');
    document.getElementById('auth-lock-overlay')?.classList.add('hidden');
    const initialPlatform = obsUrlSnapshot.platformMode || localStorage.getItem('dincox_studio_platform') || 'shopee';
    applyPlatformMode(initialPlatform, false, false);
    initObsSideRemote();
  } else {
    initAuthGate();
  }

  const savedAdvancedMode = (obsUrlSnapshot.advancedMode !== undefined)
    ? obsUrlSnapshot.advancedMode
    : (localStorage.getItem('dincox_advanced_mode') === 'true');
  if (savedAdvancedMode) {
    document.body.classList.add('advanced-mode');
  }

  // Load default MC video using unified helper — handles idb: flag and legacy base64
  loadDefaultMcVideo(presenterEngine);
  preloadProductVideos();

  createIcons({ icons });
  renderProductList();
  renderPresenterList();
  populateVoiceSelector();
  renderScriptTabs();
  renderTimelineSteps();
  loadCurrentStageText();
  bindEvents();

  if (isObsMode) {
    const targetProdId = obsUrlSnapshot.productId || localStorage.getItem('dincox_selected_product_id');
    if (targetProdId && DINCOX_PRODUCTS && DINCOX_PRODUCTS.length > 0) {
      const foundProd = DINCOX_PRODUCTS.find(p => String(p.id) === String(targetProdId));
      if (foundProd) {
        activeProduct = foundProd;
      }
    }

    if (activeProduct) {
      selectProduct(activeProduct, false);
    }

    // Apply URL query setup overrides after bindEvents() & selectProduct() so OBS Browser Source matches Control settings
    applyStudioStateSnapshot(obsUrlSnapshot, { persist: false });

    // Listen for same-browser localStorage changes as fallback sync for OBS tab
    window.addEventListener('storage', (e) => {
      if (!e || !e.key) return;
      switch (e.key) {
        case 'dincox_studio_platform':
          if (e.newValue) applyPlatformMode(e.newValue, false, false);
          break;
        case 'dincox_studio_branch':
          if (e.newValue) {
            applyStudioBrand(e.newValue);
            restoreProductsCatalogFromLocalStorage();
            renderProductList();
            renderObsRemoteUI();
          }
          break;
        case 'dincox_performance_mode':
          if (e.newValue) applyPerformanceMode(e.newValue, false, false);
          break;
        case 'dincox_show_flash_sale':
          canvasRenderer.setShowFlashSaleBanner(e.newValue === 'true');
          break;
        case 'dincox_flash_sale_title':
          if (e.newValue !== null) canvasRenderer.setFlashSaleTitle(e.newValue);
          break;
        case 'dincox_show_subtitles':
          canvasRenderer.setShowSubtitles(e.newValue !== 'false');
          break;
        case 'dincox_show_product_card':
          canvasRenderer.setShowProductCard(e.newValue !== 'false');
          break;
        case 'dincox_advanced_mode':
          document.body.classList.toggle('advanced-mode', e.newValue === 'true');
          break;
        case 'dincox_use_lipsync_video':
          lipSyncClient.setUseLipSyncFlag(e.newValue !== 'false');
          break;
        case 'dincox_preferred_voice':
          if (e.newValue) speechEngine.setPreferredVoice(e.newValue);
          break;
      }
    });

    // Request live state from open Control tab (same-browser Pop-out / tab sync)
    if (studioSyncChannel) {
      studioSyncChannel.postMessage({ type: 'REQUEST_STUDIO_STATE' });
      setTimeout(() => {
        studioSyncChannel.postMessage({ type: 'REQUEST_STUDIO_STATE' });
      }, 450);
    }
  } else if (activeProduct) {
    selectProduct(activeProduct, false);
  }

  requestAnimationFrame(animate);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
