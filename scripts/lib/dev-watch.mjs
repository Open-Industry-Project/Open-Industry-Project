// Both Vite servers watch the repository root. Build products and test
// captures can add over 150,000 files before the first page loads.
// awaitWriteFinish waits for rapid back-to-back writes to settle before HMR reads the file.
export const devWatch = {
  awaitWriteFinish: {
    stabilityThreshold: 80,
    pollInterval: 20,
  },
  ignored: [
    '**/.oracle*/**', '**/.types/**', '**/.eager-census/**', '**/.census-*/**',
    '**/.profile-build/**', '**/.bench-sim/**',
    '**/engine/target/**', '**/engine/*/target/**', '**/experiments/*/target/**',
    '**/apps/native/target/**',
    '**/e2e/out/**', '**/e2e/shots/**', '**/e2e/__shots/**',
  ],
}
