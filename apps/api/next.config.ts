import path from 'node:path';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  transpilePackages: [
    '@intentmeans/db',
    '@intentmeans/engine',
    '@intentmeans/github',
    '@intentmeans/kernel',
  ],
  serverExternalPackages: ['@electric-sql/pglite', 'pg'],
  outputFileTracingRoot: path.join(__dirname, '../..'),
};

export default nextConfig;
