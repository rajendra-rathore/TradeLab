export default {
  resolve: { preserveSymlinks: true },
  server: {
    host: '127.0.0.1',
    strictPort: true,
    proxy: { '/api': 'http://127.0.0.1:8765' },
  },
};

