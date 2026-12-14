<template>
  <div>
    <!-- Hero strip -->
    <section class="relative pt-36 pb-24 overflow-hidden">
      <div class="absolute inset-0 bg-brand-surface"></div>
      <div class="absolute top-0 right-0 w-1/2 h-full bg-gradient-to-l from-brand-navy/[0.03] to-transparent pointer-events-none"></div>
      <div class="relative max-w-7xl mx-auto px-6">
        <div class="reveal">
          <p class="hidden md:block font-ui text-base tracking-[0.2em] text-brand-navy uppercase mb-4">{{ $t('contact.subtitleAlt') }}</p>
          <h1 class="font-heading text-5xl md:text-7xl lg:text-8xl font-bold text-brand-navy leading-[0.95]">
            {{ $t('contact.title') }}
          </h1>
          <p class="hidden md:block text-gray-500 text-2xl mt-4 max-w-lg">{{ $t('contact.subtitle') }}</p>
          <a :href="phoneHref"
            class="inline-flex items-center gap-4 mt-8 font-heading text-2xl md:text-3xl text-brand-navy hover:opacity-80 transition-opacity">
            <span class="w-14 h-14 rounded-xl bg-brand-navy/10 flex items-center justify-center flex-shrink-0">
              <i class="fa-solid fa-phone text-xl" aria-hidden="true"></i>
            </span>
            {{ intlPhone }}
          </a>
        </div>
      </div>
    </section>

    <!-- Reviews + form. On mobile the form comes first (reviews drop to the
         bottom); on desktop reviews stay above the form (per doc 6.4). -->
    <div class="flex flex-col">
    <!-- Google Reviews Carousel -->
    <section class="py-20 bg-brand-light order-2 lg:order-1">
      <div class="max-w-7xl mx-auto px-6">
        <div class="text-center mb-10 reveal">
          <div class="flex items-center justify-center gap-2 mb-3">
            <i v-for="n in 5" :key="n" class="fa-solid fa-star text-yellow-400 text-xl"></i>
          </div>
          <h2 class="font-heading text-4xl md:text-5xl text-brand-navy inline-flex items-center justify-center gap-4">
            <svg class="w-9 h-9 md:w-11 md:h-11 flex-shrink-0" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/>
              <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"/>
              <path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"/>
              <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"/>
            </svg>
            {{ $t('home.reviewsTitle') }}
          </h2>
        </div>
        <div class="reveal elfsight-reviews-wrapper rounded-2xl overflow-hidden">
          <div class="elfsight-app-02c0cb8e-d132-4834-ae18-93002f5a819a" data-elfsight-app-lazy></div>
        </div>
      </div>
    </section>

    <!-- Form + Info split layout -->
    <section class="py-20 bg-white order-1 lg:order-2">
      <div class="max-w-7xl mx-auto px-6">
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-16">
          <!-- Form - takes 7 cols -->
          <div class="lg:col-span-7 reveal-left">
            <form @submit.prevent="submitForm" class="space-y-6">
              <!-- Left empty by people (they never see it); bots that fill every field
                   are answered as if sent and nothing is stored (server/routes/submissions.js).
                   Its name and label mean nothing to autofill or password managers, which
                   would otherwise fill it in for a real client and lose their message. -->
              <div aria-hidden="true" style="position: absolute; left: -10000px; top: auto; width: 1px; height: 1px; overflow: hidden;">
                <label for="contact-cm-hp">Leave this field empty</label>
                <input id="contact-cm-hp" v-model="form.website" type="text" name="cm_hp" tabindex="-1" autocomplete="off" data-1p-ignore data-lpignore="true" data-form-type="other" />
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-6">
                <div class="form-group">
                  <label for="contact-firstName" class="form-label">{{ $t('contact.firstName') }} <span class="text-brand-red">*</span></label>
                  <input id="contact-firstName" v-model="form.firstName" type="text" required maxlength="255" class="form-input" />
                </div>
                <div class="form-group">
                  <label for="contact-lastName" class="form-label">{{ $t('contact.lastName') }} <span class="text-brand-red">*</span></label>
                  <input id="contact-lastName" v-model="form.lastName" type="text" required maxlength="255" class="form-input" />
                </div>
              </div>

              <div class="form-group">
                <label for="contact-email" class="form-label">{{ $t('contact.email') }} <span class="text-brand-red">*</span></label>
                <input id="contact-email" v-model="form.email" type="email" required maxlength="255" class="form-input" />
              </div>

              <div class="form-group">
                <label for="contact-phone" class="form-label">{{ $t('contact.phone') }} <span class="text-brand-red">*</span></label>
                <input id="contact-phone" :value="form.phone" @input="onPhoneInput" type="tel" inputmode="tel" required maxlength="20" class="form-input" />
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-6">
                <div class="form-group">
                  <label for="contact-consultationType" class="form-label">{{ $t('consultationForm.consultationType') }}</label>
                  <select id="contact-consultationType" v-model="form.consultationType" class="form-input">
                    <option value="">{{ $t('consultationForm.selectConsultation') }}</option>
                    <option v-for="key in CONSULTATION_KEYS" :key="key" :value="key">
                      {{ consultationLabel(key, t, te) }}
                    </option>
                  </select>
                </div>
                <div class="form-group">
                  <label for="contact-location" class="form-label">{{ $t('consultationForm.country') }}</label>
                  <select id="contact-location" v-model="form.location" class="form-input">
                    <option value="">{{ $t('consultationForm.selectCountry') }}</option>
                    <option v-for="c in COUNTRIES" :key="c.code" :value="c.code">
                      {{ locale === 'en' ? c.nameEn : c.nameEs }}
                    </option>
                  </select>
                </div>
              </div>

              <div class="form-group">
                <label for="contact-message" class="form-label">{{ $t('contact.message') }}</label>
                <textarea id="contact-message" v-model="form.message" rows="4" maxlength="5000" class="form-input resize-none"></textarea>
              </div>

              <!-- Optional, never ticked for them: only a person's own tick
                   counts as agreeing to text messages. -->
              <label for="contact-sms-consent" class="flex items-start gap-3 cursor-pointer py-1">
                <input id="contact-sms-consent" v-model="form.smsConsent" type="checkbox" name="sms_consent"
                  class="mt-1 h-5 w-5 shrink-0 rounded border-gray-300 text-brand-navy focus:ring-2 focus:ring-brand-navy/40" />
                <span class="text-gray-600 text-sm font-ui leading-relaxed">
                  {{ $t('contact.smsConsent') }}
                  <span class="block text-gray-500 text-xs mt-1">{{ $t('contact.smsConsentNote') }}</span>
                </span>
              </label>

              <button type="submit" :disabled="loading"
                class="w-full bg-brand-navy text-white font-ui font-bold tracking-wider text-base py-5 rounded-xl btn-magnetic disabled:opacity-50 disabled:cursor-not-allowed">
                <span v-if="loading">
                  <i class="fa-solid fa-spinner fa-spin mr-2 text-sm"></i>{{ $t('contact.sending') }}
                </span>
                <span v-else>
                  {{ $t('contact.submit') }}
                  <i class="fa-solid fa-paper-plane ml-2 text-sm"></i>
                </span>
              </button>

              <transition name="fade">
                <div v-if="submitted" role="status" aria-live="polite" class="p-4 rounded-xl bg-green-50 border border-green-200 text-center">
                  <p class="text-green-600 text-base font-ui">
                    <i class="fa-solid fa-check-circle mr-2" aria-hidden="true"></i>{{ $t('contact.successMessage') }}
                  </p>
                </div>
              </transition>

              <transition name="fade">
                <div v-if="error" role="alert" aria-live="assertive" class="p-4 rounded-xl bg-red-50 border border-red-200 text-center">
                  <p class="text-red-600 text-base font-ui">
                    <i class="fa-solid fa-exclamation-circle mr-2" aria-hidden="true"></i>{{ errorText }}
                  </p>
                </div>
              </transition>
            </form>

            <div class="mt-8">
              <router-link to="/pago"
                class="inline-flex items-center gap-2 text-gray-500 hover:text-brand-navy text-base font-ui transition-colors">
                <i class="fa-solid fa-credit-card text-sm"></i>
                {{ $t('contact.paymentBtn') }}
              </router-link>
            </div>
          </div>

          <!-- Info sidebar - takes 5 cols -->
          <div class="lg:col-span-5 reveal-right">
            <div class="sticky top-32 space-y-8">
              <!-- Contact cards -->
              <div v-for="item in contactCards" :key="item.titleKey"
                class="group p-6 rounded-2xl bg-brand-light border border-gray-200 hover:border-brand-navy/20 transition-all duration-300">
                <div class="flex items-start gap-4">
                  <div class="w-14 h-14 rounded-xl bg-brand-navy/10 flex items-center justify-center flex-shrink-0 group-hover:bg-brand-navy/20 transition-colors">
                    <i :class="item.icon" class="text-brand-navy text-lg"></i>
                  </div>
                  <div>
                    <h3 class="font-heading text-xl text-gray-900 mb-1">{{ $t(`contact.${item.titleKey}`) }}</h3>
                    <div v-if="item.phone" class="text-gray-500 text-lg space-y-0.5">
                      <a :href="phoneHref" class="hover:text-[var(--color-brand-navy)] transition-colors">{{ intlPhone }}</a>
                    </div>
                    <div v-else class="text-gray-500 text-lg space-y-0.5" v-html="item.content"></div>
                  </div>
                </div>
              </div>

              <!-- Social strip -->
              <div class="p-6 rounded-2xl bg-brand-light border border-gray-200">
                <h3 class="font-heading text-xl text-gray-900 mb-4">{{ $t('contact.conectese') }}</h3>
                <div class="flex gap-3">
                  <a v-for="social in socials" :key="social.label" :href="social.href" target="_blank" rel="noopener"
                    :aria-label="social.label"
                    class="w-12 h-12 rounded-xl bg-white border border-gray-200 flex items-center justify-center hover:scale-110 hover:border-gray-300 transition-all text-lg"
                    :style="{ color: social.color }">
                    <i :class="social.icon"></i>
                  </a>
                </div>
              </div>

              <!-- Hours -->
              <div class="p-6 rounded-2xl bg-brand-light border border-gray-200">
                <div class="flex items-start gap-4">
                  <div class="w-14 h-14 rounded-xl bg-brand-navy/10 flex items-center justify-center flex-shrink-0">
                    <i class="fa-solid fa-clock text-brand-navy text-lg"></i>
                  </div>
                  <div>
                    <h3 class="font-heading text-xl text-gray-900 mb-2">{{ $t('contact.horario') }}</h3>
                    <div class="text-gray-500 text-lg space-y-1">
                      <div class="flex justify-between gap-6">
                        <span>{{ $t('contact.lunesViernes') }}</span>
                        <span class="text-gray-700">{{ $t('contact.horarioSemana') }}</span>
                      </div>
                      <div class="flex justify-between gap-6">
                        <span>{{ $t('contact.sabadoDomingo') }}</span>
                        <span class="text-gray-700">{{ $t('contact.conCita') }}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
    </div>

    <!-- Map - edge to edge -->
    <section class="h-[450px] relative">
      <div class="absolute top-0 left-0 right-0 h-8 bg-gradient-to-b from-white to-transparent z-10 pointer-events-none"></div>
      <iframe
        src="https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3457.0!2d-90.0716173!3d29.952047!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x8620b1f6f0a175e5%3A0x64631669ef4c8a8a!2sCampos%20Mu%C3%B1os%20Law%20LLC!5e0!3m2!1ses!2sus!4v1700000000000"
        class="w-full h-full border-0" allowfullscreen loading="lazy"
        referrerpolicy="no-referrer-when-downgrade" title="Campos Muños Law Office Location">
      </iframe>
    </section>
  </div>
