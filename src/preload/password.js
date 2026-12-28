const { ipcRenderer } = require('electron');

if (process.isMainFrame) {
  window.addEventListener('submit', event => {
    if (!event.isTrusted || !navigator.userActivation.isActive || !window.isSecureContext ||
        !(event.target instanceof HTMLFormElement)) return;
    const method = event.submitter?.hasAttribute('formmethod') ? event.submitter.formMethod : event.target.method;
    if (method !== 'post') return;
    const action = event.submitter?.hasAttribute('formaction') ? event.submitter.formAction : event.target.action;
    if (URL.parse(action || location.href, location.href)?.origin !== location.origin) return;
    const inputs = Array.from(event.target.elements).filter(input => input instanceof HTMLInputElement && !input.matches(':disabled'));
    const hasAutocomplete = (input, token) => input.autocomplete.split(/\s+/).includes(token);
    const candidates = inputs.filter(input => input.type === 'password' && input.value &&
      !hasAutocomplete(input, 'new-password') && !hasAutocomplete(input, 'one-time-code'));
    if (candidates.length !== 1 || inputs.some(input => input.type === 'password' && hasAutocomplete(input, 'new-password'))) return;
    const password = candidates[0];
    const account = inputs.find(input => hasAutocomplete(input, 'username')) ??
      inputs.slice(0, inputs.indexOf(password)).findLast(input => ['email', 'text', 'tel'].includes(input.type));
    ipcRenderer.send('password:offer', { username: account?.value ?? '', password: password.value });
  }, { capture: true });
}
