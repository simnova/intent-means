import { isProductionRuntime, isPublishedHost } from '@intentmeans/db';

export function localDogfoodEnabled(
  env: NodeJS.ProcessEnv = process.env,
  headers?: Headers,
): boolean {
  if (isProductionRuntime(env) || isPublishedHost(env)) {
    const operator = env.INTENTMEANS_OPERATOR_SECRET?.trim();
    const provided = headers?.get('x-operator-secret') ?? '';
    return Boolean(operator && provided && provided === operator);
  }
  if (env.INTENTMEANS_DEV_UI === '0') {
    return false;
  }
  return (
    env.INTENTMEANS_DEV_UI === '1' ||
    env.INTENTMEANS_USE_PGLITE === '1' ||
    env.INTENTMEANS_USE_PGLITE === 'true' ||
    env.NODE_ENV !== 'production'
  );
}
