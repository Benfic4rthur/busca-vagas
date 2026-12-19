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
let db: SqliteDatabase | null = null;
let orchestrator: JobAgentOrchestrator | null = null;

// Enforce single instance on Windows
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function resolveAssetPath(filename: string): string {
  const candidates = [
    path.join(process.cwd(), 'build', filename),
    path.join(__dirname, '..', '..', 'build', filename),
    path.join(process.resourcesPath || '', filename),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function createWindow(repos: AppRepositories): BrowserWindow {
  const iconPath = resolveAssetPath('icon.png');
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
    const isAllowed =
      (devUrl && url.startsWith(devUrl)) || url.startsWith('file://');
    if (!isAllowed) {
      event.preventDefault();
      if (isSafeHttpUrl(url)) void shell.openExternal(url);
    }
  });

  win.on('close', (event) => {
    const settings = repos.getSettings();
    if (!isQuitting && settings.minimizeToTray) {
      event.preventDefault();
      win.hide();
      if (settings.notificationsEnabled && Notification.isSupported()) {
        new Notification({
          title: 'Busca Vagas continua em segundo plano',
          body: 'O aplicativo foi minimizado para a bandeja do Windows. Clique no ícone para reabrir.',
        }).show();
      }
    }
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    void win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'));
  }

  return win;
}

function createTray(orch: JobAgentOrchestrator): void {
  const trayIconPath = resolveAssetPath('tray.png');
  const img = fs.existsSync(trayIconPath)
    ? nativeImage.createFromPath(trayIconPath)
    : nativeImage.createEmpty();

  tray = new Tray(img);
  tray.setToolTip('Busca Vagas — Agente Inteligente');

  const rebuildMenu = () => {
    const st = orch.getStatus();
    const menu = Menu.buildFromTemplate([
      {
        label: 'Abrir Busca Vagas',
        click: () => {
          mainWindow?.show();
          mainWindow?.focus();
        },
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
    tray?.setContextMenu(menu);
  };

  rebuildMenu();
  orch.on('status', rebuildMenu);
  tray.on('double-click', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
}

async function bootstrap(): Promise<void> {
  app.setAppUserModelId('br.com.buscavagas.desktop');
  const userDataDir = path.join(app.getPath('userData'), 'busca-vagas-data');
  fs.mkdirSync(userDataDir, { recursive: true });

  db = new SqliteDatabase(path.join(userDataDir, 'busca-vagas.sqlite'));
  await db.open();

  const secretStore = new SecretStore(userDataDir, true);
  const repos = new AppRepositories(db, secretStore);
  const groq = new GroqManager(repos);
  orchestrator = new JobAgentOrchestrator(repos, groq, userDataDir);

  registerIpcHandlers({
    repos,
    groq,
    orchestrator,
    getWindow: () => mainWindow,
  });

  mainWindow = createWindow(repos);
  createTray(orchestrator);

  // Forward live orchestrator events to renderer & native Windows notifications
  orchestrator.on('status', (status) => {
    mainWindow?.webContents.send(IPC_CHANNELS.EVENT_AGENT_STATUS, status);
  });
  orchestrator.on('log', (logRecord) => {
    mainWindow?.webContents.send(IPC_CHANNELS.EVENT_ACTIVITY_LOG, logRecord);
  });
  orchestrator.on('data-updated', () => {
    mainWindow?.webContents.send(IPC_CHANNELS.EVENT_DATA_UPDATED);
  });
  orchestrator.on('notify', (evt: NotificationEvent) => {
    if (Notification.isSupported()) {
      new Notification({ title: evt.title, body: evt.body }).show();
    }
  });
}

app.whenReady().then(() => {
  void bootstrap();
});

app.on('before-quit', () => {
  isQuitting = true;
  orchestrator?.stop();
  db?.close();
});

app.on('window-all-closed', () => {
  if (isQuitting) {
    app.quit();
  }
});
