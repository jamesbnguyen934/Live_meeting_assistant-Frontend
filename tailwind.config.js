/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        'panel': '#3f3f42',
        'panel-dark': '#2d2d30',
        'app-blue': '#1a56db',
      },
    },
  },
  plugins: [],
}
