// Suzi desktop (DEF-370) — give the Suzi desktop app the server URL + YOUR OWN API key (each Nexeo
// user gets a different key), valid for the period chosen here, and see / disconnect the
// computers using your keys. Lives in Settings → Suzi Apps (renamed from "Suzi desktop", founder 27 Nov, T54).
import { useEffect, useState } from 'react';
import { InlineConfirm, formatPkt } from '../pages/admin/integrations/integrationUi';
import { createApiKey, createStartKey, disconnectDevice, errorText, getSpeechKeys, installerLink, listDevices, listInstallers, saveSpeechKeys } from '../services/suziApi';
import { useAuth } from '../context/AuthContext';

// Link T30: which installer fits this visitor's computer; both are always shown.
// Founder 27 Nov: "Suzi Apps should show mac/windows/android/apple based on OS automatically". Phones are told apart
// first: an Android browser says "Linux", and an iPad can say "Mac" (it has a touch screen, a Mac has none).
const UA = navigator.userAgent || '';
const PLAT = navigator.platform || '';
const THIS_OS = /Android/i.test(UA) ? 'android'
  : /iPhone|iPad|iPod/i.test(UA) || (/Mac/i.test(PLAT) && navigator.maxTouchPoints > 1) ? 'ios'
  : /Mac/i.test(PLAT || UA) ? 'macos'
  : /Win/i.test(PLAT || UA) ? 'windows' : null;
const OS_NAME = { macos: 'Mac (.dmg)', windows: 'Windows (.exe)', android: 'Android (.apk)' };
// T54 (founder 27 Nov): Settings → Suzi Apps, with Laptop (Mac or Windows) and Mobile (Android or Apple) downloads.

const VALIDITY = [7, 30, 90, 'never'];

