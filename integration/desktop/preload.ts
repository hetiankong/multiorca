import { contextBridge, ipcRenderer as nativeIpc } from 'electron'
const ipcRenderer = {
  invoke: (key, ...args) => nativeIpc.invoke('multiorca:' + key, ...args),
  send: (key, ...args) => nativeIpc.send('multiorca:' + key, ...args),
  sendSync: (key, ...args) => nativeIpc.sendSync('multiorca:' + key, ...args),
  on: (key, fn) => nativeIpc.on(key, fn),
  removeListener: (key, fn) => nativeIpc.removeListener(key, fn)
}
