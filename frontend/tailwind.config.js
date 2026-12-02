/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        brand: {
          bg: '#BDB9C9',
          primary: '#10802E',
          secondary: '#274C0A',
        }
      },
      fontFamily: {
        sans: ['"Istok Web"', 'sans-serif'],
      }
    },
  },
  plugins: [],
}
