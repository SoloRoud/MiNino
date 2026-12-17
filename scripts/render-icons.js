'use strict';
// Genera los iconos (app y barra de menús) a partir de SVG. Uso: npm run icons
const fs = require('node:fs');
const path = require('node:path');
const { findBrowser } = require('../src/main/tools/browser-manager');

const APP_SVG = (size) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 1024 1024">
  <defs><radialGradient id="bg" cx="50%" cy="35%" r="80%"><stop offset="0" stop-color="#2b2236"/><stop offset="1" stop-color="#120e18"/></radialGradient>
  <clipPath id="sq"><rect x="40" y="40" width="944" height="944" rx="214"/></clipPath></defs>
  <rect x="40" y="40" width="944" height="944" rx="214" fill="url(#bg)"/>
  <g clip-path="url(#sq)">
    <polygon points="206,520 232,196 470,368" fill="#0c0910" stroke="#0c0910" stroke-width="20" stroke-linejoin="round"/>
    <polygon points="818,520 792,196 554,368" fill="#0c0910" stroke="#0c0910" stroke-width="20" stroke-linejoin="round"/>
    <polygon points="262,470 274,276 408,376" fill="#4a1f2b"/><polygon points="762,470 750,276 616,376" fill="#4a1f2b"/>
    <ellipse cx="512" cy="560" rx="330" ry="285" fill="#0c0910"/>
    <ellipse cx="392" cy="530" rx="72" ry="86" fill="#f6c21c"/><ellipse cx="632" cy="530" rx="72" ry="86" fill="#f6c21c"/>
    <ellipse cx="392" cy="530" rx="24" ry="68" fill="#0a070d"/><ellipse cx="632" cy="530" rx="24" ry="68" fill="#0a070d"/>
    <ellipse cx="372" cy="502" rx="14" ry="18" fill="#fff" opacity=".85"/><ellipse cx="612" cy="502" rx="14" ry="18" fill="#fff" opacity=".85"/>
    <path d="M478 650 L546 650 L512 692Z" fill="#e4495a"/>
    <path d="M512 692 Q462 750 410 722 M512 692 Q562 750 614 722" stroke="#8b7f9c" stroke-width="18" fill="none" stroke-linecap="round"/>
    <path d="M120 830 Q512 960 904 830 L904 1000 L120 1000Z" fill="#d62839"/>
    <path d="M120 830 Q512 960 904 830" stroke="#a81d2c" stroke-width="14" fill="none"/>
  </g></svg>`;

// Plantilla de la barra de menús: solo importa la transparencia (macOS la tiñe sola).
const TRAY_SVG = (size) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 44 44">
  <defs><mask id="m"><rect width="44" height="44" fill="#fff"/><ellipse cx="15.5" cy="22" rx="3" ry="3.8" fill="#000"/><ellipse cx="28.5" cy="22" rx="3" ry="3.8" fill="#000"/></mask></defs>
  <g mask="url(#m)" fill="#000"><polygon points="5,24 7,6 18,13"/><polygon points="39,24 37,6 26,13"/><ellipse cx="22" cy="25" rx="17" ry="14"/></g>
  <path d="M5 36 Q22 42 39 36 L39 40 Q22 46 5 40Z" fill="#000"/></svg>`;

async function launch() {
  let chromium;
  try { ({ chromium } = require('playwright-core')); } catch { ({ chromium } = require('playwright')); }
  const exe = findBrowser();
  try { return await chromium.launch(exe ? { executablePath: exe } : {}); } catch { return require('playwright').chromium.launch(); }
}

(async () => {
  const root = path.join(__dirname, '..');
  const browser = await launch();
  const render = async (svg, size, file, { transparent = true } = {}) => {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`);
    await page.screenshot({ path: file, omitBackground: transparent, clip: { x: 0, y: 0, width: size, height: size } });
    await page.close();
    console.log('✓', path.relative(root, file));
  };
  await render(APP_SVG(1024), 1024, path.join(root, 'build', 'icon.png'));
  await render(APP_SVG(512), 512, path.join(root, 'assets', 'icon.png'));
  await render(TRAY_SVG(22), 22, path.join(root, 'assets', 'trayTemplate.png'));
  await render(TRAY_SVG(44), 44, path.join(root, 'assets', 'trayTemplate@2x.png'));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
