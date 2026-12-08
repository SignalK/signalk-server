import { major, satisfies } from 'semver'

// @signalk/mdns is an ES module that the server loads with require(), which
// Node supports without a flag from 22.12
const minimumVersion = '>=22.12.0'
export const recommendedVersion = '24'
export const testedNodeVersions = [22, 24, 26]

export function isSupportedNodeVersion(version: string) {
  return satisfies(version, minimumVersion)
}

export function isTestedNodeVersion(version: string) {
  return testedNodeVersions.includes(major(version))
}

export default function checkNodeVersion() {
  if ('SKIP_NODE_VERSION_CHECK' in process.env) return

  if (!isSupportedNodeVersion(process.version)) {
    console.error(
      `The installed version of node (${process.version}) is older than the minimum required version (${minimumVersion}). See https://github.com/SignalK/signalk-server/wiki/Installing-and-Updating-Node.js for more information how to upgrade.`
    )
    process.exit(1)
  } else if (!isTestedNodeVersion(process.version)) {
    console.warn(
      `The installed version of node (${process.version}) is not one Signal K Server is tested on (${testedNodeVersions.join(', ')}); version ${recommendedVersion} is recommended. See https://github.com/SignalK/signalk-server/wiki/Installing-and-Updating-Node.js for more information how to upgrade.`
    )
  }
}
