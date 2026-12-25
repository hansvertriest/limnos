import { render } from 'preact';
import './styles.css';
import { App } from './ui/app';

const root = document.getElementById('lm');
if (root !== null) {
  root.textContent = '';
  render(<App />, root);
}
