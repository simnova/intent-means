import { mountAdmin } from '@intentmeans/admin';
import { act } from '@testing-library/react';

let close: (() => void) | undefined;

/** Opens the admin app at this path, the way the browser does. */
export function openAdmin(path: string): void {
  closeAdmin();
  window.history.replaceState(null, '', path);
  const target = document.createElement('div');
  document.body.append(target);
  let unmount: () => void = () => undefined;
  act(() => {
    unmount = mountAdmin(target);
  });
  close = () => {
    act(() => unmount());
    target.remove();
  };
}

export function closeAdmin(): void {
  close?.();
  close = undefined;
}
