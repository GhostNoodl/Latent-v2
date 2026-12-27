// Builds dist-probe: the real Latent page plus a stand-in for the backend.
const fs = require('node:fs');
const path = require('node:path');
const dist = path.join(__dirname, '..', 'dist');
const out = path.join(__dirname, 'dist-probe');
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(dist, out, { recursive: true, filter: f => !f.endsWith('.map') });
const snapshot = JSON.parse(fs.readFileSync(path.join(__dirname, 'snapshot.json'), 'utf8'));
const stub = `
const base = ${JSON.stringify(snapshot)};
const [record] = base.history, [job] = base.jobs;
const hex = n => n.toString(16).padStart(32, '0');
const at = i => new Date(Date.UTC(2026, 9, 1) + (2500 - i) * 60000).toISOString();
const copy = v => JSON.parse(JSON.stringify(v));
base.history = Array.from({ length: 2500 }, (_, i) => ({ ...copy(record), id: hex(i + 1), jobId: hex(90000 + i), createdAt: at(i), imageUrl: 'latent-asset://output/' + hex(i + 1) }));
base.jobs = Array.from({ length: 2500 }, (_, i) => ({ ...copy(job), id: hex(90000 + i), createdAt: at(i) }));
window.latent = new Proxy({ getSnapshot: async () => base }, {
  get: (t, k) => t[k] ?? (String(k).startsWith('on') ? () => () => {} : async () => { throw new Error('stand-in'); }),
});`;
fs.writeFileSync(path.join(out, 'stub.js'), stub);
const html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8').replace(/<script src="\.\/ready\.js"><\/script>/, '');
const ready = '<script src="./ready.js"></script>';
fs.copyFileSync(path.join(__dirname, 'ready.js'), path.join(out, 'ready.js'));
fs.copyFileSync(path.join(__dirname, 'ready.js'), path.join(dist, 'ready.js'));
fs.writeFileSync(path.join(out, 'index.html'), html.replace('<title>', `<script src="./stub.js"></script>${ready}<title>`));
fs.writeFileSync(path.join(dist, 'index.html'), html.replace('<title>', `${ready}<title>`));
