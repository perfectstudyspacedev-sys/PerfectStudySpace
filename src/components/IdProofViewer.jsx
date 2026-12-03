import { useState } from 'react'
import { createPortal } from 'react-dom'

// Shows the Aadhaar photos (data URLs already fetched by the caller) one side at a time,
// with zoom and rotate. Nothing is saved or downloaded from here. Rendered into <body>: inside
// a .card (backdrop blur) a fixed overlay would be positioned and clipped by the card instead.
export default function IdProofViewer({ title, front, back, footer, onClose }) {
  const sides = [['front', 'Front', front], ['back', 'Back', back]].filter(([, , src]) => src)
  const [side, setSide] = useState(sides[0]?.[0] ?? 'front')
  const [rotation, setRotation] = useState(0)
  const [zoomed, setZoomed] = useState(false)
  const src = sides.find(([key]) => key === side)?.[2]
  const sideways = rotation % 180 !== 0

  return createPortal(
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal" style={{ maxWidth: 900 }} role="dialog" aria-modal="true" aria-labelledby="id-proof-viewer-title"
        data-testid="id-proof-viewer" onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => { if (e.key === 'Escape') onClose() }}
      >
        <h2 id="id-proof-viewer-title">{title}</h2>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
          {sides.map(([key, label]) => (
            <button
              key={key} type="button" className={`btn ${side === key ? 'btn-primary' : 'btn-ghost'}`}
              style={{ fontSize: '0.8rem', padding: '0.3rem 0.8rem' }}
              onClick={() => { setSide(key); setRotation(0); setZoomed(false) }}
            >
              {label}
            </button>
          ))}
          <span style={{ flex: 1 }} />
          <button type="button" className="btn btn-ghost" style={{ fontSize: '0.8rem', padding: '0.3rem 0.8rem' }} onClick={() => setRotation((r) => (r + 90) % 360)}>
            Rotate
          </button>
          <button type="button" className="btn btn-ghost" style={{ fontSize: '0.8rem', padding: '0.3rem 0.8rem' }} onClick={() => setZoomed((z) => !z)}>
            {zoomed ? 'Fit to screen' : 'Zoom in'}
          </button>
        </div>
        <div style={{ background: '#050505', border: '1px solid var(--border)', borderRadius: 6, height: '60vh', overflow: zoomed ? 'auto' : 'hidden', display: 'flex', alignItems: zoomed ? 'flex-start' : 'center', justifyContent: zoomed ? 'flex-start' : 'center' }}>
          {src ? (
            <img
              src={src} alt={`${side === 'front' ? 'Front' : 'Back'} of the Aadhaar card`}
              onContextMenu={(e) => e.preventDefault()}
              style={zoomed
                ? { width: sideways ? 'auto' : '200%', height: sideways ? '200%' : 'auto', maxWidth: 'none', transform: `rotate(${rotation}deg)`, transformOrigin: 'center' }
                : { maxWidth: sideways ? '60vh' : '100%', maxHeight: sideways ? '100%' : '60vh', transform: `rotate(${rotation}deg)`, objectFit: 'contain' }}
            />
          ) : (
            <p style={{ color: 'var(--text-muted)' }}>No photo for this side.</p>
          )}
        </div>
        {footer}
        <div className="modal-actions">
          <button type="button" className="btn btn-primary" onClick={onClose} autoFocus>Close</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
