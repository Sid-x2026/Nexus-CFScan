/** @type {import('tailwindcss').Config} */
export default {
  content: [
    './index.html',
    './src/**/*.{js,ts,jsx,tsx}',
  ],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        ios: {
          blue: '#007AFF',
          'blue-dark': '#0A84FF',
          gray: '#F2F2F7',
          'gray-2': '#E5E5EA',
          'gray-3': '#C7C7CC',
          'gray-4': '#8E8E93',
          green: '#34C759',
          red: '#FF3B30',
          orange: '#FF9500',
          yellow: '#FFCC00',
          teal: '#5AC8FA',
          purple: '#AF52DE',
        },
      },
      fontFamily: {
        sans: ['-apple-system', 'BlinkMacSystemFont', 'SF Pro Text', 'SF Pro Display', 'Helvetica Neue', 'PingFang SC', 'Microsoft YaHei', 'sans-serif'],
      },
      borderRadius: {
        'ios': '20px',
        'ios-sm': '14px',
      },
      boxShadow: {
        'ios': '0 1px 3px rgba(0,0,0,0.06), 0 8px 24px rgba(0,0,0,0.06)',
        'ios-lg': '0 2px 8px rgba(0,0,0,0.08), 0 16px 40px rgba(0,0,0,0.10)',
      },
    },
  },
  plugins: [],
}
