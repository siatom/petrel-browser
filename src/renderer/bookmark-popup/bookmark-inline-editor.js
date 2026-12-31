window.editBookmarkName = (target, title, onSave, onCancel, label) => {
  const form = document.createElement('form');
  form.className = target.className + ' bookmark-inline-editor';
  form.style.width = Math.max(120, target.getBoundingClientRect().width) + 'px';
  const icon = target.querySelector('img')?.cloneNode(true);
  if (icon) form.append(icon);
  const input = document.createElement('input');
  input.type = 'text';
  input.value = title;
  input.maxLength = 256;
  input.setAttribute('aria-label', label || 'Bookmark name');
  input.autocomplete = 'off';
  form.append(input);
  let finished = false;
  const finish = save => {
    if (finished) return;
    finished = true;
    const value = input.value.trim();
    form.replaceWith(target);
    if (save && value && value !== title) onSave(value);
    else onCancel();
  };
  form.addEventListener('submit', event => { event.preventDefault(); finish(true); });
  input.addEventListener('keydown', event => {
    if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    finish(event.key === 'Enter');
  });
  input.addEventListener('blur', () => finish(true));
  form.addEventListener('contextmenu', event => event.stopPropagation());
  target.replaceWith(form);
  input.focus();
  input.select();
  return () => finish(false);
};
