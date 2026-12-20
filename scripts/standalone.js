import { readFile, writeFile } from 'node:fs/promises';
import './ambience.js';

const publicRoot = new URL('../public/', import.meta.url);
const read = (path, encoding) => readFile(new URL(path, publicRoot), encoding);
const landingSource = () => readFile(new URL('../src/landing-template.html', import.meta.url), 'utf8');
const inline = async (file, type) => `data:${type};base64,${(await read(`assets/${file}`)).toString('base64')}`;
const [page, style, script, atlas, audio, antonio, manrope, icon, licenseA, licenseM] = await Promise.all([
  landingSource(), read('hero.css', 'utf8'), read('hero.js', 'utf8'), inline('canopy.webp', 'image/webp'),
  inline('garden.wav', 'audio/wav'), inline('antonio.woff2', 'font/woff2'), inline('manrope.woff2', 'font/woff2'),
  inline('relay.svg', 'image/svg+xml'), read('assets/antonio-OFL.txt', 'utf8'), read('assets/manrope-OFL.txt', 'utf8'),
]);

const markup = page.split('<!-- HERO START -->')[1].split('<!-- HERO END -->')[0]
  .replace('class="canopy"', 'class="canopy standalone"')
  .replace('/assets/canopy.webp', atlas).replace('/assets/garden.wav', audio)
  .replace(/<nav aria-label="Main navigation">[\s\S]*?<\/nav>/, '')
  .replace(/<div class="hero-actions">[\s\S]*?<\/div>/,
    '<div class="hero-actions"><button class="hero-pill" type="button">Disperse canopy</button></div>')
  .replace(/<a href="\/arena" class="go" aria-label="Enter the live arena">([\s\S]*?)<\/a>/,
    '<button type="button" class="go" aria-label="Disperse canopy" aria-pressed="false">$1</button>');
const css = style.replace('/assets/antonio.woff2', antonio).replace('/assets/manrope.woff2', manrope);

await writeFile(new URL('hero-standalone.html', publicRoot), `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#120e17">
<title>Relay Market — Interactive Canopy</title>
<link rel="icon" href="${icon}">
<style>${css}
html,body{height:100%;overflow:hidden;overscroll-behavior:none}.standalone{touch-action:none}.standalone button.hero-pill{border:0}.standalone button.go{padding:0}
</style>
</head>
<body>${markup}<script>${script}</script></body>
<!-- Font licenses
${licenseA}
${licenseM}
-->
</html>
`);
console.log('Built public/hero-standalone.html');
