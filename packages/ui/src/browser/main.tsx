import { render } from 'preact';
import './styles.css';
import './ui/phone/phone.css';
import { ShellWorker } from './pwa/shell-worker';
import { App } from './ui/app';

const root = document.getElementById('lm');
if (root !== null) {
  root.textContent = '';
  render(<App />, root);
}

// The offline shell registers once the page has loaded, so it never competes with the first paint.
// `navigator.serviceWorker` is undefined outside a secure context, whatever the DOM types say: ShellWorker checks.
window.addEventListener('load', () => {
  void new ShellWorker({ isSecureContext: window.isSecureContext, serviceWorker: navigator.serviceWorker }).register();
});
