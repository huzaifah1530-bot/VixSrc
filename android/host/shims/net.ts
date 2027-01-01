// `node:net` on Android: there are no sockets in the WebView; the computer link has its own plugin.
// Importing works; calling anything throws NotOnAndroidError (see unavailable.ts).
import { notOnAndroid } from './unavailable'

export const createServer = notOnAndroid('node:net.createServer')
export const createConnection = notOnAndroid('node:net.createConnection')
export const connect = notOnAndroid('node:net.connect')
export const Socket = notOnAndroid('node:net.Socket')
export const Server = notOnAndroid('node:net.Server')
export const isIP = notOnAndroid('node:net.isIP')
export const isIPv4 = notOnAndroid('node:net.isIPv4')
export const isIPv6 = notOnAndroid('node:net.isIPv6')

export type AddressInfo = any

export type Socket = any
export type Server = any

export default { createServer, createConnection, connect, Socket, Server, isIP, isIPv4, isIPv6 }
