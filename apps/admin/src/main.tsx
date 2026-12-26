import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import { resetBootstrapCache } from './api';
import './styles.css';

export function mountAdmin(target: HTMLElement = document.getElementById('root') as HTMLElement) {
  resetBootstrapCache();
  createRoot(target).render(
    <StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>,
  );
}

if (typeof document !== 'undefined' && document.getElementById('root')) {
  mountAdmin();
}
