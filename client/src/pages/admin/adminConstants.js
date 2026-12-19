// Admin → Application Configuration sections.
//
// These are deliberately minimal. Many tunables that lived here over
// time have been removed because Brain self-manages those:
//   - AI & RAG Pipeline (rag_top_k, rag_min_score, etc.) — retrieval
//     re-ranker self-calibrates per (user, page) from 👍/👎 feedback.
//   - AI Context & Tokens (context_limit_*, max_output_tokens_*,
//     thinking_budget_*) — llmRouter dynamic-routes per call.
//   - Response Control (response_length, max_response_words) — moved
//     to per-user prompt overlay + per-tier response_style settings.
//   - Caching (dedup_cache_ttl_ms, weather_cache_ttl_ms) — pure infra,
//     never tenant-tunable.
//
// What stays here is the irreducibly platform / SA-level config that
// Brain CAN'T figure out on its own: API keys, GCP project, password
// policy, app name. Per-tenant config (SMTP, FACL folder) is in
// CLIENT_SECTIONS below.

export const SYSTEM_SECTIONS = [
  { title: 'Application', icon: '⚙️', keys: ['app_name', 'session_hours'] },
  { title: 'Password & Security', icon: '🔐', keys: ['password_min_length', 'password_require_uppercase', 'password_require_number', 'password_require_special', 'max_login_attempts', 'lockout_minutes'] },
  // `ai_provider` deliberately removed 2026-08-10: the AI Provider panel above
  // owns it now, alongside the model, region and service account it needs to
  // make sense. Leaving a raw text box here would give one key two editors —
  // and a free-text "vertex" with no region or credential is a broken config
  // that looks saved.
  { title: 'Google Cloud Platform', icon: '☁️', keys: ['data_source', 'gcp_project_id', 'gcp_location', 'bq_dataset'] },
  { title: 'AI API Keys', icon: '🔑', keys: ['gemini_api_key', 'anthropic_api_key', 'openai_api_key', 'groq_api_key', 'openrouter_api_key'] },
];

// Per-tenant Client Config. Google Drive OAuth keys (client_id, secret,
// redirect_uri) used to live here but the platform now runs a single
// OAuth client across all tenants — those keys are env-vars, not
// tenant settings. The client's Drive knowledge folder ("Foundation Drive", "Client Connectors") was removed
// 28 Nov 2026 (founder: it becomes an integration); only SMTP remains here.
export const CLIENT_SECTIONS = [
  // DEF-548 (19 Dec 2026, founder): the client chooses ONE way to send email. `choice` draws a selector for that key;
  // `only` shows a field for one choice only. Both sets of values stay saved, so switching loses nothing.
  {
    title: 'Email', icon: '✉️',
    keys: ['smtp_mode', 'smtp_relay_host', 'smtp_relay_port', 'smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'smtp_secure', 'smtp_from'],
    choice: {
      key: 'smtp_mode', fallback: 'smtp',
      options: [
        { value: 'relay', label: 'IP Relay (address and port, no password)' },
        { value: 'smtp', label: 'SMTP (host, user and password)' },
      ],
    },
    only: { smtp_relay_host: 'relay', smtp_relay_port: 'relay', smtp_host: 'smtp', smtp_port: 'smtp', smtp_user: 'smtp', smtp_pass: 'smtp', smtp_secure: 'smtp' },
    labels: {
      smtp_mode: 'How Nexeo sends email (choose one)',
      smtp_relay_host: 'Relay address (IP or host name)',
      smtp_relay_port: 'Relay port (25 if left empty)',
      smtp_from: 'From address',
    },
    notes: {
      smtp: 'Nexeo signs in to a mailbox with its user name and password.',
      relay: 'No sign-in is used. The relay accepts the email because it trusts the address of the Nexeo server, so your mail administrator has to allow that address on the relay first.',
    },
  },
];
