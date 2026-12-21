import path from 'node:path';
import fs from 'node:fs';
import {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  Notification,
  shell,
  Tray,
} from 'electron';
import { IPC_CHANNELS } from '../shared/ipc';
import { isSafeHttpUrl } from '../shared/security';
import { SqliteDatabase } from './db/database';
import { AppRepositories } from './db/repositories';
import { GroqManager } from './groq/manager';
import { registerIpcHandlers } from './ipc/registerHandlers';
import { JobAgentOrchestrator, type NotificationEvent } from './orchestrator/orchestrator';
import { SecretStore } from './security/secretStore';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let shutdownInProgress = false;
let shutdownComplete = false;
let db: SqliteDatabase | null = null;
let reposRef: AppRepositories | null = null;
let orchestrator: JobAgentOrchestrator | null = null;

// Enforce single instance on Windows
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showOrRecreateMainWindow();
  });
}

export function resolveAssetPath(filename: string): string {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath || '', 'assets', filename),
        path.join(process.resourcesPath || '', filename),
        path.join(app.getAppPath(), 'build', filename),
      ]
    : [
        path.join(app.getAppPath(), 'build', filename),
        path.join(__dirname, '..', '..', 'build', filename),
        path.join(process.cwd(), 'build', filename),
        path.join(process.resourcesPath || '', 'assets', filename),
      ];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function safeSendToWindow(channel: string, ...args: unknown[]): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wc = mainWindow.webContents;
  if (!wc || wc.isDestroyed()) return;
  try {
    wc.send(channel, ...args);
  } catch {
    // Window was torn down concurrently
  }
}

function showOrRecreateMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  if (reposRef && !isQuitting) {
    mainWindow = createWindow(reposRef);
    mainWindow.show();
    mainWindow.focus();
  }
}

function createWindow(repos: AppRepositories): BrowserWindow {
  // On Windows the multi-size .ico keeps the title bar and taskbar crisp at every DPI.
  const icoPath = process.platform === 'win32' ? resolveAssetPath('icon.ico') : '';
  const iconPath = icoPath && fs.existsSync(icoPath) ? icoPath : resolveAssetPath('icon.png');
  const win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 1024,
    minHeight: 680,
    title: 'Busca Vagas — Agente Inteligente de Empregos',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#0f172a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  // Block untrusted external navigations inside the app window
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeHttpUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    const isAllowed = (devUrl && url.startsWith(devUrl)) || url.startsWith('file://');
    if (!isAllowed) {
      event.preventDefault();
      if (isSafeHttpUrl(url)) void shell.openExternal(url);
    }
  });

  win.on('close', (event) => {
    const settings = repos.getSettings();
    if (!isQuitting && settings.minimizeToTray) {
      event.preventDefault();
      if (!win.isDestroyed()) {
        win.hide();
      }
      if (settings.notificationsEnabled && Notification.isSupported()) {
        const notif = new Notification({
          title: 'Busca Vagas continua em segundo plano',
          body: 'O aplicativo foi minimizado para a bandeja do Windows. Clique para reabrir.',
        });
        notif.on('click', () => showOrRecreateMainWindow());
        notif.show();
      }
    } else {
      isQuitting = true;
    }
  });

  // Always clear destroyed window references to avoid sending IPC to dead webContents
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    void win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'));
  }

  return win;
}

