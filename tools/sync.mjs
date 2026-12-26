// Pace Notes and Pace Notes Voice share their code. Edit pacenotes-voice/, then run
//   node tools/sync.mjs
// to copy it to pacenotes/. Only config.js, sw.js's first lines, the icons and a few words differ.
import fs from 'node:fs';
const A = new URL('../pacenotes-voice/', import.meta.url), B = new URL('../pacenotes/', import.meta.url), read = f => fs.readFileSync(new URL(f, A), 'utf8');
for (const f of ['app.js', 'road.js', 'route.js', 'hills.js', 'eyes.js', 'look.js', 'vision.js', 'worker.js', 'maps.js', 'store.js', 'audio.js', 'style.css', 'data/dragon.json']) fs.copyFileSync(new URL(f, A), new URL(f, B));
fs.cpSync(new URL('test/', A), new URL('test/', B), { recursive: true });
fs.writeFileSync(new URL('config.js', B), read('config.js').replace('VOICE = true', 'VOICE = false').replace("'pacenotes-voice'", "'pacenotes'").replace("'pnv.settings'", "'pn.settings'").replace("'pnvReloaded'", "'pnReloaded'"));
fs.writeFileSync(new URL('sw.js', B), read('sw.js').replace(/^const VERSION = 'pnv-(\d+)'.*$/m, "const VERSION = 'pn-$1', HERE = '/pacenotes/', EXTRA = [];"));
// <!--voice-->…<!--/voice--> is only for Voice; <!--plain …--> only for the other one.
fs.writeFileSync(new URL('index.html', B), read('index.html').replace(/<!--voice-->[\s\S]*?<!--\/voice-->/g, '').replace(/<!--plain ([\s\S]*?)-->/g, '$1').replaceAll('Notes Voice', 'Pace Notes').replaceAll('Pace Pace Notes', 'Pace Notes'));