</template>

<script setup>
import { ref, computed, onUnmounted, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { useScrollReveal } from '../composables/useScrollReveal.js'
import { rawFetch } from '../utils/publicApi.js'
import { currentTestToken, endTestMode, isTestLinkRefusal } from '../utils/testMode.js'
import { currentCampaign } from '../utils/attribution.js'
import { CONSULTATION_KEYS, consultationLabel } from '../data/consultationTypes.js'
import { MAPS_PROFILE_URL } from '../data/contact.js'
import { COUNTRIES } from '../data/countries.js'
import { maskPhoneWithCaret } from '../utils/phone.js'
import { trackLead } from '../utils/analytics.js'
import { phoneText, phoneHref } from '../composables/usePhone.js'

useScrollReveal()

function onPhoneInput(e) {
  const el = e.target
  const { masked, caret } = maskPhoneWithCaret(el.value, el.selectionStart ?? el.value.length)
  form.value.phone = masked
  nextTick(() => { if (el.setSelectionRange) el.setSelectionRange(caret, caret) })
}
const { t, te, locale } = useI18n()

const form = ref({ firstName: '', lastName: '', email: '', phone: '', consultationType: '', location: '', message: '', smsConsent: false, website: '' })
const submitted = ref(false)
const loading = ref(false)
const error = ref(false)
const errorText = ref('')

// Auto-dismiss timer for the success/error banners; cleared on unmount so the
// callback can't fire on a destroyed component if the user navigates away.
let resetTimer = null
const scheduleReset = (fn) => { clearTimeout(resetTimer); resetTimer = setTimeout(fn, 5000) }
onUnmounted(() => clearTimeout(resetTimer))

const socials = [
  { icon: 'fa-brands fa-whatsapp', href: 'https://wa.me/15049106508', label: 'WhatsApp', color: '#25D366' },
  { icon: 'fa-brands fa-instagram', href: 'https://www.instagram.com/juancamposlaw/', label: 'Instagram', color: '#E4405F' },
  { icon: 'fa-brands fa-facebook-f', href: 'https://www.facebook.com/Camposmunoslaw', label: 'Facebook', color: '#1877F2' },
  { icon: 'fa-brands fa-youtube', href: 'https://www.youtube.com/@camposmunoslaw6542', label: 'YouTube', color: '#FF0000' },
  { icon: 'fa-brands fa-tiktok', href: 'https://www.tiktok.com/@elabogadohispano', label: 'TikTok', color: '#69C9D0' },
]

// The office number in international form, swapped by call tracking for
// visitors from a Google ad. A forwarding number arrives without the +1.
const intlPhone = computed(() => (phoneText.value.startsWith('+') ? phoneText.value : `+1 ${phoneText.value}`))

const contactCards = computed(() => [
  { titleKey: 'direccion', icon: 'fa-solid fa-location-dot', content: `<a href="${MAPS_PROFILE_URL}" target="_blank" rel="noopener" class="block hover:text-[var(--color-brand-navy)] transition-colors"><p>812 Gravier Street, Suite 330</p><p>New Orleans, LA 70112</p></a><p class="text-gray-500 text-sm mt-1">PO Box 6224, Metairie, LA 70009</p>` },
  // Rendered as a template link so call tracking can swap the number.
  { titleKey: 'telefono', icon: 'fa-solid fa-phone', phone: true },
  { titleKey: 'correo', icon: 'fa-solid fa-envelope', content: '<a href="mailto:office@camulaw.com" class="hover:text-[var(--color-brand-navy)] transition-colors">office@camulaw.com</a>' },
])

async function submitForm() {
  loading.value = true
  error.value = false

  // One id for both the browser pixel and the server's copy of this lead.
  const conversionEventId = crypto.randomUUID?.()

  try {
    // The administrator's test link, when this tab has one (utils/testMode.js).
    const testToken = currentTestToken()
    // The ad campaign whose link brought this visitor, if any (utils/attribution.js).
    const attribution = currentCampaign()
    const res = await rawFetch('/api/submissions', {
      method: 'POST',
      // language: the site language this was written in, so the firm's
      // automatic acknowledgment goes out in it (never guessed from a name).
      body: JSON.stringify({ ...form.value, language: locale.value === 'en' ? 'en' : 'es', conversionEventId, ...(attribution ? { attribution } : {}), ...(testToken ? { testToken } : {}) }),
    })

    if (!res.ok) {
      // Read the JSON error body so we can surface a specific message.
      const data = await res.json().catch(() => ({}))
      if (isTestLinkRefusal(res.status, data)) endTestMode()
      errorText.value = res.status === 429
        ? t('contact.rateLimitError')
        : isTestLinkRefusal(res.status, data) ? t('testMode.expired') : t('contact.errorMessage')
      throw new Error(data.error || 'Submission failed')
    }

    // Count the lead only once the server has accepted it, so failed and
    // rate-limited attempts don't inflate the number. A test is not a lead.
    if (!testToken) trackLead('form', { consultation_type: form.value.consultationType || 'other' }, { conversionEventId })

    submitted.value = true
    form.value = { firstName: '', lastName: '', email: '', phone: '', consultationType: '', location: '', message: '', smsConsent: false, website: '' }
    scheduleReset(() => { submitted.value = false })
  } catch {
    if (!errorText.value) errorText.value = t('contact.errorMessage')
    error.value = true
    scheduleReset(() => { error.value = false; errorText.value = '' })
  } finally {
    loading.value = false
  }
}
</script>
