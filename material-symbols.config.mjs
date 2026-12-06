// Material Symbols subset font. Run `npm run icons:sync` after adding an icon.
// Icons are collected from <MaterialIcon name="…"> / `icon: '…'` in src and from
// the Stitch mobile designs; paths resolve relative to this file.
export default {
  fontFamily: 'Material Symbols Outlined',
  axis: 'opsz,wght,FILL,GRAD@24,100..700,0..1,0',
  budgetBytes: 50 * 1024,
  collectors: [
    { type: 'miniprogram-src', root: 'src' },
    { type: 'stitch-html', root: 'stitch/app/html' },
  ],
  emit: [
    {
      file: 'src/styles/material-symbols-font.css',
      format: 'woff2',
      inline: false,
      fontFile: 'src/assets/fonts/material-symbols.woff2',
    },
  ],
}
