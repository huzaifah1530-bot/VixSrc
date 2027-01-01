// `node:https` on Android: requests go through fetch (host/native/http.ts).
// Importing works; calling anything throws NotOnAndroidError (see unavailable.ts).
import { notOnAndroid } from './unavailable'

export const request = notOnAndroid('node:https.request')
export const get = notOnAndroid('node:https.get')
export const Agent = notOnAndroid('node:https.Agent')
export const createServer = notOnAndroid('node:https.createServer')

export type RequestOptions = any

export type Agent = any

export default { request, get, Agent, createServer }
