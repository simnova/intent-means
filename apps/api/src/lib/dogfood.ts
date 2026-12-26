import { isProductionRuntime, isPublishedHost } from '@intentmeans/db';
import { safeEqual } from '@intentmeans/kernel';

export function localDogfoodEnabled(
  env: NodeJS.ProcessEnv = process.env,
  headers?: Headers,
): boolean {
  if (isProductionRuntime(env) || isPublishedHost(env)) {
    const operator = env.INTENTMEANS_OPERATOR_SECRET?.trim();
    const provided = headers?.get('x-operator-secret') ?? '';
    return Boolean(operator && provided && safeEqual(provided, operator));
  }
  if (env.INTENTMEANS_DEV_UI === '0') {
    return false;
  }
  if (env.INTENTMEANS_DEV_UI === '1') {
    return true;
  }
  const operator = env.INTENTMEANS_OPERATOR_SECRET?.trim();
  const provided = headers?.get('x-operator-secret') ?? '';
  return Boolean(operator && provided && safeEqual(provided, operator));
}
