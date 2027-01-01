// X（x.com / twitter.com）时间线方向键导航：向下或向右切换到下一条帖子。
if (process.isMainFrame && ['http:', 'https:'].includes(location.protocol) &&
    /(^|\.)(x|twitter)\.com$/.test(location.hostname)) {
  const POST_SELECTOR = 'article[data-testid="tweet"], article[role="article"]';
  const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]';
  const OVERLAY_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"], [aria-modal="true"]';
  const RAPID_REPEAT_MS = 1500;
  let lastPost = null;
  let lastMoveAt = 0;

  function isEditableTarget(target) {
    if (document.designMode === 'on') return true;
    if (!(target instanceof Element)) return false;
    return Boolean(target.closest(EDITABLE_SELECTOR));
  }

  function hasVisibleOverlay() {
    for (const element of document.querySelectorAll(OVERLAY_SELECTOR)) {
      if (!(element instanceof HTMLElement)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const style = getComputedStyle(element);
      if (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') return true;
    }
    return false;
  }

  function visiblePosts() {
    const root = document.querySelector('[data-testid="primaryColumn"]') || document;
    const result = [];
    for (const post of root.querySelectorAll(POST_SELECTOR)) {
      if (!(post instanceof HTMLElement)) continue;
      const rect = post.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const style = getComputedStyle(post);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      result.push(post);
    }
    return result;
  }

  function stickyHeaderBottom() {
    const probe = document.elementFromPoint(Math.floor(window.innerWidth / 2), 4);
    let node = probe;
    while (node && node !== document.documentElement) {
      if (node instanceof HTMLElement) {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        if ((style.position === 'sticky' || style.position === 'fixed') && rect.top <= 4 && rect.height > 0 && rect.height <= 200) {
          return Math.max(0, rect.bottom);
        }
      }
      node = node.parentElement;
    }
    return 0;
  }

  function scrollToPost(post) {
    let container = post.parentElement;
    while (container && container !== document.body && container !== document.documentElement) {
      const style = getComputedStyle(container);
      if (/(auto|scroll)/.test(style.overflowY) && container.scrollHeight > container.clientHeight + 1) break;
      container = container.parentElement;
    }
    if (container && container !== document.body && container !== document.documentElement) {
      const rect = post.getBoundingClientRect();
      const box = container.getBoundingClientRect();
      container.scrollTo({ top: Math.max(0, container.scrollTop + rect.top - box.top), behavior: 'auto' });
      return;
    }
    const top = Math.max(0, window.scrollY + post.getBoundingClientRect().top - stickyHeaderBottom() - 8);
    window.scrollTo({ top, behavior: 'auto' });
  }

  function resolveCurrentPost(posts) {
    if (lastPost && lastPost.isConnected && posts.includes(lastPost)) {
      const rect = lastPost.getBoundingClientRect();
      if ((rect.bottom > 0 && rect.top < window.innerHeight) || Date.now() - lastMoveAt < RAPID_REPEAT_MS) return lastPost;
    }
    const active = document.activeElement instanceof Element ? document.activeElement.closest(POST_SELECTOR) : null;
    if (active && posts.includes(active)) return active;
    const anchorY = Math.min(140, Math.max(64, window.innerHeight * 0.2));
    let below = null;
    for (const post of posts) {
      const rect = post.getBoundingClientRect();
      if (rect.top <= anchorY && rect.bottom > anchorY) return post;
      if (!below && rect.bottom > anchorY) below = post;
    }
    return below;
  }

  function nextPost() {
    const posts = visiblePosts();
    if (!posts.length) return null;
    const current = resolveCurrentPost(posts);
    if (!current) return null;
    const index = posts.indexOf(current);
    return index >= 0 ? posts[index + 1] || null : null;
  }

  function onKeyDown(event) {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowRight') return;
    if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
    if (document.fullscreenElement) return;
    if (hasVisibleOverlay()) return;
    const next = nextPost();
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    lastPost = next;
    lastMoveAt = Date.now();
    scrollToPost(next);
  }

  window.addEventListener('keydown', onKeyDown, true);
}