export default function SuziDesktopSection() {
  const [validity, setValidity] = useState(30);
  // Round 6: a super admin may make the LEAD key (that computer gets new builds first). Opt-in, never by default.
  const { user } = useAuth();
  const isSA = user?.userType === 'SA';
  const [lead, setLead] = useState(false);
  const [issued, setIssued] = useState(null); // { apiKey, keyPrefix, expiresAt, validityDays, serverUrl, connectLink }
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(null); // 'url' | 'key' | 'both'
  const [msg, setMsg] = useState(null); // { ok, text }
  const [devices, setDevices] = useState(null);

  const load = () =>
    listDevices()
      .then(setDevices)
      .catch((e) => {
        setDevices([]);
        setMsg({ ok: false, text: errorText(e) });
      });

  useEffect(() => {
    load();
  }, []);

  const generate = async () => {
    setBusy(true);
    setMsg(null);
    setCopied(null);
    try {
      setIssued(await createApiKey(validity, isSA && lead));
      setLead(false);
      await load();
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const copy = async (what, value) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(what);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setMsg({ ok: false, text: 'Clipboard blocked — select the text and copy it manually.' });
    }
  };

  const disconnect = async (d) => {
    setMsg(null);
    try {
      await disconnectDevice(d.id);
      if (issued && d.keyPrefix === issued.keyPrefix) setIssued(null);
      setMsg({ ok: true, text: `${label(d)} is disconnected — its key no longer works.` });
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
    }
    await load();
  };

  return (
    <>
      <DownloadSuzi />
      <section className="settings-section">
        <h2>Connect Suzi desktop</h2>
        <p style={{ fontSize: 12, color: 'var(--n-666666)', marginTop: -4, marginBottom: 10 }}>
          Suzi is your voice assistant on your own Mac or Windows computer. Generate your API key here and enter it in the
          Suzi desktop app together with the server URL. The key is yours alone and works until it expires or you disconnect it.
        </p>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
          <span style={{ fontSize: 13 }}>Valid for</span>
          {VALIDITY.map((d) => (
            <label key={d} style={{ display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 13, cursor: 'pointer' }}>
              <input type="radio" name="suzi-validity" checked={validity === d} onChange={() => setValidity(d)} />
              {d === 'never' ? 'Never expires' : `${d} days`}
            </label>
          ))}
        </div>
        {isSA && (
          <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 13, marginBottom: 10, cursor: 'pointer', maxWidth: 560 }}>
            <input type="checkbox" checked={lead} onChange={(e) => setLead(e.target.checked)} style={{ marginTop: 2 }} />
            <span>
              <strong>This computer is the lead.</strong> It gets every new Suzi build first, to try before it goes to everyone.
              Only tick this for the one computer that should be the lead: using this key moves the lead to it.
            </span>
          </label>
        )}
        <button className="settings-btn" onClick={generate} disabled={busy}>
          {busy ? <><span className="btn-spinner" /> Generating…</> : issued ? 'Generate another key' : 'Generate API key'}
        </button>

        {issued && (
          <div style={{ marginTop: 14 }}>
            <div style={{ fontSize: 12, color: 'var(--s-f59e0b)', marginBottom: 8 }}>
              Copy the key now — for your security it is shown only this once.
            </div>
            <CopyRow label="Server URL" value={issued.serverUrl} copied={copied === 'url'} onCopy={() => copy('url', issued.serverUrl)} />
            <CopyRow label="API key" value={issued.apiKey} mono copied={copied === 'key'} onCopy={() => copy('key', issued.apiKey)} />
            <div style={{ fontSize: 12, color: 'var(--n-999999)', marginBottom: 8 }}>
              {issued.expiresAt
                ? `Valid for ${issued.validityDays} days — until ${formatPkt(issued.expiresAt)}.`
                : 'Never expires — works until you disconnect it below.'}
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <button className="settings-btn" onClick={() => copy('both', issued.connectLink)}>
                {copied === 'both' ? 'Copied' : 'Copy both (one line)'}
              </button>
              <span style={{ fontSize: 12, color: 'var(--n-999999)' }}>Paste it into the Suzi app's Connect field.</span>
            </div>
          </div>
        )}
        {msg && <div style={{ fontSize: 12, color: msg.ok ? 'var(--s-4ade80)' : 'var(--s-fca5a5)', marginTop: 8 }}>{msg.text}</div>}
      </section>

      <AddPhone onAdded={load} />
      <SpeechKeys />

      <section className="settings-section">
        <h2>Your keys and computers</h2>
        {devices === null && <div style={{ fontSize: 12, color: 'var(--n-999999)' }}>Loading…</div>}
        {devices && devices.length === 0 && <div style={{ fontSize: 12, color: 'var(--n-999999)' }}>No active keys yet.</div>}
        {devices && devices.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {devices.map((d) => (
              <div key={d.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ fontWeight: 600 }}>
                    {label(d)}{' '}
                    <span style={{ fontSize: 11, color: d.online ? 'var(--s-4ade80)' : 'var(--n-999999)', fontWeight: 400 }}>
                      {d.online ? '● connected now' : '○ not connected'}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--n-999999)' }}>
                    device number <span style={{ fontFamily: 'monospace' }}>{d.id}</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--n-999999)' }}>
                    created {formatPkt(d.connectedAt)}
                    {d.expiresAt ? ` · expires ${formatPkt(d.expiresAt)}` : d.keyPrefix ? ' · never expires' : ''}
                    {d.lastSeenAt ? ` · last used ${formatPkt(d.lastSeenAt)}` : ' · not used yet'}
                  </div>
                </div>
                <InlineConfirm
                  label="Disconnect"
                  confirmLabel="Disconnect"
                  kind="danger"
                  consequence="This key stops working at once; Suzi on that computer needs a new key."
                  onConfirm={() => disconnect(d)}
                />
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  );
}

// Link T71 (founder 3 Dec: "NMC should be plug n play with using key generated from Nexeo"). One start key: one use,
// 10 minutes. The phone scans the code or takes the text, then only asks for face and voice.
function AddPhone({ onAdded }) {
  const [key, setKey] = useState(null); // { startKey, expiresAt, serverUrl, startLink, qr }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [copied, setCopied] = useState(false);
  const make = async () => {
    setBusy(true); setErr(null); setCopied(false);
    try { setKey(await createStartKey()); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(key.startKey); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setErr('Clipboard blocked. Select the key and copy it by hand.'); }
  };
  return (
    <section className="settings-section">
      <h2>Add a phone</h2>
      <p style={{ fontSize: 12, color: 'var(--n-666666)', marginTop: -4, marginBottom: 10 }}>
        Make a start key, then scan the code with Nexeo-Mobile or type the key into it. The phone sets itself up and only asks
        for your face and voice. The key works once and for 10 minutes.
      </p>
      <button className="settings-btn" onClick={make} disabled={busy}>
        {busy ? <><span className="btn-spinner" /> Making…</> : key ? 'Make another start key' : 'Make a start key'}
      </button>
      {key && (
        <div style={{ marginTop: 14, display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          {key.qr && <img src={key.qr} alt="Start key code to scan" width={180} height={180} style={{ background: '#fff', padding: 6, borderRadius: 6 }} />}
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, color: 'var(--s-f59e0b)', marginBottom: 8 }}>Shown only this once. Valid until {formatPkt(key.expiresAt)}.</div>
            <div style={{ fontFamily: 'monospace', fontSize: 18, letterSpacing: 1, marginBottom: 8, wordBreak: 'break-all' }}>{key.startKey}</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <button className="settings-btn" onClick={copy}>{copied ? 'Copied' : 'Copy key'}</button>
              <button className="settings-btn" onClick={onAdded}>I have used it: refresh the list</button>
            </div>
          </div>
        </div>
      )}
      {err && <div style={{ fontSize: 12, color: 'var(--s-fca5a5)', marginTop: 8 }}>{err}</div>}
    </section>
  );
}

