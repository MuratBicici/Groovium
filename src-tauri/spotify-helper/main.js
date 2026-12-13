// Spotify's player, for a system whose webview cannot host it.
//
// Spotify's Web Playback SDK needs Widevine, and WebKitGTK has none. This is a
// window nobody sees, in an Electron that does have it (castLabs' build), with
// the SDK in it and nothing else. Groovium starts it, speaks to it in lines of
// JSON over its standard input and output, and ends it: see
// `src-tauri/src/spotify/helper.rs` and `src/core/providers/spotifySdk.ts`.
//
// No address to listen on and no port: only the process that started it can
// say anything to it. Nothing here is logged, since tokens pass through.
const { app, components, BrowserWindow, ipcMain, protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const PAGE = 'groovium://player/';
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/page.js': ['page.js', 'text/javascript'] };

const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

// Where the Widevine module is kept once it has been fetched.
const data = process.argv.find((arg) => arg.startsWith('--groovium-data='));
if (data) app.setPath('userData', data.slice('--groovium-data='.length));

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// The desktop's media controls are Groovium's to fill in, not this window's.
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,MediaSessionService');
// Never seen, so nothing here is worth a graphics process.
app.disableHardwareAcceleration();

// The SDK asks for a secure context, which a page opened as a file is not.
protocol.registerSchemesAsPrivileged([
  { scheme: 'groovium', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let win = null;
// What Groovium said before the page was there to hear it.
let waiting = [];

const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (waiting) waiting.push(message);
  else win?.webContents.send('to-page', message);
});
// Groovium has gone, however it went. Music nobody can stop must not go on.
input.on('close', () => app.exit(0));

ipcMain.on('from-page', (_event, message) => {
  say(message);
  if (message.type !== 'loaded') return;
  for (const held of waiting ?? []) win?.webContents.send('to-page', held);
  waiting = null;
});

app.on('window-all-closed', () => app.exit(0));

app.whenReady().then(async () => {
  if (!components) {
    say({ type: 'failed', message: 'This helper has no Widevine support.' });
    return;
  }
  // Fetched from Google the first time, which can take a minute or two.
  say({ type: 'preparing' });
  try {
    await components.whenReady();
  } catch (err) {
    say({ type: 'failed', message: `Widevine could not be installed: ${err.message}` });
    return;
  }

  protocol.handle('groovium', (request) => {
    const file = FILES[new URL(request.url).pathname];
    if (!file) return new Response(null, { status: 404 });
    return new Response(fs.readFileSync(path.join(__dirname, file[0])), { headers: { 'content-type': file[1] } });
  });

  win = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // Hidden is how it lives; its timers have to run all the same.
      backgroundThrottling: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  // Groovium starts another when this one ends, which is the way back.
  win.webContents.on('render-process-gone', () => app.exit(1));
  win.loadURL(PAGE).catch((err) => say({ type: 'failed', message: `The player page did not open: ${err.message}` }));
});
