const { ipcRenderer } = require('electron');

// 仅注入 YouTube 域名的页面（由会话 preload 注册匹配约束），在广告播放期间自动点击跳过按钮并快进不可跳过广告。
if (process.isMainFrame && ['http:', 'https:'].includes(location.protocol) &&
    (location.hostname === 'youtube.com' || location.hostname.endsWith('.youtube.com'))) {
  const AD_SHOWING = 'ad-showing';
  const CHECK_INTERVAL = 250;
  const SKIP_SELECTORS = [
    '.ytp-ad-skip-button-modern',
    '.ytp-skip-ad-button',
    '.ytp-ad-skip-button',
    '.ytp-ad-skip-button-slot button',
    '.ytp-ad-skip-button-container button',
  ];
  const OVERLAY_CLOSE_SELECTORS = [
    '.ytp-ad-overlay-close-button',
    '.ytp-ad-overlay-close-container',
  ];
  let player = null;
  let playerObserver = null;
  let adTimer = 0;
  let skipEnabled = false;
  let mutedVideo = null;
  let previousMuted = false;
  let refreshTimers = [];

  function adblockEnabled() {
    try {
      return ipcRenderer.sendSync('adblock:page-enabled') === true;
    } catch {
      return true;
    }
  }

  function isClickable(element) {
    if (!element || !element.isConnected) return false;
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  function clickFirst(selectors) {
    if (!player) return false;
    for (const selector of selectors) {
      for (const element of player.querySelectorAll(selector)) {
        if (!isClickable(element)) continue;
        element.click();
        return true;
      }
    }
    return false;
  }

  function restoreMutedVideo() {
    if (mutedVideo) {
      try {
        if (mutedVideo.muted !== previousMuted) mutedVideo.muted = previousMuted;
      } catch {
        // 视频元素已销毁时忽略。
      }
    }
    mutedVideo = null;
    previousMuted = false;
  }

  function stopAdWatch() {
    if (adTimer) {
      clearInterval(adTimer);
      adTimer = 0;
    }
    skipEnabled = false;
    restoreMutedVideo();
  }

  function fastForwardAd() {
    if (!player) return;
    const video = player.querySelector('video.html5-main-video') || player.querySelector('video');
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
    if (!mutedVideo) {
      mutedVideo = video;
      previousMuted = video.muted;
    }
    if (!video.muted) {
      try {
        video.muted = true;
      } catch {}
    }
    if (video.currentTime < video.duration - 0.05) {
      try {
        video.currentTime = video.duration;
      } catch {}
    }
  }

  function checkAd() {
    if (!player || !player.isConnected || !player.classList.contains(AD_SHOWING)) {
      stopAdWatch();
      return;
    }
    if (!skipEnabled) return;
    clickFirst(SKIP_SELECTORS);
    if (player.classList.contains(AD_SHOWING)) fastForwardAd();
    if (player.classList.contains(AD_SHOWING)) clickFirst(OVERLAY_CLOSE_SELECTORS);
  }

  function syncAdState() {
    if (!player || !player.isConnected || !player.classList.contains(AD_SHOWING)) {
      stopAdWatch();
      return;
    }
    if (adTimer) return;
    skipEnabled = adblockEnabled();
    if (!skipEnabled) return;
    checkAd();
    if (!adTimer && player.classList.contains(AD_SHOWING)) adTimer = setInterval(checkAd, CHECK_INTERVAL);
  }

  function attachPlayer(target) {
    if (player === target) {
      syncAdState();
      return;
    }
    stopAdWatch();
    if (playerObserver) {
      playerObserver.disconnect();
      playerObserver = null;
    }
    player = target;
    if (!player) return;
    playerObserver = new MutationObserver(syncAdState);
    playerObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
    syncAdState();
  }

  function findPlayer() {
    return document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
  }

  function refreshPlayer() {
    attachPlayer(findPlayer());
  }

  function clearRefreshTimers() {
    for (const timer of refreshTimers) clearTimeout(timer);
    refreshTimers = [];
  }

  // 首屏或 SPA 切换后播放器可能稍晚挂载，只在导航/加载事件后做有限次重试，平时无常驻轮询。
  function scheduleRefresh() {
    clearRefreshTimers();
    refreshPlayer();
    refreshTimers = [400, 1200, 2500].map(delay => setTimeout(refreshPlayer, delay));
  }

  window.addEventListener('yt-navigate-finish', scheduleRefresh);
  document.addEventListener('yt-navigate-finish', scheduleRefresh);
  document.addEventListener('yt-page-data-updated', refreshPlayer);
  window.addEventListener('pagehide', () => {
    clearRefreshTimers();
    stopAdWatch();
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scheduleRefresh, { once: true });
  else scheduleRefresh();
}
