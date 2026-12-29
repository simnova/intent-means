import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import { resetBootstrapCache } from './api';
import './styles.css';

/** Shows the admin app in `target` and returns a function that removes it again. */
export function mountAdmin(
  target: HTMLElement = document.getElementById('root') as HTMLElement,
): () => void {
  resetBootstrapCache();
  const root = createRoot(target);
  root.render(
    <StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>,
  );
  return () => root.unmount();
}

if (typeof document !== 'undefined' && document.getElementById('root')) {
  mountAdmin();
}
