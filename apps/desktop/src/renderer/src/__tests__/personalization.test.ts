import { describe, expect, it } from 'vitest'
import { BUILTIN_TEMPLATES, derivePalette, normalizeHex } from '../personalization'
import { EN_TRANSLATIONS } from '../translations'

function luminance(hex: string): number {
  const value = hex.replace('#', '')
  const channels = [0, 2, 4].map((index) => parseInt(value.slice(index, index + 2), 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4))
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
}

describe('workbench personalization palette', () => {
  it('normalizes shorthand and full hex colors', () => {
    expect(normalizeHex('#ABC')).toBe('#aabbcc')
    expect(normalizeHex('FF7A2F')).toBe('#ff7a2f')
    expect(normalizeHex('rgb(255,0,0)')).toBeNull()
    expect(normalizeHex('#12345')).toBeNull()
  })

  it('derives a readable deep accent for light surfaces from custom colors', () => {
    for (const accent of ['#3b82f6', '#8b5cf6', '#ffff00', '#55aaff']) {
      const palette = derivePalette(accent)
      expect(palette.signal).toBe(accent)
      expect(1.05 / (luminance(palette.deep) + 0.05)).toBeGreaterThanOrEqual(4.5)
      expect(palette.rgb.split(',').map((part) => Number(part.trim()))).toHaveLength(3)
    }
  })

  it('keeps the explicit editorial and blueprint deep accents', () => {
    expect(derivePalette('#ff7a2f', '#c25014').deep).toBe('#c25014')
    expect(derivePalette('#e05a3f', '#a33422').deep).toBe('#a33422')
    expect(derivePalette('#55aaff', '#1b63b8').deep).toBe('#1b63b8')
  })

  it('ships a dedicated full-light built-in template', () => {
    expect(BUILTIN_TEMPLATES.map((template) => template.id)).toEqual(['signal-desk', 'daylight', 'editorial', 'blueprint'])
    expect(BUILTIN_TEMPLATES.find((template) => template.id === 'daylight')?.name).toBe('浅色')
  })

  it('includes English copy for the new workbench surfaces', () => {
    expect(EN_TRANSLATIONS['总览']).toBe('Overview')
    expect(EN_TRANSLATIONS['操作手册']).toBe('User Manual')
    expect(EN_TRANSLATIONS['控制台新人指引']).toBe('Welcome to your workbench')
    expect(EN_TRANSLATIONS['信号台']).toBe('Signal Desk')
    expect(EN_TRANSLATIONS['把需求，'].endsWith(' ')).toBe(true)
  })
})
