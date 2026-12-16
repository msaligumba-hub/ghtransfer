'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = async (ch, ...args) => {
  const r = await ipcRenderer.invoke(ch, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

contextBridge.exposeInMainWorld('ght', {
  info: () => call('app:info'),
  openHelp: (key) => call('app:openHelp', key),
  getSettings: () => call('settings:get'),
  saveSettings: (s) => call('settings:save', s),
  listAccounts: () => call('accounts:list'),
  addAccount: (provider, hint) => call('accounts:add', provider, hint),
  removeAccount: (id) => call('accounts:remove', id),
  roots: (accountId) => call('drive:roots', accountId),
  list: (accountId, folder) => call('drive:list', accountId, folder),
  mkdir: (accountId, parent, name) => call('drive:mkdir', accountId, parent, name),
  startTransfer: (req) => call('transfer:start', req),
  cancelTransfer: (id) => call('transfer:cancel', id),
  resumeTransfer: (id) => call('transfer:resume', id),
  listTransfers: () => call('transfer:list'),
  transferDetails: (id) => call('transfer:details', id),
  openReport: (id) => call('transfer:openReport', id),
  clearTransfers: () => call('transfer:clear'),
  onTransfer: (fn) => ipcRenderer.on('transfer:update', (_e, s) => fn(s)),
  updateStatus: () => call('update:status'),
  checkUpdate: () => call('update:check'),
  downloadUpdate: () => call('update:download'),
  installUpdate: () => call('update:install'),
  onUpdate: (fn) => ipcRenderer.on('update:status', (_e, s) => fn(s)),
});
