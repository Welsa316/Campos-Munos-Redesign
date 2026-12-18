// First: takes the administrator's test link (#cm-test=…) out of the address
// before the router reads it (utils/testMode.js).
import './utils/testMode.js'
// Remembers the campaign tags on the address the visitor arrived at, before
// the first in-site navigation leaves them behind (utils/attribution.js).
import './utils/attribution.js'
import { createApp } from 'vue'
import App from './App.vue'
import router from './router'
import i18n from './i18n'
import { startFontAwesome } from './icons.js'
import { initAnalytics } from './utils/analytics.js'
import { initCallTracking } from './composables/usePhone.js'
import './style.css'

const app = createApp(App)
app.use(router)
app.use(i18n)
app.mount('#app')

// SPA pageviews + phone/WhatsApp lead tracking (gtag itself loads in index.html).
initAnalytics(router)
// Google Ads website call tracking: swaps the office number for a forwarding
// number for visitors who came from an ad (composables/usePhone.js).
initCallTracking()

// Start the FA dom-watcher after the app mounts so it picks up the initial
// render's icons, then any reactive updates.
startFontAwesome()
