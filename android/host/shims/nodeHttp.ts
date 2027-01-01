// `node:http` on Android: there are no local servers in the WebView; VelaMedia serves 127.0.0.1.
// Importing works; calling anything throws NotOnAndroidError (see unavailable.ts).
import { notOnAndroid } from './unavailable'

export const createServer = notOnAndroid('node:http.createServer')
export const request = notOnAndroid('node:http.request')
export const get = notOnAndroid('node:http.get')
export const Agent = notOnAndroid('node:http.Agent')
export const Server = notOnAndroid('node:http.Server')
export const IncomingMessage = notOnAndroid('node:http.IncomingMessage')
export const ServerResponse = notOnAndroid('node:http.ServerResponse')
export const STATUS_CODES = notOnAndroid('node:http.STATUS_CODES')

export type RequestListener = any

export type Server = any
export type IncomingMessage = any
export type ServerResponse = any
export type Agent = any

export default { createServer, request, get, Agent, Server, IncomingMessage, ServerResponse, STATUS_CODES }
