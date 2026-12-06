/**
 * Installs (or, with "uninstall", removes) the "Quality Server" Windows service with node-windows.
 * Must run as administrator: install-service.ps1 asks Windows for that. The service starts with the
 * PC (no login needed) and Windows starts it again whenever it stops.
 *
 *   node service/install-service.mjs            install and start
 *   node service/install-service.mjs uninstall  stop and remove
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import nw from 'node-windows'

const here = path.dirname(fileURLToPath(import.meta.url))
const svc = new nw.Service({
  name: 'Quality Server',
  description: 'Quality Monitoring backend (API 4000, admin panel 5000, HTTPS 4443). Mails ai@pouchwale.com when it goes down or starts.',
  script: path.join(here, 'quality-service.mjs'),
  workingDirectory: path.resolve(here, '..'),
  // Restart quickly after a stop, a little slower each time; never give up.
  wait: 5,
  grow: 0.25,
  maxRestarts: 1000,
  abortOnError: false,
  stopparentfirst: true
})

const mode = process.argv[2] ?? 'install'
svc.on('install', () => { console.log('installed; starting'); svc.start() })
svc.on('alreadyinstalled', () => { console.log('already installed; starting'); svc.start() })
svc.on('start', () => console.log('started'))
svc.on('uninstall', () => console.log('uninstalled'))
svc.on('error', (e) => console.error('error:', e))
if (mode === 'uninstall') svc.uninstall()
else svc.install()