function createTray(orch: JobAgentOrchestrator): () => void {
  const trayIconPath = resolveAssetPath('tray.png');
  const fallbackIconPath = resolveAssetPath('icon.png');
  const chosenPath = fs.existsSync(trayIconPath) ? trayIconPath : fallbackIconPath;
  const img = fs.existsSync(chosenPath)
    ? nativeImage.createFromPath(chosenPath)
    : nativeImage.createEmpty();

  tray = new Tray(img);
  tray.setToolTip('Busca Vagas — Agente Inteligente');

  const rebuildMenu = () => {
    if (!tray || tray.isDestroyed() || isQuitting) return;
    const st = orch.getStatus();
    const menu = Menu.buildFromTemplate([
      {
        label: 'Abrir Busca Vagas',
        click: () => showOrRecreateMainWindow(),
      },
      { type: 'separator' },
      {
        label: st.state === 'running' ? 'Pausar Agente' : 'Iniciar Agente',
        click: () => {
          if (st.state === 'running') orch.pause();
          else orch.start();
          rebuildMenu();
        },
      },
      {
        label: 'Buscar Vagas Agora',
        click: () => orch.triggerSearchNow(),
      },
      { type: 'separator' },
      {
        label: 'Sair completamente',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
  };

  rebuildMenu();
  orch.on('status', rebuildMenu);
  tray.on('double-click', () => showOrRecreateMainWindow());

  return () => {
    orch.off('status', rebuildMenu);
    if (tray && !tray.isDestroyed()) {
      tray.destroy();
    }
    tray = null;
  };
}

let disposeTray: (() => void) | null = null;
let disposeEventListeners: (() => void) | null = null;

async function bootstrap(): Promise<void> {
  app.setAppUserModelId('br.com.buscavagas.desktop');
  const userDataDir = path.join(app.getPath('userData'), 'busca-vagas-data');
  fs.mkdirSync(userDataDir, { recursive: true });

  db = new SqliteDatabase(path.join(userDataDir, 'busca-vagas.sqlite'));
  await db.open();

  const secretStore = new SecretStore(userDataDir, true);
  const repos = new AppRepositories(db, secretStore);
  reposRef = repos;
  const groq = new GroqManager(repos);
  orchestrator = new JobAgentOrchestrator(repos, groq, userDataDir);

  registerIpcHandlers({
    repos,
    groq,
    orchestrator,
    getWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
  });

  mainWindow = createWindow(repos);
  disposeTray = createTray(orchestrator);

  // Forward live orchestrator events safely to renderer & native Windows notifications
  const onStatus = (status: unknown) => safeSendToWindow(IPC_CHANNELS.EVENT_AGENT_STATUS, status);
  const onLog = (logRecord: unknown) => safeSendToWindow(IPC_CHANNELS.EVENT_ACTIVITY_LOG, logRecord);
  const onDataUpdated = () => safeSendToWindow(IPC_CHANNELS.EVENT_DATA_UPDATED);
  const onNotify = (evt: NotificationEvent) => {
    if (!isQuitting && Notification.isSupported()) {
      const notif = new Notification({ title: evt.title, body: evt.body });
      notif.on('click', () => {
        showOrRecreateMainWindow();
        if (evt.navigateTo) {
          safeSendToWindow(IPC_CHANNELS.EVENT_NAVIGATE, evt.navigateTo);
        }
      });
      notif.show();
    }
  };

  orchestrator.on('status', onStatus);
  orchestrator.on('log', onLog);
  orchestrator.on('data-updated', onDataUpdated);
  orchestrator.on('notify', onNotify);

  disposeEventListeners = () => {
    orchestrator?.off('status', onStatus);
    orchestrator?.off('log', onLog);
    orchestrator?.off('data-updated', onDataUpdated);
    orchestrator?.off('notify', onNotify);
  };
}

app.whenReady().then(() => {
  void bootstrap();
});

app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  isQuitting = true;
  if (shutdownInProgress) return;
  shutdownInProgress = true;

  void (async () => {
    try {
      disposeEventListeners?.();
      disposeEventListeners = null;
      disposeTray?.();
      disposeTray = null;

      if (orchestrator) {
        await orchestrator.stopAndDrain(8000);
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.removeAllListeners('close');
        mainWindow.close();
      }
      mainWindow = null;
      db?.close();
      db = null;
    } finally {
      shutdownComplete = true;
      app.quit();
    }
  })();
});

app.on('window-all-closed', () => {
  if (isQuitting) {
    app.quit();
  }
});
