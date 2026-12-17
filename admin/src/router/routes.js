// Route table for the staff portal, grouped by module.
//
// Each module owns a path prefix and a lazy chunk (meta.module names it), so a
// new section — the billing importer and WhatsApp reminder queue in docs/billing-automation-plan.md — is a block of routes under its own
// prefix (e.g. /billing/*) plus a folder under src/modules/, without touching
// the inbox. See docs/architecture-split.md, "Adding a portal module".
//
// Paths are relative to the router base: '/' here is admin.camulaw.com/ in the
// standalone deployment and camulaw.com/admin/ in the transitional one, which
// keeps every URL staff have bookmarked (/admin, /admin/login,
// /admin/demo/operations) working through the cutover.
export const routes = [
  { path: '/login', name: 'Login', component: () => import('../views/LoginView.vue'),
    meta: { title: 'Sign in' } },

  // Home: the greeting and one big card per section the account may open.
  { path: '/', name: 'Home', component: () => import('../views/DashboardView.vue'),
    meta: { requiresAuth: true, module: 'home', title: 'Home' } },

  // The one inbox: website messages, WhatsApp chats and texts in one list,
  // plus the contacts pipeline for website leads. Open to an account that
  // may read any of the three. ?lead=<id>, ?wa=<id> and ?sms=<id> open one
  // conversation.
  { path: '/inbox', name: 'Inbox', component: () => import('../views/InboxView.vue'),
    meta: { requiresAuth: true, module: 'messages', capability: ['crm.view', 'whatsapp.view', 'sms.view'] } },

  // Updates: what changed in the portal, for the parts each account can open.
  { path: '/updates', name: 'Updates', component: () => import('../views/UpdatesView.vue'),
    meta: { requiresAuth: true, module: 'updates', title: 'Updates' } },

  // Calls module: the RingCentral call log (read-only).
  { path: '/calls', name: 'Calls', component: () => import('../modules/calls/CallsView.vue'),
    meta: { requiresAuth: true, module: 'calls', capability: 'calls.view', title: 'Calls' } },

  // WhatsApp used to be its own section. Its address still works (old
  // links, bookmarks, the activity log) and opens the chat in the inbox.
  { path: '/whatsapp/:id(\\d+)?', name: 'WhatsApp',
    redirect: (to) => ({ name: 'Inbox', query: to.params.id ? { wa: String(to.params.id) } : {} }) },

  // Billing module: eImmigration imports, invoices, reminders.
  { path: '/billing', component: () => import('../modules/billing/BillingLayout.vue'),
    meta: { requiresAuth: true, module: 'billing' },
    // Each tab names the capability it needs (server/auth/capabilities.js).
    children: [
      { path: '', name: 'BillingOverview', meta: { capability: 'billing.view' }, component: () => import('../modules/billing/views/OverviewView.vue') },
      { path: 'invoices', name: 'BillingInvoices', meta: { capability: 'billing.status' }, component: () => import('../modules/billing/views/InvoicesView.vue') },
      { path: 'imports', name: 'BillingImports', meta: { capability: 'billing.view' }, component: () => import('../modules/billing/views/ImportsView.vue') },
      { path: 'imports/:id(\\d+)', name: 'BillingImportDetail', meta: { capability: 'billing.view' }, component: () => import('../modules/billing/views/ImportDetailView.vue') },
      { path: 'reminders', name: 'BillingReminders', meta: { capability: 'billing.view' }, component: () => import('../modules/billing/views/RemindersView.vue') },
      { path: 'contacts', name: 'BillingContacts', meta: { capability: 'whatsapp.contacts' }, component: () => import('../modules/billing/views/ContactsView.vue') },
      // monday.com was removed (the eImmigration report is the only source):
      // old bookmarks to its pages land on the overview.
      { path: 'matching', redirect: { name: 'BillingOverview' } },
      { path: 'monday', redirect: { name: 'BillingOverview' } },
      { path: 'integrations', name: 'BillingSettings', meta: { capability: 'integrations.view' }, component: () => import('../modules/billing/views/IntegrationStatusView.vue') },
    ] },

  // Integrations: third-party accounts the administrator connects (RingCentral).
  { path: '/integrations', name: 'Integrations', component: () => import('../modules/integrations/IntegrationsView.vue'),
    meta: { requiresAuth: true, module: 'integrations', capability: 'integrations.manage', title: 'Integrations' } },

  // Automation: what the portal does on its own (switches, health, failed
  // steps, settings). Administrators only; reached from Integrations.
  { path: '/automation', name: 'Automation', component: () => import('../modules/automation/AutomationView.vue'),
    meta: { requiresAuth: true, module: 'automation', capability: 'integrations.manage', title: 'Automation' } },

  // Team: staff accounts, roles and access. Administrators only.
  { path: '/team', name: 'Team', component: () => import('../modules/team/TeamView.vue'),
    meta: { requiresAuth: true, module: 'team', capability: 'team.manage', title: 'Team' } },

  // Results: what the portal did on its own and the staff time it saved. Administrators only.
  { path: '/results', name: 'Results', component: () => import('../modules/results/ResultsView.vue'),
    meta: { requiresAuth: true, module: 'results', capability: 'results.view', title: 'Results' } },
  // Activity log: who changed what, and when. Administrators only.
  { path: '/activity', name: 'Activity', component: () => import('../modules/activity/ActivityView.vue'),
    meta: { requiresAuth: true, module: 'activity', capability: 'activity.view', title: 'Activity' } },

  // Test channel: the administrator's test forms from the website, kept out
  // of the inbox. ?test=<id> opens one.
  { path: '/test-channel', name: 'TestChannel', component: () => import('../modules/testChannel/TestChannelView.vue'),
    meta: { requiresAuth: true, module: 'test-channel', capability: 'forms.test', title: 'Test channel' } },

  // Sales demo of the operations layer. Fabricated data only, no API calls.
  // Deliberately public within the portal (as it was under /admin) and not
  // linked from anywhere.
  { path: '/demo/operations', name: 'OperationsDemo', component: () => import('../views/OperationsDemo.vue'),
    meta: { title: 'Operations Demo' } },

  // Old in-app links pointed at /admin/login; inside the standalone portal the
  // same intent is /login.
  { path: '/admin', redirect: '/' },
  { path: '/admin/:rest(.*)', redirect: (to) => `/${to.params.rest}` },

  // Signed in, but the account has no section it may open.
  { path: '/no-access', name: 'NoAccess', component: () => import('../views/NoAccessView.vue'),
    meta: { requiresAuth: true, title: 'No access' } },

  { path: '/:pathMatch(.*)*', name: 'NotFound', component: () => import('../views/NotFoundView.vue'),
    meta: { title: 'Not found' } },
]
