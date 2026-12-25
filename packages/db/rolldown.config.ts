import { createPackageRolldownConfig } from '@intentmeans/config-rolldown';
import { defineConfig } from 'rolldown';

export default defineConfig(
  createPackageRolldownConfig({
    input: {
      index: 'src/index.ts',
      'migrate-cli': 'src/migrate-cli.ts',
    },
  }),
);