// T71 (founder 3 Dec): Speech-to-Text, Text-to-Speech and Chirp keys are held on the apps, which talk to Google
// directly. Here an admin sees what is set and can give the client its own keys. A key is never shown again.
const SPEECH = [['stt', 'Speech-to-Text'], ['tts', 'Text-to-Speech'], ['chirp', 'Chirp']];
function SpeechKeys() {
  const [st, setSt] = useState(null); // { keys, canEdit }
  const [form, setForm] = useState({ stt: '', tts: '', chirp: '', hear: '', hearModel: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  useEffect(() => { getSpeechKeys().then(setSt).catch((e) => setMsg({ ok: false, text: errorText(e) })); }, []);
  const save = async (body, done) => {
    setBusy(true); setMsg(null);
    try { setSt(await saveSpeechKeys(body)); setForm({ stt: '', tts: '', chirp: '', hear: '', hearModel: '' }); setMsg({ ok: true, text: done }); }
    catch (e) { setMsg({ ok: false, text: errorText(e) }); } finally { setBusy(false); }
  };
  if (!st) return msg ? <section className="settings-section"><h2>Speech keys</h2><div style={{ fontSize: 12, color: 'var(--s-fca5a5)' }}>{msg.text}</div></section> : null;
  const typed = Object.fromEntries(Object.entries(form).filter(([, v]) => v.trim()));
  return (
    <section className="settings-section">
      <h2>Speech keys</h2>
      <p style={{ fontSize: 12, color: 'var(--n-666666)', marginTop: -4, marginBottom: 10 }}>
        The laptop and phone apps use these keys to reach Google directly. No speech passes through Nexeo.
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {SPEECH.map(([k, name]) => {
          const s = st.keys?.[k] ?? {};
          return (
            <div key={k} style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ width: 120, flex: '0 0 120px', fontSize: 13 }}>{name}</span>
              <span style={{ fontSize: 12, color: s.set ? 'var(--s-4ade80)' : 'var(--s-f59e0b)', width: 300, flex: '0 0 300px' }}>
                {!s.set ? '○ not set'
                  : s.source === 'stt' ? `● uses the Speech-to-Text key (ends ${s.ends})`
                  : `● set (${s.source === 'client' ? "this company's own" : "the app's"}, ends ${s.ends})`}
              </span>
              {st.canEdit && (
                <input type="password" autoComplete="off" placeholder={k === 'chirp' ? 'Only if Chirp needs a key of its own' : 'Paste a new key'} value={form[k]}
                  onChange={(e) => setForm({ ...form, [k]: e.target.value })} style={{ flex: '1 1 220px', minWidth: 0 }} />
              )}
            </div>
          );
        })}
        {/* Founder 8 Dec 2026: the phone hears with Gemini directly, as the laptop does. A Gemini key of its own:
            the Speech-to-Text key is refused by Gemini. Without it the phone stays on Speech-to-Text. */}
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ width: 120, flex: '0 0 120px', fontSize: 13 }}>Hearing (Gemini)</span>
          <span style={{ fontSize: 12, color: st.hear?.set ? 'var(--s-4ade80)' : 'var(--s-f59e0b)', width: 300, flex: '0 0 300px' }}>
            {st.hear?.set ? `● set (ends ${st.hear.ends}), model ${st.hear.model}` : '○ not set: the phone hears with Speech-to-Text'}
          </span>
          {st.canEdit && (
            <>
              <input type="password" autoComplete="off" placeholder="Paste a Gemini API key" value={form.hear}
                onChange={(e) => setForm({ ...form, hear: e.target.value })} style={{ flex: '1 1 220px', minWidth: 0 }} />
              <input type="text" autoComplete="off" placeholder={`Model (now ${st.hear?.model ?? 'gemini-2.5-flash'})`} value={form.hearModel}
                onChange={(e) => setForm({ ...form, hearModel: e.target.value })} style={{ flex: '0 1 200px', minWidth: 0 }} />
            </>
          )}
        </div>
      </div>
      {st.canEdit && (
        <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
          <button className="settings-btn" disabled={busy || !Object.keys(typed).length} onClick={() => save(typed, 'Saved. The apps pick it up the next time they read their keys.')}>Save keys</button>
          <button className="settings-btn" disabled={busy} onClick={() => save({ copyFromApp: true }, "The app's keys are now this company's own.")}>Copy the app's keys to this company</button>
        </div>
      )}
      {msg && <div style={{ fontSize: 12, color: msg.ok ? 'var(--s-4ade80)' : 'var(--s-fca5a5)', marginTop: 8 }}>{msg.text}</div>}
    </section>
  );
}

