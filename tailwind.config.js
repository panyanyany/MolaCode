/** @type {import('tailwindcss').Config} */
module.exports = {
  prefix: 'tw-',
  content: [
    './src/**/*.{ts,js,html}',
    './public/index.html',
  ],
  corePlugins: {
    preflight: false,
  },
  theme: {
    extend: {},
  },
};
