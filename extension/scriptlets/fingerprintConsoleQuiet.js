(function setChromaFingerprintConsoleQuiet() {
  'use strict';
  try {
    Object.defineProperty(self, '__CHROMA_QUIET_CONSOLE__', {
      value: true,
      writable: true,
      enumerable: false,
      configurable: true
    });
  } catch (_) {}
})();
