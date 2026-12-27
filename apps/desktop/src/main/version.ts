/** Compare two SemVer-like release versions without pulling a runtime dependency. */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string) => {
    const [withoutBuild] = value.trim().replace(/^v/i, '').split('+')
    const [core, ...prerelease] = withoutBuild.split('-')
    return {
      core: core.split('.').map((part) => Number.parseInt(part, 10) || 0),
      prerelease: prerelease.length ? prerelease.join('-').split('.') : []
    }
  }
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index += 1) {
    const delta = (a.core[index] || 0) - (b.core[index] || 0)
    if (delta !== 0) return delta > 0 ? 1 : -1
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0
  if (!a.prerelease.length) return 1
  if (!b.prerelease.length) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const x = a.prerelease[index]
    const y = b.prerelease[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNumber = /^\d+$/.test(x)
    const yNumber = /^\d+$/.test(y)
    if (xNumber && yNumber) return Number(x) > Number(y) ? 1 : -1
    if (xNumber) return -1
    if (yNumber) return 1
    return x > y ? 1 : -1
  }
  return 0
}
