const { a8UpdatePublicKey } = require('./package.json');
const { verifyRelease, verifyInstaller } = require('./update-signature.cjs');
const checkInterval = 24 * 60 * 60 * 1000;

function createUpdater({ app, dialog, BrowserWindow, lastCheck, recordCheck, prepareInstall }) {
  let updater;
  let activeCheck;
  let requestedWindow;

  function parentWindow() {
    if (requestedWindow && !requestedWindow.isDestroyed()) return requestedWindow;
    return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  }

  function message(options) {
    const parent = parentWindow();
    return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
  }

  async function runCheck() {
    let installing = false;
    try {
      await recordCheck(Date.now()).catch(error => console.warn('[updates]', error));
      const result = await updater.checkForUpdates();
      if (!result?.isUpdateAvailable) {
        if (requestedWindow) await message({ type: 'info', message: 'A8 IDE 已是最新版本。' });
        return;
      }
      const release = result.updateInfo;
      verifyRelease(release, a8UpdatePublicKey);
      const answer = await message({
        type: 'info',
        message: `发现 A8 IDE 新版本 ${release.version}`,
        detail: '更新下载完成后，A8 IDE 会安装新版并重新打开。',
        buttons: ['安装更新', '稍后'], defaultId: 0, cancelId: 1,
      });
      if (answer.response !== 0) return;
      installing = true;
      const [installer] = await updater.downloadUpdate();
      await verifyInstaller(installer, release);
      await prepareInstall();
      updater.quitAndInstall(true, true);
    } catch (error) {
      console.warn('[updates]', error);
      if (requestedWindow || installing) {
        await message({ type: 'error', message: '暂时无法完成更新。请稍后重试。' });
      }
    }
  }

  async function check(window) {
    if (!updater) {
      if (window) await dialog.showMessageBox(window, { type: 'info', message: process.platform === 'linux'
        ? '请安装新版 A8 IDE 的 .deb 安装包以更新。' : '请使用正式安装版检查更新。' });
      return;
    }
    if (window) requestedWindow = window;
    if (!activeCheck) {
      activeCheck = runCheck().finally(() => {
        activeCheck = undefined;
        requestedWindow = undefined;
      });
    }
    return activeCheck;
  }

  function start() {
    if (process.platform !== 'win32' || !app.isPackaged || !a8UpdatePublicKey) return;
    updater = require('electron-updater').autoUpdater;
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.on('error', error => console.warn('[updates]', error));
    const scheduledCheck = () => {
      if ((lastCheck() ?? 0) <= Date.now() - checkInterval) void check();
    };
    scheduledCheck();
    setInterval(scheduledCheck, 60_000).unref();
  }

  return { check, start };
}

module.exports = { createUpdater };
