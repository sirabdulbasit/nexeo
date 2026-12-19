import { useState, useEffect } from 'react';
import api from '../services/api';

const BOOLEAN_KEYS = ['rag_enabled', 'pii_enabled', 'smtp_secure', 'password_require_uppercase', 'password_require_number', 'password_require_special'];
const SENSITIVE_KEYS = [
  'gemini_api_key', 'anthropic_api_key', 'openai_api_key',
  'groq_api_key', 'openrouter_api_key', 'google_client_secret',
  'smtp_pass', 'encryption_key',
];
const MASKED = '********';

export default function ConfigEditor({ sections, apiPath, clientNumber }) {
  const [configs, setConfigs] = useState([]);
  const [editValues, setEditValues] = useState({});
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');

  const queryParam = clientNumber ? `?client=${clientNumber}` : '';

  useEffect(() => { loadConfigs(); }, [clientNumber]);

  const loadConfigs = async () => {
    try {
      const res = await api.get(`${apiPath}${queryParam}`);
      setConfigs(res.data.configs || []);
      const vals = {};
      for (const c of res.data.configs || []) vals[c.key] = c.value;
      setEditValues(vals);
    } catch {
      setMsg('Failed to load configuration');
    }
  };

  const handleChange = (key, value) => {
    setEditValues(prev => ({ ...prev, [key]: value }));
  };

  const saveAll = async () => {
    setSaving(true);
    setMsg('');
    try {
      const sectionKeys = new Set(sections.flatMap(s => s.keys));
      const entries = Object.entries(editValues)
        .filter(([key]) => sectionKeys.has(key))
        .map(([key, value]) => ({ key, value, isSensitive: SENSITIVE_KEYS.includes(key) }));
      await api.put(`${apiPath}${queryParam}`, { configs: entries });
      setMsg('Configuration saved');
      loadConfigs();
    } catch (err) {
      setMsg('Failed to save: ' + (err.response?.data?.error || err.message));
    }
    setSaving(false);
  };

  const configMap = {};
  for (const c of configs) configMap[c.key] = c;

  return (
    <>
      {msg && <div className={`settings-msg ${msg.includes('Failed') ? 'error' : ''}`}>{msg}</div>}

      {sections.map(section => (
        <section className="settings-section" key={section.title}>
          <h2>{section.icon} {section.title}</h2>
          {section.keys.map(key => {
            // DEF-548: a section may carry one choice (a selector) and fields shown for one choice only.
            const choice = section.choice;
            const chosen = choice ? (editValues[choice.key] || choice.fallback) : null;
            if (section.only?.[key] && section.only[key] !== chosen) return null;
            if (choice && key === choice.key) {
              return (
                <div className="config-row" key={key}>
                  <div className="config-key"><span>{section.labels?.[key] || key}</span></div>
                  <div className="config-value">
                    {/* Two visible options, not a dropdown: the founder did not see the dropdown as a choice (19 Dec). */}
                    <div role="radiogroup" aria-label={section.labels?.[key] || key} style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                      {choice.options.map((o, n) => {
                        const on = chosen === o.value;
                        return (
                          <button type="button" role="radio" aria-checked={on} key={o.value} onClick={() => handleChange(key, o.value)}
                            style={{ flex: '1 1 240px', textAlign: 'left', padding: '12px 14px', borderRadius: 8, cursor: 'pointer', font: 'inherit', fontSize: 14,
                              color: 'var(--text)', background: on ? 'rgba(204,107,74,0.16)' : 'transparent',
                              border: on ? '2px solid #cc6b4a' : '1px solid rgba(136,136,136,0.45)' }}>
                            <span style={{ display: 'inline-block', width: 14, height: 14, borderRadius: '50%', marginRight: 10, verticalAlign: '-2px',
                              border: '2px solid ' + (on ? '#cc6b4a' : 'rgba(136,136,136,0.7)'), background: on ? '#cc6b4a' : 'transparent', boxShadow: on ? 'inset 0 0 0 2px var(--bg, #1a1b1f)' : 'none' }} />
                            <strong>Option {n + 1}:</strong> {o.label}
                          </button>
                        );
                      })}
                    </div>
                    {section.notes?.[chosen] && <div style={{ marginTop: 6, fontSize: 12, color: 'var(--text-muted)' }}>{section.notes[chosen]}</div>}
                  </div>
                </div>
              );
            }
            const val = editValues[key] ?? '';
            const isSensitive = SENSITIVE_KEYS.includes(key);
            const isBoolean = BOOLEAN_KEYS.includes(key);
            const desc = configMap[key]?.description;

            return (
              <div className="config-row" key={key}>
                <div className="config-key">
                  <span>{section.labels?.[key] || key}</span>
                  {isSensitive && <span className="config-badge sensitive">encrypted</span>}
                  {desc && <span className="config-desc">{desc}</span>}
                </div>
                <div className="config-value">
                  {isBoolean ? (
                    <div className={`config-toggle ${val === 'true' ? 'on' : ''}`} onClick={() => handleChange(key, val === 'true' ? 'false' : 'true')}>
                      <div className="config-toggle-knob" />
                      <span>{val === 'true' ? 'Enabled' : 'Disabled'}</span>
                    </div>
                  ) : (
                    <input type={isSensitive ? 'password' : 'text'} value={val} onChange={e => handleChange(key, e.target.value)} placeholder={isSensitive ? '••••••••' : `Enter ${key}`} />
                  )}
                </div>
              </div>
            );
          })}
        </section>
      ))}

      <div className="config-save-bar">
        <button className="settings-btn" onClick={saveAll} disabled={saving} style={{ width: '100%', padding: 14 }}>
          {saving ? 'Saving...' : 'Save All Changes'}
        </button>
      </div>
    </>
  );
}
