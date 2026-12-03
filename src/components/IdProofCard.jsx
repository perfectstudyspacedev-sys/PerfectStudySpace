import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import { formatDate } from '../lib/utils'
import { useAuth } from '../context/AuthContext'
import IdPhotoPicker from './IdPhotoPicker'
import IdProofViewer from './IdProofViewer'

// The student's Aadhaar photos on their profile (migration 056).
//   staff:  sees whether the ID is on file; can add a side that is missing.
//   owner:  can view the photos and replace them (the old photo is kept).
//   admin:  as owner, and sees who viewed the photos and when.
export default function IdProofCard({ studentId, studentName }) {
  const { isOwner, isAdmin } = useAuth() // isOwner is true for owner and admin
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  const [viewer, setViewer] = useState(null)
  const [opening, setOpening] = useState(false)
  const [editing, setEditing] = useState(false)
  const [front, setFront] = useState(null)
  const [back, setBack] = useState(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [views, setViews] = useState(null)

  const load = useCallback(() => {
    setError('')
    api('get_id_proof_status', { studentId })
      .then(setStatus)
      .catch((e) => setError(e.message))
  }, [studentId])

  useEffect(() => { load() }, [load])

  const hasFront = !!status?.front
  const hasBack = !!status?.back
  const hasAny = hasFront || hasBack
  // Staff may only fill a missing side; owner/admin may also replace.
  const canEditFront = isOwner || !hasFront
  const canEditBack = isOwner || !hasBack
  const canEdit = canEditFront || canEditBack

  const open = async () => {
    setOpening(true)
    setError('')
    try {
      setViewer(await api('get_student_id_proof', { studentId }))
    } catch (e) {
      setError(e.message)
    } finally {
      setOpening(false)
    }
  }

  const showViews = async () => {
    setError('')
    try {
      const { views: list } = await api('list_id_proof_views', { studentId })
      setViews(list)
    } catch (e) {
      setError(e.message)
    }
  }

  const startEdit = () => { setFront(null); setBack(null); setSaveError(''); setEditing(true) }

  const save = async () => {
    if (!front && !back) return setSaveError('Choose a photo of the front or back')
    if (!hasAny && (!front || !back)) return setSaveError('Add photos of both the front and back')
    setSaving(true)
    setSaveError('')
    try {
      await api('save_student_id_proof', { studentId, idFront: front || undefined, idBack: back || undefined })
      setEditing(false)
      setFront(null)
      setBack(null)
      setViews(null)
      load()
    } catch (e) {
      setSaveError(e.message)
    } finally {
      setSaving(false)
    }
  }

  const sideLine = (label, s) => (
    <tr style={{ borderBottom: '1px solid #1e1e1e' }}>
      <td style={{ padding: '0.45rem 0.75rem 0.45rem 0', color: 'var(--text-muted)', fontSize: '0.82rem', width: '40%' }}>{label}</td>
      <td style={{ padding: '0.45rem 0', fontSize: '0.85rem' }}>
        {s
          ? <span><span style={{ color: '#4ade80', fontWeight: 600 }}>On file</span><span style={{ color: 'var(--text-muted)', fontSize: '0.78rem' }}> · {formatDate(s.uploadedAt)}, by {s.uploadedBy}</span></span>
          : <span style={{ color: '#ff8888', fontWeight: 600 }}>Missing</span>}
      </td>
    </tr>
  )

  return (
    <div className="card" style={{ marginTop: '1rem' }} data-testid="id-proof-card">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
        <h3 style={{ color: 'var(--accent)' }}>ID proof (Aadhaar)</h3>
        {status && !editing && (
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            {isOwner && hasAny && (
              <button type="button" className="btn btn-primary" style={{ fontSize: '0.8rem', padding: '0.3rem 0.8rem' }} onClick={open} disabled={opening}>
                {opening ? 'Opening…' : 'View ID'}
              </button>
            )}
            {canEdit && (
              <button type="button" className="btn btn-ghost" style={{ fontSize: '0.8rem', padding: '0.3rem 0.8rem' }} onClick={startEdit}>
                {!hasAny ? 'Add ID' : isOwner ? 'Replace' : 'Add missing side'}
              </button>
            )}
            {isAdmin && hasAny && (
              <button type="button" className="btn btn-ghost" style={{ fontSize: '0.8rem', padding: '0.3rem 0.8rem' }} onClick={showViews}>
                Who viewed
              </button>
            )}
          </div>
        )}
      </div>

      {!status && !error && <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Loading…</p>}
      {status && (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <tbody>
            {sideLine('Front', status.front)}
            {sideLine('Back', status.back)}
          </tbody>
        </table>
      )}
      {status && !hasAny && (
        <p style={{ color: '#ffaa44', fontSize: '0.8rem', marginTop: '0.6rem' }}>No ID on file. Add photos of the front and back of the student's Aadhaar card.</p>
      )}
      {status && hasAny && !isOwner && (
        <p style={{ color: 'var(--text-muted)', fontSize: '0.76rem', marginTop: '0.6rem' }}>Only the owner or admin can see or replace the photos.</p>
      )}
      {isOwner && status?.replacedCount > 0 && (
        <p style={{ color: 'var(--text-muted)', fontSize: '0.76rem', marginTop: '0.6rem' }}>
          {status.replacedCount} older photo{status.replacedCount === 1 ? ' is' : 's are'} kept on record.
        </p>
      )}
      {error && <p className="error-msg">{error}</p>}

      {editing && (
        <div style={{ marginTop: '0.9rem', paddingTop: '0.9rem', borderTop: '1px solid var(--border)' }}>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            {canEditFront && <IdPhotoPicker label={hasFront ? 'New front photo' : 'Front photo'} value={front} onChange={setFront} disabled={saving} testId="id-edit-front" />}
            {canEditBack && <IdPhotoPicker label={hasBack ? 'New back photo' : 'Back photo'} value={back} onChange={setBack} disabled={saving} testId="id-edit-back" />}
          </div>
          {hasAny && isOwner && (
            <p style={{ color: 'var(--text-muted)', fontSize: '0.76rem', marginTop: '0.6rem' }}>
              Choose only the side you want to replace. The current photo is kept on record, not deleted.
            </p>
          )}
          {saveError && <p className="error-msg">{saveError}</p>}
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', marginTop: '0.75rem' }}>
            <button type="button" className="btn btn-ghost" onClick={() => setEditing(false)} disabled={saving}>Cancel</button>
            <button type="button" className="btn btn-primary" onClick={save} disabled={saving || (!front && !back)}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      )}

      {views && (
        <div style={{ marginTop: '0.9rem', paddingTop: '0.9rem', borderTop: '1px solid var(--border)' }} data-testid="id-proof-views">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
            <strong style={{ fontSize: '0.85rem' }}>Who viewed the ID (latest first)</strong>
            <button type="button" className="btn btn-ghost" style={{ fontSize: '0.75rem', padding: '0.2rem 0.6rem' }} onClick={() => setViews(null)}>Hide</button>
          </div>
          {views.length === 0 ? (
            <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem' }}>Nobody has viewed it yet.</p>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
              <tbody>
                {views.map((v, i) => (
                  <tr key={i} style={{ borderBottom: '1px solid #1e1e1e' }}>
                    <td style={{ padding: '0.4rem 0.5rem 0.4rem 0' }}>{v.viewer_name} <span style={{ color: 'var(--text-muted)' }} className="cap">({v.viewer_role})</span></td>
                    <td style={{ padding: '0.4rem 0.5rem', color: 'var(--text-muted)' }}>{v.context === 'approval' ? 'While approving the sign-up' : 'On the profile'}</td>
                    <td style={{ padding: '0.4rem 0', textAlign: 'right' }} className="mono">
                      {new Date(v.viewed_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {viewer && (
        <IdProofViewer title={`Aadhaar card: ${studentName}`} front={viewer.front} back={viewer.back} onClose={() => setViewer(null)} />
      )}
    </div>
  )
}
