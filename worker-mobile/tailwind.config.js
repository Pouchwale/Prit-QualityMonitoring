const plugin = require('tailwindcss/plugin')

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./App.tsx', './src/**/*.{ts,tsx}'],
  presets: [require('nativewind/preset')],
  // React Native picks a weight by font file, so the font-* classes below name the files (App.tsx loads them).
  corePlugins: { fontWeight: false },
  theme: {
    extend: {
      // PouchWale theme, the same tokens as admin-web/src/index.css (@theme). Yellow, pink, blue and
      // orange are the brand; white is the only neutral; ink draws text, borders and hard edges.
      // Status colours keep their meaning: blue Due, orange Missed, yellow Exception, green Completed.
      borderWidth: { DEFAULT: '2px' },
      colors: {
        pw: {
          yellow: '#F3E33F',
          'yellow-tint': '#FAF1A6',
          'yellow-shade': '#D9C92A',
          pink: '#FE4587',
          'pink-tint': '#FFB5D1',
          'pink-shade': '#D52A6C',
          blue: '#149EDA',
          'blue-tint': '#9CD9EE',
          'blue-shade': '#0E7BAB',
          orange: '#FF561D',
          'orange-tint': '#FFB59A',
          'orange-shade': '#DB3E0B'
        },
        canvas: '#FFFFFF',
        surface: '#FFFFFF',
        subtle: '#FEFAD9',
        line: { DEFAULT: '#FAF1A6', strong: '#111111' },
        ink: { DEFAULT: '#111111', secondary: '#2E2E2E', muted: '#4A4A4A', faint: '#5F5F5F' },
        accent: { DEFAULT: '#D52A6C', press: '#B31F58', soft: '#FFEFF5' },
        success: { DEFAULT: '#047857', bg: '#E6F7EF', line: '#9FE3C3' },
        due: { DEFAULT: '#0B6A94', bg: '#E6F5FB', line: '#9CD9EE' },
        missed: { DEFAULT: '#B92F06', bg: '#FFF0EA', line: '#FFB59A' },
        exception: { DEFAULT: '#6B5F00', bg: '#FEFAD9', line: '#D9C92A' },
        failed: { DEFAULT: '#B92F06', bg: '#FFF0EA', line: '#FFB59A' },
        // Staff (Admin/Manager) screens use the same palette under their own names.
        staff: {
          bg: '#FFFFFF',
          card: '#FFFFFF',
          fill: '#FEFAD9',
          press: '#FAF1A6',
          line: '#FAF1A6',
          field: '#111111',
          ink: '#111111',
          ink2: '#2E2E2E',
          muted: '#4A4A4A',
          faint: '#5F5F5F',
          primary: '#D52A6C',
          accent: '#D52A6C',
          'accent-soft': '#FFEFF5'
        }
      }
    }
  },
  plugins: [
    plugin(({ addUtilities }) => {
      addUtilities({
        '.font-body': { fontFamily: 'Mulish_500Medium' },
        '.font-normal': { fontFamily: 'Mulish_500Medium' },
        '.font-medium': { fontFamily: 'Mulish_600SemiBold' },
        '.font-semibold': { fontFamily: 'Mulish_700Bold' },
        '.font-bold': { fontFamily: 'Mulish_800ExtraBold' },
        '.font-extrabold': { fontFamily: 'Mulish_800ExtraBold' },
        '.font-black': { fontFamily: 'Mada_900Black' },
        '.font-display': { fontFamily: 'Mada_900Black' },
        // PouchWale stamp: a chunky ink edge, heavier on the bottom and right like a hard shadow.
        '.stamp-card': { borderWidth: '2px', borderBottomWidth: '5px', borderRightWidth: '5px', borderColor: '#111111' },
        '.stamp-btn': { borderWidth: '2px', borderBottomWidth: '4px', borderRightWidth: '4px', borderColor: '#111111' }
      })
    })
  ]
}
