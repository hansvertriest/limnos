/**
 * The volcano skin's colours per tone, and the bitmap pixel font, for the renderer. Taken from the
 * Forge notch prototype (a3 v5, section 2 · Volcano).
 * @mechanic notch-renderer
 */
import type { NotchTone } from './notch-frame';

export const PALETTE: Readonly<Record<NotchTone, string>> = {
  'glow': '#fff0a8', 'lava': '#ff9b26', 'ember': '#ff4d1a', 'magma': '#b8240f', 'char': '#4f0b05', 'crust': '#3a1a12', 'crust-deep': '#2a0d06',
  'glass': '#e0d8ff', 'obsidian': '#a08fd6', 'obsidian-dark': '#3d3459', 'obsidian-deep': '#2a2340',
  'basalt-hi': '#aaa49e', 'basalt': '#57514d', 'basalt-dark': '#3b3633',
  'rock-hi': '#7a706a', 'rock-lit': '#6a605a', 'rock': '#3a3330', 'rock-mid': '#332c29', 'rock-dark': '#2a2422', 'rock-deep': '#1f1a18',
  'rock-shadow': '#2b2725', 'pit': '#2f2927', 'pit-deep': '#110d0c', 'slot': '#2b2826', 'void': '#000000',
  'ash-hi': '#b0a8a0', 'ash': '#8a827c', 'ash-mid': '#6a625d', 'ash-dark': '#4a4441',
  'ink': '#ece6e0', 'ink-title': '#d0c8c2', 'ink-soft': '#a39a94', 'ink-cool': '#9a928c', 'ink-dim': '#70675f',
  'cooling': '#ff9b26', 'ash-text': '#9a928c', 'ash-text-pale': '#bdb3ab',
  'fissure': '#ff4d6d', 'fissure-dark': '#5a1024', 'scar': '#7a3a44',
  'camera': '#0b0b0e', 'lens': '#1c2633',
};

/** What a heat above 0 tints towards: white hot, lava or ember. */
export const HEAT_TONES = { high: PALETTE.glow, mid: PALETTE.lava, low: PALETTE.ember } as const;

/** The block font: 3×5 glyphs (15 cells), and 5×5 for the wide letters (25 cells), row by row. */
export const BLOCK_FONT: Readonly<Record<string, string>> = {
  'A': '010101111101101', 'B': '110101110101110', 'C': '011100100100011', 'D': '110101101101110', 'E': '111100110100111',
  'F': '111100110100100', 'G': '011100101101011', 'H': '101101111101101', 'I': '111010010010111', 'J': '001001001101010',
  'K': '1000110010111001001010001', 'L': '100100100100111', 'M': '1000111011101011000110001', 'N': '1000111001101011001110001',
  'O': '010101101101010', 'P': '110101110100100', 'Q': '010101101110011', 'R': '110101110101101', 'S': '011100010001110',
  'T': '111010010010010', 'U': '101101101101111', 'V': '101101101101010', 'W': '1000110001101011101110001', 'X': '101101010101101',
  'Y': '101101010010010', 'Z': '111001010100111',
  '0': '111101101101111', '1': '010110010010111', '2': '111001111100111', '3': '111001011001111', '4': '101101111001001',
  '5': '111100111001111', '6': '111100111101111', '7': '111001010010010', '8': '111101111101111', '9': '111101111001111',
  '-': '000000111000000', '/': '001001010100100', '+': '000010111010000', '!': '010010010000010', '·': '000000010000000',
  '.': '000000000000010', ':': '000010000010000', '$': '011110010011110', ' ': '000000000000000',
};

export const MONO_FAMILY = 'ui-monospace, SFMono-Regular, Menlo, monospace';
