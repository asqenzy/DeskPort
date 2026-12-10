// The development server deliberately uses its live files.
if (import.meta.env.PROD && 'serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Private browsing or a full storage quota can disable offline installation.
    });
  });
}
