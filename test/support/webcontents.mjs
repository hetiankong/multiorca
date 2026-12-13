import { writeFile } from 'node:fs/promises'

export function connectView(app, id) {
  const evaluate = (operation, args) =>
    app.evaluate(
      async ({ webContents }, { id, operation, args }) => {
        const view = webContents.fromId(id)
        if (!view || view.isDestroyed()) throw new Error('The view was destroyed')
        return view.executeJavaScript(`(${operation})(...${JSON.stringify(args)})`)
      },
      { id, operation: String(operation), args }
    )

  const command = (method, params) =>
    app.evaluate(
      async ({ webContents }, { id, method, params }) => {
        const view = webContents.fromId(id)
        if (!view || view.isDestroyed()) throw new Error('The view was destroyed')
        if (!view.debugger.isAttached()) view.debugger.attach('1.3')
        return view.debugger.sendCommand(method, params)
      },
      { id, method, params }
    )

  return {
    id,
    evaluate(operation, ...args) {
      return evaluate(operation, args)
    },
    async click(selector) {
      const position = await evaluate(
        (selector) => {
          const element = document.querySelector(selector)
          if (!element || !(element instanceof HTMLElement))
            throw new Error('Missing target ' + selector)
          const bounds = element.getBoundingClientRect()
          if (!bounds.width || !bounds.height) throw new Error('Invisible target ' + selector)
          return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
        },
        [selector]
      )
      await command('Input.dispatchMouseEvent', {
        ...position,
        type: 'mousePressed',
        button: 'left',
        clickCount: 1
      })
      await command('Input.dispatchMouseEvent', {
        ...position,
        type: 'mouseReleased',
        button: 'left',
        clickCount: 1
      })
    },
    async modeKey(keyCode) {
      await app.evaluate(
        ({ webContents }, { id, keyCode }) => {
          const view = webContents.fromId(id)
          if (!view || view.isDestroyed()) throw new Error('The view was destroyed')
          const modifiers = ['control', 'meta']
          view.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
          view.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
        },
        { id, keyCode }
      )
    },
    async screenshot({ path }) {
      const { data } = await command('Page.captureScreenshot', { format: 'png', fromSurface: true })
      const png = Buffer.from(data, 'base64')
      await writeFile(path, png)
      return png
    }
  }
}
