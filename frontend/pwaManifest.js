// The one installation manifest. The build writes it as /manifest.webmanifest, links it from the
// page and precaches it; the server answers the earlier /manifest.json address with the same file.
// A second, hand-kept public/manifest.json used to ship beside it with other values, and the
// browser chose that one, which the worker did not keep for offline use (FIX-078).
//
// `id`, `scope` and `start_url` are what an installed copy is recognised by: do not change them.
const SHORTCUT_ICON = [{ src: '/icons/logo-96.png', sizes: '96x96', type: 'image/png' }]
const SCREENSHOT_SIZE = '1400x875'

export const pwaManifest = {
  id: '/',
  name: 'GearCargo',
  short_name: 'GearCargo',
  description: 'Track fuel, services, repairs, and more for your vehicles',
  lang: 'en',
  dir: 'ltr',
  // The same colour as the page's own theme-color tag in index.html.
  theme_color: '#1e293b',
  background_color: '#0f172a',
  display: 'standalone',
  orientation: 'portrait-primary',
  scope: '/',
  start_url: '/',
  icons: [
    {
      src: '/icons/logo-72.png',
      sizes: '72x72',
      type: 'image/png',
      purpose: 'any'
    },
    {
      src: '/icons/logo-96.png',
      sizes: '96x96',
      type: 'image/png',
      purpose: 'any'
    },
    {
      src: '/icons/logo-128.png',
      sizes: '128x128',
      type: 'image/png',
      purpose: 'any'
    },
    {
      src: '/icons/logo-144.png',
      sizes: '144x144',
      type: 'image/png',
      purpose: 'any'
    },
    {
      src: '/icons/logo-152.png',
      sizes: '152x152',
      type: 'image/png',
      purpose: 'any'
    },
    {
      src: '/icons/logo-192.png',
      sizes: '192x192',
      type: 'image/png',
      purpose: 'any'
    },
    {
      src: '/icons/logo-384.png',
      sizes: '384x384',
      type: 'image/png',
      purpose: 'any'
    },
    {
      src: '/icons/logo-512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'any'
    },
    // Maskable icons are a separate, FULL-BLEED artwork: the platform
    // crops a maskable icon to its own shape (circle, squircle, rounded
    // square) and keeps only the inner 80%. The round icons above have
    // transparent corners, so reusing them here would clip the badge and
    // leave platform background showing through.
    {
      src: '/icons/logo-maskable-192.png',
      sizes: '192x192',
      type: 'image/png',
      purpose: 'maskable'
    },
    {
      src: '/icons/logo-maskable-512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable'
    }
  ],  categories: ['utilities', 'productivity'],
  shortcuts: [
    { name: 'Add Fuel', short_name: 'Fuel', description: 'Add a new fuel entry', url: '/fuel/add', icons: SHORTCUT_ICON },
    { name: 'Add Service', short_name: 'Service', description: 'Log a service or expense', url: '/services/add', icons: SHORTCUT_ICON },
    { name: 'My Vehicles', short_name: 'Vehicles', description: 'View your vehicles', url: '/vehicles', icons: SHORTCUT_ICON },
  ],
  // Web Share Target: the OS share sheet sends a receipt photo to the worker, which keeps the
  // file and redirects into the app (see src/sw.js). Only images are offered: the share page
  // previews the file as an image and has no PDF view.
  share_target: {
    action: '/share-target',
    method: 'POST',
    enctype: 'multipart/form-data',
    params: {
      title: 'title',
      text: 'text',
      url: 'url',
      files: [{ name: 'receipt', accept: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/*'] }],
    },
  },
  launch_handler: { client_mode: 'navigate-existing' },
  handle_links: 'preferred',
  // Fetched by the browser's install dialog only; the worker does not precache them.
  screenshots: [
    { src: '/screenshots/expenses.png', sizes: SCREENSHOT_SIZE, type: 'image/png', form_factor: 'wide',
      label: 'Track fuel, servicing and every vehicle expense' },
    { src: '/screenshots/vehicle-detail.png', sizes: SCREENSHOT_SIZE, type: 'image/png', form_factor: 'wide',
      label: 'A complete maintenance history for each vehicle' },
  ],
  prefer_related_applications: false,
  related_applications: [],
}
