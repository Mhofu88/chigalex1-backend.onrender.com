(() => {
  'use strict';
  // Mainnet host only. Enable only after policy and review checks.
  const ENABLED = false;
  if (!ENABLED || location.hostname !== 'chigalex1-backend.onrender.com') return;
  const key = 'chigalex1-mainnet-ad-attempt-v1';
  let last = 0, count = 0, busy = false, revision = 0;
  const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const safe = () => document.visibilityState === 'visible' && !visible(document.getElementById('gate')) && !document.querySelector('#advertForm.show,#merchantForm.show,#chatbot-window.open') && !document.activeElement?.matches('input,textarea,select');
  document.addEventListener('click', async event => {
    const current = ++revision;
    const tab = event.target.closest?.('#learn-content .tab');
    if (!event.isTrusted || !tab || !visible(tab) || tab.classList.contains('on') || !safe() || busy) return;
    if (++count < 3) return;
    let stored = 0;
    try { stored = Number(localStorage.getItem(key)) || 0; } catch (_) {}
    if (Date.now() - Math.max(last, stored) < 900000) return;
    const pi = window.Pi;
    if (!pi?.Ads || typeof pi.nativeFeaturesList !== 'function') return;
    busy = true;
    last = Date.now();
    try { localStorage.setItem(key, String(last)); } catch (_) {}
    const stillSafe = () => revision === current && safe() && visible(tab) && tab.classList.contains('on');
    try {
      const features = await pi.nativeFeaturesList();
      if (!Array.isArray(features) || !features.includes('ad_network') || !stillSafe()) return;
      const ready = await pi.Ads.isAdReady('interstitial');
      if (!stillSafe()) return;
      if (ready?.ready !== true) {
        const loaded = await pi.Ads.requestAd('interstitial');
        if (loaded?.result !== 'AD_LOADED' || !stillSafe()) return;
      }
      if (stillSafe()) await pi.Ads.showAd('interstitial');
    } catch (_) { console.info('[Chigalex1 Pi Ads] Unavailable; browsing continues'); }
    finally { busy = false; }
  }, true);
})();
