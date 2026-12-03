import { useRef, useState } from 'react'
import { shrinkIdPhoto, dataUrlBytes, formatBytes } from '../lib/idPhoto'

// One side (front or back) of the Aadhaar card. On a phone the picker offers the camera or the
// gallery. The photo is shrunk here to at most 1 MB before anything is sent.
export default function IdPhotoPicker({ label, value, onChange, disabled = false, testId }) {
  const inputRef = useRef(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const pick = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = '' // picking the same file again must still fire onChange
    if (!file) return
    setBusy(true)
    setError('')
    try {
      onChange(await shrinkIdPhoto(file))
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-testid={testId} style={{ flex: '1 1 140px', minWidth: 0 }}>
      <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '0.35rem' }}>{label}</div>
      <input ref={inputRef} type="file" accept="image/*" onChange={pick} disabled={disabled || busy} style={{ display: 'none' }} />
      {value ? (
        <div>
          <img
            src={value} alt={`${label} of the Aadhaar card`}
            style={{ width: '100%', maxHeight: 140, objectFit: 'contain', background: '#0a0a0a', border: '1px solid var(--border)', borderRadius: 6 }}
          />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', marginTop: '0.3rem' }}>
            <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{formatBytes(dataUrlBytes(value))}</span>
            <button
              type="button" className="btn btn-ghost" disabled={disabled || busy}
              style={{ fontSize: '0.75rem', padding: '0.2rem 0.6rem' }} onClick={() => inputRef.current?.click()}
            >
              {busy ? 'Preparing…' : 'Change'}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button" className="btn btn-ghost" disabled={disabled || busy}
          style={{ width: '100%', minHeight: 72, borderStyle: 'dashed', fontSize: '0.82rem' }}
          onClick={() => inputRef.current?.click()}
        >
          {busy ? 'Preparing photo…' : 'Take or choose photo'}
        </button>
      )}
      {error && <p className="error-msg" style={{ fontSize: '0.75rem' }}>{error}</p>}
    </div>
  )
}
