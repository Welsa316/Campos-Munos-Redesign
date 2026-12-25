import { ref } from 'vue'
import { trackEvent } from '../utils/analytics.js'

// The office number as the site shows it, swappable by Google Ads website call
// tracking. A visitor who arrives from a Google ad gets a Google forwarding
// number in its place, so Google Ads can tell which campaign each call came
// from; everyone else keeps the office number. Every visible number and tel:
// link on the public site reads these two refs.
//
// Module-level, so the swapped number survives route changes and is shared
// by every component. The defaults are the real number in its usual format,
// so nothing changes on load unless Google swaps it.
//
// SEO markup (JSON-LD in index.html), WhatsApp links and the "Text us" sms:
// link keep the real number: a forwarding number takes calls only.

const ADS_CONVERSION = 'AW-16893588137/QPbfCJ7i_csdEKnlvvc-'
// Must match the displayed number exactly, character for character.
const OFFICE_NUMBER = '(504) 910-6508'

export const phoneText = ref(OFFICE_NUMBER)
export const phoneHref = ref('tel:+15049106508')

// One event per page load is enough to count visitors who got a swap.
let swapReported = false

export function usePhone() {
  return { phoneText, phoneHref }
}

/** Ask Google Ads for a forwarding number. Call once, after the app mounts. */
export function initCallTracking() {
  if (typeof window === 'undefined' || typeof window.gtag !== 'function') return
  try {
    window.gtag('config', ADS_CONVERSION, {
      phone_conversion_number: OFFICE_NUMBER,
      phone_conversion_callback: (formatted, mobile) => {
        if (formatted) phoneText.value = formatted
        if (mobile) phoneHref.value = 'tel:' + mobile
        // Tells GA4 that this visitor was shown a forwarding number, so the
        // firm can see how many ad visitors get one (and on which devices)
        // instead of inferring it from calls. The number itself is not sent.
        if (formatted && formatted !== OFFICE_NUMBER && !swapReported) {
          swapReported = true
          trackEvent('call_number_swapped')
        }
      },
    })
  } catch { /* call tracking must never break the page */ }
}
