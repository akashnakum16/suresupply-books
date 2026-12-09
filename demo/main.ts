import { boot } from './boot';
import { installPanel } from './panel';

const root = document.getElementById('root')!;
try {
  await boot();
  installPanel();
  await import('../web/src/main.tsx');
} catch (e) {
  console.error(e);
  root.innerHTML = '';
  const p = document.createElement('p');
  p.style.cssText = 'font:16px system-ui;padding:24px;color:#b91c1c';
  p.textContent = 'The practice app could not start: ' + (e as Error).message;
  root.append(p);
}
