import { describe, expect, it } from 'vitest'
import { compareVersions } from '../version'

describe('compareVersions', () => {
  it('detects newer stable releases', () => {
    expect(compareVersions('0.12.0', '0.11.2')).toBe(1)
    expect(compareVersions('0.12.1', '0.12.0')).toBe(1)
    expect(compareVersions('1.0.0', '0.12.0')).toBe(1)
    expect(compareVersions('0.12.0', '0.12.0')).toBe(0)
    expect(compareVersions('0.11.2', '0.12.0')).toBe(-1)
  })

  it('accepts a v prefix and ignores build metadata', () => {
    expect(compareVersions('v0.12.0', '0.12.0')).toBe(0)
    expect(compareVersions('0.12.0+build.7', '0.12.0')).toBe(0)
  })

  it('orders prereleases before the stable release', () => {
    expect(compareVersions('0.12.0-beta.1', '0.12.0')).toBe(-1)
    expect(compareVersions('0.12.0', '0.12.0-beta.1')).toBe(1)
    expect(compareVersions('0.12.0-beta.2', '0.12.0-beta.1')).toBe(1)
    expect(compareVersions('0.12.0-beta', '0.12.0-beta.1')).toBe(-1)
  })
})
