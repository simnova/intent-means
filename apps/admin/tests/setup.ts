import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { closeAdmin } from './helpers/open-admin.js';

afterEach(() => {
  closeAdmin();
  sessionStorage.clear();
});
