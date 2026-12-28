// #error=<encodeURIComponent(JSON {message, log})> shows the error, anything else the splash.
'use strict';

function render() {
  const hash = window.location.hash.slice(1);
  let error = null;
  if (hash.startsWith('error=')) {
    try {
      error = JSON.parse(decodeURIComponent(hash.slice('error='.length)));
    } catch {
      error = {};
    }
  }
  document.getElementById('starting').hidden = error !== null;
  document.getElementById('failed').hidden = error === null;
  if (error === null) return;
  document.getElementById('error-message').textContent = String(error.message ?? 'The backend could not be started.');
  document.getElementById('error-log').textContent = String(error.log ?? '');
  document.getElementById('retry').focus();
}

window.addEventListener('hashchange', render);
render();
