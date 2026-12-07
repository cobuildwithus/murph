import { randomInt } from 'node:crypto'
import type { Socket } from 'node:dgram'
import { once } from 'node:events'

export async function bindCliTimingReceiver(socket: Socket): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    // The production sender accepts only the dynamic/private port range.
    const port = randomInt(49_152, 65_536)
    const listening = once(socket, 'listening')
    socket.bind(port, '127.0.0.1')
    try {
      await listening
      return port
    } catch (error) {
      if (attempt >= 16 || !error || typeof error !== 'object' || !('code' in error) || error.code !== 'EADDRINUSE') {
        throw error
      }
    }
  }
}
