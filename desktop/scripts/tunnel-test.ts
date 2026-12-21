// npm run test:tunnel - the Vela Tunnel address and cap rules (src/shared/tunnel.ts). The iOS app has the same rules.
import assert from 'node:assert/strict'
import { CAP_HEADROOM, capMessage, exceedsCap, tunnelOrigin } from '../src/shared/tunnel'

let passed = 0
const test = (name: string, fn: () => void) => {
  try { fn(); passed++; console.log('  ok  ', name) } catch (e) { console.log('  FAIL', name, '\n       ', (e as Error).message); process.exitCode = 1 }
}

console.log('Address')
test('adds http and port 8000 to a bare name', () => {
  assert.equal(tunnelOrigin('home.duckdns.org'), 'http://home.duckdns.org:8000')
  assert.equal(tunnelOrigin('  Home.DuckDNS.org  '), 'http://home.duckdns.org:8000')
})
test('keeps a port someone typed and the scheme if given', () => {
  assert.equal(tunnelOrigin('1.2.3.4:8000'), 'http://1.2.3.4:8000')
  assert.equal(tunnelOrigin('http://home.duckdns.org:8000/'), 'http://home.duckdns.org:8000')
  assert.equal(tunnelOrigin('https://home.duckdns.org:8000'), 'https://home.duckdns.org:8000')
})
test('drops any path, query or trailing slash', () => {
  assert.equal(tunnelOrigin('home.duckdns.org:8000/v1/hello?x=1'), 'http://home.duckdns.org:8000')
})
test('accepts an IPv6 address', () => {
  assert.equal(tunnelOrigin('[::1]'), 'http://[::1]:8000')
})
test('refuses what is not an address', () => {
  for (const bad of ['', '   ', 'ftp://home.duckdns.org', 'javascript:alert(1)', 'http://user:pw@home.duckdns.org', 'http://', 'a'.repeat(400)]) {
    assert.equal(tunnelOrigin(bad), null, bad)
  }
})

console.log('Cap')
test('a file above the cap (with headroom) is unavailable', () => {
  assert.equal(exceedsCap(9.0, 10), true) // above 85% of 10
  assert.equal(exceedsCap(8.4, 10), false)
  assert.equal(exceedsCap(8.5, 10), false) // exactly at the limit is allowed
  assert.equal(exceedsCap(20, 10), true)
  assert.equal(CAP_HEADROOM, 0.85)
})
test('no cap, or a file of unknown bitrate, is always available', () => {
  assert.equal(exceedsCap(50, null), false)
  assert.equal(exceedsCap(50, undefined), false)
  assert.equal(exceedsCap(undefined, 10), false)
  assert.equal(exceedsCap(NaN, 10), false)
  assert.equal(exceedsCap(50, 0), false)
})
test('the message names the cap', () => {
  assert.match(capMessage(10), /^Your password is restricted to 10 Mbps of streaming\./)
  assert.match(capMessage(10), /more than about 8\.5 Mbps are unavailable/)
  assert.match(capMessage(2.5), /restricted to 2\.5 Mbps/)
})

console.log(`\n${passed} passed`)
