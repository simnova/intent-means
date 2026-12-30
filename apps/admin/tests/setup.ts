import { configure } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { closeAdmin } from './helpers/open-admin.js';

afterEach(() => {
  closeAdmin();
  sessionStorage.clear();
});

// findBy and waitFor give up after 1 s by default, too soon on a busy machine.
configure({ asyncUtilTimeout: 10_000 });