// Link T30: the latest installer from Suzi Master, for this computer's system only. Nothing is stored at Nexeo; the
// download link lasts 10 minutes.
function DownloadSuzi() {
  const [inst, setInst] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(null);
  useEffect(() => {
    listInstallers().then(setInst).catch((e) => { setInst({}); setErr(errorText(e)); });
  }, []);
  const download = async (os) => {
    setBusy(os);
    setErr(null);
    try {
      const { url } = await installerLink(os);
      window.location.href = url;
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  // Only the download for the system this page is opened on. All four when the system is not recognised (Linux), so
  // nobody is left without a choice.
  const show = THIS_OS ? [THIS_OS] : ['macos', 'windows', 'android', 'ios'];
  const row = (os) => {
    const i = inst[os] ?? { available: false };
    return (
      <div key={os} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontWeight: 600 }}>{OS_NAME[os]}</div>
          <div style={{ fontSize: 12, color: 'var(--n-999999)' }}>
            {i.available
              ? <>version {i.version}{i.size ? ` · ${Math.round(i.size / 1048576)} MB` : ''} · sha256 <span style={{ fontFamily: 'monospace' }}>{String(i.sha256).slice(0, 16)}…</span></>
              : i.error ? i.error : 'Not available yet'}
          </div>
        </div>
        <button className="settings-btn" disabled={!i.available || busy === os} onClick={() => download(os)}>
          {busy === os ? <><span className="btn-spinner" /> Preparing…</> : 'Download'}
        </button>
      </div>
    );
  };
  return (
    <section className="settings-section">
      <h2>Downloads</h2>
      <p style={{ fontSize: 12, color: 'var(--n-666666)', marginTop: -4, marginBottom: 10 }}>
        Suzi for this device. This is always the latest version: to upgrade, download it again and install it over the
        one you have.
      </p>
      {inst === null && <div style={{ fontSize: 12, color: 'var(--n-999999)' }}>Loading…</div>}
      {inst && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {show.map((os) => (os === 'ios' ? (
            <div key="ios" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div>
                <div style={{ fontWeight: 600 }}>Apple (iPhone)</div>
                <div style={{ fontSize: 12, color: 'var(--n-999999)' }}>Coming later</div>
              </div>
              <button className="settings-btn" disabled>Download</button>
            </div>
          ) : row(os)))}
        </div>
      )}
      {err && <div style={{ fontSize: 12, color: 'var(--s-fca5a5)', marginTop: 8 }}>{err}</div>}
    </section>
  );
}

function label(d) {
  return d.keyPrefix ? `Key ${d.keyPrefix}…` : d.name;
}

function CopyRow({ label: text, value, mono = false, copied, onCopy }) {
  return (
    <div style={{ marginBottom: 8 }}>
      <div style={{ fontSize: 12, color: 'var(--n-999999)', marginBottom: 4 }}>{text}</div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <input
          readOnly
          value={value}
          aria-label={text}
          onClick={(e) => e.target.select()}
          style={{
            fontFamily: mono ? 'monospace' : 'inherit', fontSize: mono ? 13 : 14, padding: '8px 10px', minWidth: 320, flex: '1 1 320px',
            // Same as .settings-field inputs; without this the browser's read-only look made the value unreadable.
            background: 'var(--bg-input)', color: 'var(--text-primary)', WebkitTextFillColor: 'var(--text-primary)',
            border: '1px solid var(--border-input)', borderRadius: 'var(--radius-sm)', opacity: 1,
          }}
        />
        <button className="settings-btn" onClick={onCopy}>{copied ? 'Copied' : 'Copy'}</button>
      </div>
    </div>
  );
}
