import type { BuscaVagasBridge } from '../../main/preload';

declare global {
  interface Window {
    buscaVagas?: BuscaVagasBridge;
  }
}

export function getApi(): BuscaVagasBridge {
  if (!window.buscaVagas) {
    throw new Error(
      'Ponte IPC do Electron (window.buscaVagas) indisponível. Abra o aplicativo pelo executável Electron.'
    );
  }
  return window.buscaVagas;
}

export function isDesktopBridgeAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.buscaVagas);
}
