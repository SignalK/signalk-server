import { expect } from 'chai'
import { bareHost, urlHost } from './ip-host'

describe('ip-host', () => {
  it('strips the brackets of an IPv6 address', () => {
    expect(bareHost('[2001:db8::1]')).to.equal('2001:db8::1')
    expect(bareHost(' [::1] ')).to.equal('::1')
  })

  it('leaves names and IPv4 addresses as they are', () => {
    expect(bareHost('boat.local')).to.equal('boat.local')
    expect(bareHost('192.168.1.5')).to.equal('192.168.1.5')
  })

  it('brackets an IPv6 address for a URL whichever way it was entered', () => {
    expect(urlHost('2001:db8::1')).to.equal('[2001:db8::1]')
    expect(urlHost('[2001:db8::1]')).to.equal('[2001:db8::1]')
  })

  it('does not bracket names or IPv4 addresses', () => {
    expect(urlHost('boat.local')).to.equal('boat.local')
    expect(urlHost('10.0.0.2')).to.equal('10.0.0.2')
  })
})
