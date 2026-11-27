Run `node scripts/prepare-postgres-win.mjs` (or `npm run prepare:postgres-win`) before building Windows Server installers to embed portable Windows x64 PostgreSQL binaries directly inside the installer.
If this folder only contains this README at build time, setup-postgres.ps1 will automatically detect local PostgreSQL or download portable PostgreSQL during installation.
